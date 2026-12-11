import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { Router } from 'express';
import multer from 'multer';
import {
  entityId,
  integer,
  json,
  readJson,
  readSql,
  SqlProblem,
  transaction,
  type SqlUnit,
} from './database';
import { lockActor, sqlProtect } from './accounts';
import { actor, handle, roles, type SqlActor } from './http';
import { sendResponse } from '../utils/response';
import { deliveryFile, readDriveImage, type DriveImage } from './albumTransport';
import { paymentProviderConfig, paymentSimulationEnabled } from './payments';
import { loadSqlPrintCatalogLookup } from './printCatalog';
import { yearbookQuote } from './yearbookStore';
import { calculatePrintQuote, type QuoteItemInput } from '../services/printPricing';
import { PRINT_STATUS_LABELS, PRINT_STATUS_TRANSITIONS } from '../services/printOrders';
import { PRINT_PAYMENT_HOLD_MS } from '../services/printPayments';
import {
  removePrintFiles,
  sendPrintStoredFile,
  storePrintImageBuffer,
} from '../services/printStorage';
import { WorkflowProblem } from '../services/workflowTransactions';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024, files: 20 },
});

const isAdmin = (a: SqlActor) => a.roles.some((r) => r === 0 || r === 1);
const isStaff = (a: SqlActor) => a.roles.some((r) => [0, 1, 7].includes(r));

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const text = (value: unknown, max: number, required = true) => {
  if (typeof value !== 'string') {
    if (!required && (value === undefined || value === null)) return '';
    throw new SqlProblem(400, 'Dữ liệu văn bản không hợp lệ.');
  }
  const trimmed = value.trim();
  if (required && !trimmed) throw new SqlProblem(400, 'Thiếu thông tin bắt buộc.');
  if (trimmed.length > max) throw new SqlProblem(400, `Nội dung tối đa ${max} ký tự.`);
  return trimmed;
};

const phoneText = (value: unknown) => {
  const clean = text(value, 30, true).replace(/\s+/g, '');
  if (!/^(?:\+?84|0)\d{8,11}$/.test(clean)) {
    throw new SqlProblem(400, 'Số điện thoại nhận hàng không hợp lệ.');
  }
  return clean;
};

const createOrderCode = () => {
  const day = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
  return `IN-${day}-${randomBytes(3).toString('hex').toUpperCase()}`;
};

function wrapQuoteError<T>(work: () => T): T {
  try {
    return work();
  } catch (error) {
    if (error instanceof WorkflowProblem) throw new SqlProblem(error.status, error.message);
    throw error;
  }
}

export async function sqlPrintPaymentDto(unit: SqlUnit, row: Record<string, any>) {
  let active = false;
  let sandboxUi = false;
  try {
    const cfg = paymentProviderConfig();
    active =
      cfg.mode === row.mode &&
      cfg.bankCode === row.bank_code &&
      cfg.accountNumber === row.account_number &&
      cfg.bankGateway === row.bank_gateway;
    sandboxUi = paymentSimulationEnabled();
  } catch {
    /* disabled or rotated */
  }
  const status =
    row.status !== 'pending'
      ? row.status
      : !active
        ? 'unavailable'
        : row.expires_at && +new Date(row.expires_at) <= Date.now()
          ? 'expired'
          : 'pending';
  const total = integer(row.amount);
  const received = integer(row.received || 0);
  const amount = Math.max(0, total - received);
  return {
    id: await unit.external('print_payments', String(row.id), 'print_payments'),
    kind: row.kind,
    method: row.method,
    reference: row.reference,
    amount,
    total,
    received,
    bankName: row.bank_name || undefined,
    accountNumber: row.account_number || undefined,
    accountName: row.account_name || undefined,
    expiresAt: row.expires_at,
    paidAt: row.paid_at,
    status,
    demoSimulation: status === 'pending' && sandboxUi,
    qrUrl:
      status === 'pending' && row.bank_code && row.account_number
        ? `https://vietqr.app/img?${new URLSearchParams({
            acc: row.account_number,
            bank: row.bank_code,
            amount: String(amount),
            des: row.reference,
            template: 'qronly',
            holder: row.account_name || '',
          })}`
        : null,
  };
}

async function getSqlAlbumPrintContext(
  unit: SqlUnit,
  sourceType: 'yearbook' | 'concept',
  rawOrderId: string,
  a: SqlActor,
  writeEntitlement: boolean,
) {
  const collection = sourceType === 'yearbook' ? 'bookings' : 'conceptorders';
  const orderId = await unit.resolve('orders', rawOrderId, [collection]);
  const order = await unit.one('SELECT * FROM orders WHERE id=? AND service_type=?', [
    orderId,
    sourceType,
  ]);
  if (!order) throw new SqlProblem(404, 'Không tìm thấy đơn chụp.');
  if (String(order.client_id) !== a.sqlId && !isStaff(a)) {
    throw new SqlProblem(403, 'Không có quyền truy cập đơn chụp này.');
  }

  const album = await unit.one('SELECT * FROM albums WHERE order_id=? AND service_type=?', [
    orderId,
    sourceType,
  ]);
  let packageId = '';
  let packageName = '';
  let printGift: any;
  let blockReason = '';
  let version = 0;
  let completedAt: Date | null = null;

  if (sourceType === 'yearbook') {
    const yb = await unit.one('SELECT * FROM yearbook_orders WHERE order_id=?', [orderId]);
    if (!yb) throw new SqlProblem(404, 'Không tìm thấy đơn chụp kỷ yếu.');
    packageId = String(yb.package_id);
    const snap = readJson<Record<string, any>>(yb.package_snapshot, {});
    packageName = snap.name || 'Gói kỷ yếu';
    printGift = snap.printGift;

    const { current: quote } = await yearbookQuote(unit, orderId);
    const payRow = await unit.one<{ net: string }>(
      "SELECT COALESCE(SUM(CASE WHEN kind='refund' THEN -amount ELSE amount END),0) AS net FROM payments WHERE order_id=?",
      [orderId],
    );
    const paidInFull =
      quote && integer(quote.total) > 0 && integer(payRow?.net || 0) >= integer(quote.total);
    const selectionDone =
      !album || !['draft', 'selecting', 'awaiting_extra'].includes(album.status);
    const openRevision = await unit.one(
      "SELECT id FROM revision_requests WHERE order_id=? AND status IN ('requested','quoted','paid','processing') LIMIT 1",
      [orderId],
    );
    version = Number(yb.delivery_version || 0);
    completedAt = yb.accepted_at ? new Date(yb.accepted_at) : null;
    if (!paidInFull) blockReason = 'Cần thanh toán đầy đủ trước khi chọn ảnh in.';
    else if (!selectionDone) blockReason = 'Cần hoàn tất chọn ảnh trong album trước khi in.';
    else if (!['accepted', 'completed'].includes(yb.lifecycle) || openRevision || version <= 0)
      blockReason = 'Chỉ được chọn ảnh in sau khi hoàn tất feedback và nghiệm thu ảnh final.';
  } else {
    const co = await unit.one('SELECT * FROM concept_orders WHERE order_id=?', [orderId]);
    if (!co) throw new SqlProblem(404, 'Không tìm thấy đơn chụp concept.');
    packageId = String(co.concept_id);
    const snap = readJson<Record<string, any>>(co.snapshot, {});
    packageName = snap.name || 'Gói concept';
    printGift = snap.printGift;

    const balancePaid = await unit.one(
      "SELECT id FROM payment_requests WHERE order_id=? AND kind='balance' AND status='paid' LIMIT 1",
      [orderId],
    );
    const pendingPay = await unit.one(
      "SELECT id FROM payment_requests WHERE order_id=? AND status='pending' LIMIT 1",
      [orderId],
    );
    version = Number(album?.delivery_version || 0);
    completedAt = album?.updated_at ? new Date(album.updated_at) : null;
    if (!balancePaid || pendingPay) blockReason = 'Cần thanh toán đầy đủ trước khi chọn ảnh in.';
    else if (!album || ['draft', 'selecting', 'awaiting_extra'].includes(album.status))
      blockReason = 'Cần hoàn tất chọn ảnh trong album trước khi in.';
    else if (
      album.status !== 'completed' ||
      version <= 0 ||
      !['shot', 'completed'].includes(co.status)
    )
      blockReason = 'Chỉ được chọn ảnh in sau khi hoàn tất feedback và nghiệm thu ảnh final.';
  }

  const photos: Array<{
    id: string;
    sourceKind: 'album_local' | 'album_drive';
    fileName: string;
    width?: number;
    height?: number;
    thumbnailUrl: string;
  }> = [];

  if (version > 0) {
    const delivery = await unit.one(
      'SELECT id FROM deliveries WHERE order_id=? AND version=? LIMIT 1',
      [orderId, version],
    );
    if (delivery) {
      const items = await unit.rows(
        'SELECT * FROM delivery_items WHERE delivery_id=? ORDER BY position, id',
        [delivery.id],
      );
      const extOrder = await unit.external('orders', orderId, collection);
      for (const item of items) {
        if (item.uploaded_file_id) {
          const f = await unit.one(
            'SELECT * FROM uploaded_delivery_files WHERE id=? AND deleted_at IS NULL',
            [item.uploaded_file_id],
          );
          if (f) {
            const extFile = await unit.external(
              'uploaded_delivery_files',
              String(f.id),
              sourceType === 'yearbook' ? 'bookingdeliveryphotos' : 'conceptdeliveryphotos',
            );
            photos.push({
              id: extFile,
              sourceKind: 'album_local',
              fileName: f.name,
              width: f.width,
              height: f.height,
              thumbnailUrl:
                sourceType === 'yearbook'
                  ? `/api/bookings/${extOrder}/delivery/photos/${extFile}?size=thumb`
                  : `/api/concept-orders/${extOrder}/delivery/photos/${extFile}?size=thumb`,
            });
          }
        } else if (item.album_photo_id) {
          const p = await unit.one('SELECT * FROM album_photos WHERE id=? AND available=1', [
            item.album_photo_id,
          ]);
          if (p) {
            const extPhoto = await unit.external('album_photos', String(p.id), 'photos');
            photos.push({
              id: extPhoto,
              sourceKind: 'album_drive',
              fileName: p.drive_name || 'anh-final.jpg',
              width: p.width,
              height: p.height,
              thumbnailUrl:
                sourceType === 'yearbook'
                  ? `/api/bookings/${extOrder}/delivery/drive-photos/${extPhoto}?size=thumb`
                  : `/api/concept-orders/${extOrder}/album/photos/${extPhoto}?size=thumb`,
            });
          }
        }
      }
    }
  }

  if (!blockReason && photos.length === 0) {
    blockReason = 'Chưa có tệp ảnh final trong album để chọn in.';
  }
  const eligible = !blockReason && photos.length > 0;

  let entitlement = await unit.one(
    'SELECT * FROM print_gift_entitlements WHERE source_type=? AND source_order_id=?' +
      (writeEntitlement ? ' FOR UPDATE' : ''),
    [sourceType, orderId],
  );

  if (
    eligible &&
    !entitlement &&
    writeEntitlement &&
    printGift?.enabled &&
    Number(printGift.quantity) > 0
  ) {
    const now = new Date();
    const expiresAt = printGift.validDays
      ? new Date(+(completedAt || now) + Number(printGift.validDays) * 86_400_000)
      : null;
    const entId = await unit.insert('print_gift_entitlements', {
      client_id: order.client_id,
      source_type: sourceType,
      source_order_id: orderId,
      album_id: album?.id || null,
      package_id: packageId,
      package_name: packageName,
      total_quantity: Number(printGift.quantity),
      used_quantity: 0,
      size_id: printGift.sizeId || null,
      size_name: printGift.sizeName || null,
      material_id: printGift.materialId || null,
      material_name: printGift.materialName || null,
      include_frame: printGift.includeFrame === true,
      include_glass: printGift.includeGlass === true,
      allow_custom_config: printGift.allowCustomConfig === true,
      extra_print_price: Number(printGift.extraPrintPrice || 0),
      expires_at: expiresAt,
      created_at: now,
      updated_at: now,
    });
    entitlement = await unit.one('SELECT * FROM print_gift_entitlements WHERE id=?', [entId]);
  }

  const normalizedEntitlement = entitlement
    ? {
        id: String(entitlement.id),
        _id: await unit.external(
          'print_gift_entitlements',
          String(entitlement.id),
          'print_gift_entitlements',
        ),
        packageName: entitlement.package_name,
        totalQuantity: Number(entitlement.total_quantity),
        usedQuantity: Number(entitlement.used_quantity),
        sizeId: entitlement.size_id || undefined,
        sizeName: entitlement.size_name || undefined,
        materialId: entitlement.material_id || undefined,
        materialName: entitlement.material_name || undefined,
        includeFrame: !!entitlement.include_frame,
        includeGlass: !!entitlement.include_glass,
        allowCustomConfig: !!entitlement.allow_custom_config,
        extraPrintPrice: integer(entitlement.extra_print_price),
        expiresAt: entitlement.expires_at,
      }
    : eligible && printGift?.enabled && Number(printGift.quantity) > 0
      ? {
          packageName,
          totalQuantity: Number(printGift.quantity),
          usedQuantity: 0,
          sizeId: printGift.sizeId,
          sizeName: printGift.sizeName,
          materialId: printGift.materialId,
          materialName: printGift.materialName,
          includeFrame: printGift.includeFrame === true,
          includeGlass: printGift.includeGlass === true,
          allowCustomConfig: printGift.allowCustomConfig === true,
          extraPrintPrice: Number(printGift.extraPrintPrice || 0),
          expiresAt: printGift.validDays
            ? new Date(+(completedAt || new Date()) + Number(printGift.validDays) * 86_400_000)
            : null,
        }
      : null;

  return {
    sourceType,
    sourceOrderId: await unit.external('orders', orderId, collection),
    sqlOrderId: orderId,
    clientSqlId: String(order.client_id),
    albumSqlId: album ? String(album.id) : null,
    packageSqlId: packageId,
    packageName,
    eligible,
    blockReason,
    printGift,
    entitlement: normalizedEntitlement,
    photos,
  };
}

async function resolveSqlAlbumPhotoBuffer(
  unit: SqlUnit,
  sourceKind: 'album_local' | 'album_drive',
  externalPhotoId: string,
) {
  if (sourceKind === 'album_local') {
    const id = await unit.resolve('uploaded_delivery_files', externalPhotoId, [
      'bookingdeliveryphotos',
      'conceptdeliveryphotos',
    ]);
    return readFile(deliveryFile(id, false));
  }
  const id = await unit.resolve('album_photos', externalPhotoId, ['photos']);
  const p = await unit.one('SELECT * FROM album_photos WHERE id=?', [id]);
  if (!p) throw new SqlProblem(404, 'Không tìm thấy ảnh nguồn từ album.');
  const drive: DriveImage = {
    id: p.drive_file_id,
    resourceKey: p.resource_key || undefined,
    name: p.drive_name,
    mimeType: p.mime_type,
    version: p.drive_version,
    checksum: p.checksum || undefined,
    size: Number(p.size_bytes || 0),
    width: p.width || 0,
    height: p.height || 0,
    folderId: '',
  };
  try {
    const img = await readDriveImage(drive, false);
    return img.bytes;
  } catch (error) {
    if (error instanceof WorkflowProblem) throw new SqlProblem(error.status, error.message);
    throw error;
  }
}

async function sqlPrintOrderDto(unit: SqlUnit, order: Record<string, any>, a: SqlActor) {
  const extId = await unit.external('print_orders', String(order.id), 'print_orders');
  const clientRow = await unit.one('SELECT id,name,username,email FROM users WHERE id=?', [
    order.client_id,
  ]);
  const createdByRow = await unit.one('SELECT id,name,username FROM users WHERE id=?', [
    order.created_by,
  ]);
  const assignedRow = order.assigned_to
    ? await unit.one('SELECT id,name,username FROM users WHERE id=?', [order.assigned_to])
    : null;
  const [items, history, shipping, payments] = await Promise.all([
    unit.rows('SELECT * FROM print_order_items WHERE print_order_id=? ORDER BY id', [order.id]),
    unit.rows('SELECT * FROM print_order_status_history WHERE print_order_id=? ORDER BY at, id', [
      order.id,
    ]),
    unit.one('SELECT * FROM print_shipping_information WHERE print_order_id=?', [order.id]),
    unit.rows('SELECT * FROM print_payments WHERE print_order_id=? ORDER BY created_at, id', [
      order.id,
    ]),
  ]);

  const ownerMatch = String(order.client_id) === a.sqlId;
  const mappedItems = await Promise.all(
    items.map(async (item) => {
      const extItemId = await unit.external(
        'print_order_items',
        String(item.id),
        'print_order_items',
      );
      return {
        _id: extItemId,
        sourceKind: item.source_kind,
        uploadFile: item.upload_file_id ? String(item.upload_file_id) : null,
        sourcePhotoId: item.source_photo_id || undefined,
        fileName: item.file_name,
        materialId: await unit.external(
          'print_materials',
          String(item.material_id),
          'print_materials',
        ),
        materialName: item.material_name,
        sizeId: await unit.external('print_sizes', String(item.size_id), 'print_sizes'),
        sizeName: item.size_name,
        frameId: await unit.external('print_frames', String(item.frame_id), 'print_frames'),
        frameName: item.frame_name,
        glassId: await unit.external('print_glasses', String(item.glass_id), 'print_glasses'),
        glassName: item.glass_name,
        quantity: item.quantity,
        freeUnits: item.free_units,
        paidUnits: item.paid_units,
        unitPrintPrice: integer(item.unit_print_price),
        unitFramePrice: integer(item.unit_frame_price),
        unitGlassPrice: integer(item.unit_glass_price),
        printSubtotal: integer(item.print_subtotal),
        frameSubtotal: integer(item.frame_subtotal),
        glassSubtotal: integer(item.glass_subtotal),
        giftDiscount: integer(item.gift_discount),
        lineTotal: integer(item.line_total),
        note: item.note || '',
        thumbnailUrl: item.upload_file_id
          ? `/api/print-orders/${extId}/items/${extItemId}/image?size=thumb`
          : '',
        originalUrl: item.upload_file_id
          ? `/api/print-orders/${extId}/items/${extItemId}/image`
          : '',
      };
    }),
  );

  const mappedPayments = await Promise.all(payments.map((p) => sqlPrintPaymentDto(unit, p)));
  for (const payment of mappedPayments)
    payment.demoSimulation = payment.demoSimulation && (ownerMatch || isAdmin(a));
  const activePayment =
    mappedPayments.find((p) => p.kind === 'payment' && p.status === 'pending') || null;
  const status = order.status as keyof typeof PRINT_STATUS_LABELS;

  return {
    _id: extId,
    orderCode: order.order_code,
    client: clientRow
      ? {
          _id: await unit.external('users', String(clientRow.id), 'users'),
          name: clientRow.name,
          username: clientRow.username,
          email: clientRow.email,
        }
      : undefined,
    createdBy: createdByRow
      ? {
          _id: await unit.external('users', String(createdByRow.id), 'users'),
          name: createdByRow.name,
          username: createdByRow.username,
        }
      : undefined,
    assignedTo: assignedRow
      ? {
          _id: await unit.external('users', String(assignedRow.id), 'users'),
          name: assignedRow.name,
          username: assignedRow.username,
        }
      : null,
    source: order.source,
    albumServiceType: order.album_service_type || undefined,
    sourceOrderId: order.source_order_id
      ? await unit.external(
          'orders',
          String(order.source_order_id),
          order.album_service_type === 'concept' ? 'conceptorders' : 'bookings',
        )
      : null,
    packageName: order.package_name || '',
    status,
    statusLabel: PRINT_STATUS_LABELS[status] || status,
    paymentStatus: order.payment_status,
    pricing: readJson(order.pricing, {}),
    paymentReference: order.payment_reference || undefined,
    studioNote: order.studio_note || '',
    customerNote: order.customer_note || '',
    lockedAt: order.locked_at,
    confirmedAt: order.confirmed_at,
    expiresAt: order.expires_at,
    version: order.version,
    createdAt: order.created_at,
    updatedAt: order.updated_at,
    allowedTransitions: isAdmin(a) ? PRINT_STATUS_TRANSITIONS[status] || [] : [],
    canManage: isAdmin(a),
    canSupport: isStaff(a),
    canCancel:
      (ownerMatch && ['awaiting_payment', 'paid', 'received'].includes(status)) ||
      (isAdmin(a) &&
        ['awaiting_payment', 'paid', 'received', 'checking_file', 'issue'].includes(status)),
    items: mappedItems,
    statusHistory: history.map((h) => ({
      _id: String(h.id),
      oldStatus: h.old_status,
      newStatus: h.new_status,
      oldStatusLabel: h.old_status
        ? PRINT_STATUS_LABELS[h.old_status as keyof typeof PRINT_STATUS_LABELS] || h.old_status
        : '',
      newStatusLabel:
        PRINT_STATUS_LABELS[h.new_status as keyof typeof PRINT_STATUS_LABELS] || h.new_status,
      updatedByName: h.updated_by_name,
      note: h.note || '',
      trackingCode: h.tracking_code || '',
      at: h.at,
    })),
    shipping: shipping
      ? {
          deliveryMethod: shipping.delivery_method,
          recipientName: shipping.recipient_name,
          phone: shipping.phone,
          address: shipping.address,
          note: shipping.note || '',
          carrier: shipping.carrier || '',
          trackingCode: shipping.tracking_code || '',
          estimatedDeliveryAt: shipping.estimated_delivery_at,
        }
      : null,
    payments: mappedPayments,
    activePayment,
  };
}

async function ensureSqlCategory(unit: SqlUnit, name: string, type: 'income' | 'expense') {
  const found = await unit.one(
    'SELECT id FROM finance_categories WHERE name=? AND type=? LIMIT 1',
    [name, type],
  );
  if (found) return String(found.id);
  const now = new Date();
  return unit.insert('finance_categories', {
    name,
    type,
    is_default: false,
    created_at: now,
    updated_at: now,
  });
}

export async function applySqlPrintReceipt(
  unit: SqlUnit,
  receipt: Record<string, any>,
  reference: string,
) {
  const payment = await unit.one(
    "SELECT * FROM print_payments WHERE reference=? AND kind='payment' FOR UPDATE",
    [reference],
  );
  const order = payment
    ? await unit.one('SELECT * FROM print_orders WHERE id=? FOR UPDATE', [payment.print_order_id])
    : null;
  if (order) {
    await unit.execute('UPDATE sepay_receipts SET print_order_id=? WHERE id=?', [
      order.id,
      receipt.id,
    ]);
  }
  const config = paymentProviderConfig();
  let reason = '';
  if (receipt.direction !== 'in') {
    await unit.update('sepay_receipts', 'id', String(receipt.id), {
      status: 'ignored',
      reason: 'Giao dịch tiền ra',
      updated_at: new Date(),
    });
    return;
  }
  if (!order || !payment) {
    await unit.update('sepay_receipts', 'id', String(receipt.id), {
      status: 'review',
      reason: 'Không tìm thấy yêu cầu thanh toán đơn in',
      updated_at: new Date(),
    });
    return;
  }
  if (
    receipt.mode !== config.mode ||
    payment.mode !== config.mode ||
    payment.bank_code !== config.bankCode ||
    payment.account_number !== config.accountNumber ||
    receipt.account_number !== payment.account_number ||
    receipt.gateway !== config.bankGateway ||
    receipt.gateway !== payment.bank_gateway
  )
    reason = 'Sai cấu hình tài khoản/ngân hàng';
  else if (payment.status !== 'pending' || order.status !== 'awaiting_payment')
    reason = 'Đơn in không còn ở trạng thái chờ thanh toán';
  else if (
    (payment.expires_at && +new Date(payment.expires_at) <= Date.now()) ||
    (payment.expires_at && +new Date(receipt.transaction_at) >= +new Date(payment.expires_at)) ||
    +new Date(receipt.transaction_at) < +new Date(payment.created_at) - 1000 ||
    +new Date(receipt.transaction_at) > Date.now() + 300000
  )
    reason = 'Tiền đến ngoài thời hạn thanh toán';
  else if (integer(receipt.amount) !== integer(payment.amount) - integer(payment.received || 0))
    reason =
      integer(receipt.amount) < integer(payment.amount) - integer(payment.received || 0)
        ? 'Thanh toán thiếu số tiền đơn in'
        : 'Số tiền vượt khoản cần thanh toán';

  if (reason) {
    await unit.update('sepay_receipts', 'id', String(receipt.id), {
      status: 'review',
      reason,
      updated_at: new Date(),
    });
    return;
  }

  const now = new Date();
  const catId = await ensureSqlCategory(unit, 'Thu tiền in ảnh', 'income');
  const txId = await unit.insert('finance_transactions', {
    category_id: catId,
    type: 'income',
    amount: integer(payment.amount),
    description: `Thu đơn in ảnh ${order.order_code}`,
    transaction_at: now,
    created_by: order.client_id,
    refund_processed: false,
    payment_source: 'sepay',
    provider_receipt_id: receipt.id,
    print_order_id: order.id,
    print_payment_id: payment.id,
    created_at: now,
    updated_at: now,
  });
  await unit.update('print_payments', 'id', String(payment.id), {
    received: integer(payment.amount),
    status: 'paid',
    paid_at: now,
    provider_receipt_id: receipt.id,
    transaction_id: txId,
    updated_at: now,
  });
  await unit.update('print_orders', 'id', String(order.id), {
    status: 'paid',
    payment_status: 'paid',
    confirmed_at: now,
    locked_at: order.locked_at || now,
    version: Number(order.version) + 1,
    updated_at: now,
  });
  await unit.insert('print_order_status_history', {
    print_order_id: order.id,
    old_status: order.status,
    new_status: 'paid',
    updated_by: order.client_id,
    updated_by_name: 'Hệ thống SePay',
    note: `Xác nhận thanh toán SePay (${integer(receipt.amount).toLocaleString('vi-VN')} đ)`,
    tracking_code: '',
    at: now,
  });
  await unit.update('sepay_receipts', 'id', String(receipt.id), {
    status: 'applied',
    print_order_id: order.id,
    print_payment_id: payment.id,
    updated_at: now,
  });
}

// Caller holds the order lock; cancellation and credit release commit together.
async function releaseUnusedPrintGift(unit: SqlUnit, order: Record<string, any>, now: Date) {
  const used = Number(readJson<Record<string, any>>(order.pricing, {}).freeImagesUsed || 0);
  if (!order.entitlement_id || used <= 0) return;
  const history = await unit.rows(
    'SELECT old_status,new_status FROM print_order_status_history WHERE print_order_id=? ORDER BY id FOR UPDATE',
    [order.id],
  );
  const production = new Set([
    'printing',
    'framing',
    'packing',
    'shipping',
    'delivered',
    'completed',
  ]);
  if (
    production.has(order.status) ||
    history.some((h) => production.has(h.old_status) || production.has(h.new_status))
  )
    return;
  let previous = '';
  for (const entry of history) {
    if (entry.old_status !== previous) {
      throw new SqlProblem(
        409,
        'Lịch sử đơn in không đầy đủ. Cần kiểm tra trước khi hoàn lượt ảnh tặng.',
      );
    }
    previous = entry.new_status;
  }
  if (!history.length || previous !== order.status) {
    throw new SqlProblem(
      409,
      'Lịch sử đơn in không đầy đủ. Cần kiểm tra trước khi hoàn lượt ảnh tặng.',
    );
  }
  const entitlement = await unit.one(
    'SELECT used_quantity FROM print_gift_entitlements WHERE id=? FOR UPDATE',
    [order.entitlement_id],
  );
  if (!entitlement || Number(entitlement.used_quantity) < used) {
    throw new SqlProblem(409, 'Số lượt ảnh tặng không khớp. Cần kiểm tra trước khi hoàn lượt.');
  }
  await unit.execute(
    'UPDATE print_gift_entitlements SET used_quantity=used_quantity-?, updated_at=? WHERE id=?',
    [used, now, order.entitlement_id],
  );
}

export async function expireSqlPrintOrders() {
  const rows = await readSql((unit) =>
    unit
      .rows(
        "SELECT id FROM print_orders WHERE status='awaiting_payment' AND expires_at <= UTC_TIMESTAMP(3)",
      )
      .catch(() => []),
  );
  for (const row of rows) {
    await transaction(async (unit) => {
      const order = await unit.one(
        "SELECT * FROM print_orders WHERE id=? AND status='awaiting_payment' AND expires_at <= UTC_TIMESTAMP(3) FOR UPDATE",
        [row.id],
      );
      if (!order) return;
      const now = new Date();
      await releaseUnusedPrintGift(unit, order, now);
      await unit.execute(
        "UPDATE print_payments SET status='void', updated_at=? WHERE print_order_id=? AND status='pending'",
        [now, order.id],
      );
      await unit.update('print_orders', 'id', String(order.id), {
        status: 'cancelled',
        payment_status: 'unpaid',
        version: Number(order.version) + 1,
        updated_at: now,
      });
      await unit.insert('print_order_status_history', {
        print_order_id: order.id,
        old_status: 'awaiting_payment',
        new_status: 'cancelled',
        updated_by: order.client_id,
        updated_by_name: 'Hệ thống',
        note: 'Hết thời hạn thanh toán SePay; đơn tự động hủy và hoàn lượt ảnh tặng (nếu có).',
        tracking_code: '',
        at: now,
      });
    }, true);
  }
}

export function sqlPrintOrderRoutes() {
  const router = Router();
  router.use(sqlProtect);

  router.post(
    '/files',
    roles(0, 1, 6, 7),
    upload.array('photos', 20),
    handle(async (req, res) => {
      const files = (req.files as Express.Multer.File[]) || [];
      if (!files.length) throw new SqlProblem(400, 'Vui lòng chọn ít nhất 1 tệp ảnh.');
      const a = actor(req);
      const saved = [];
      for (const file of files) {
        let stored;
        try {
          stored = await storePrintImageBuffer(file.buffer);
        } catch (error) {
          if (error instanceof WorkflowProblem) throw new SqlProblem(error.status, error.message);
          throw error;
        }
        const now = new Date();
        const fileId = await transaction(async (unit) => {
          const id = await unit.insert('print_uploaded_files', {
            owner_id: a.sqlId,
            original_name: (file.originalname || 'anh-in.jpg').slice(0, 255),
            mime_type: stored.mimeType,
            width: stored.width,
            height: stored.height,
            size_bytes: stored.size,
            storage_id: stored.storageId,
            thumb_storage_id: stored.thumbStorageId,
            deleted_at: null,
            created_at: now,
            updated_at: now,
          });
          return unit.external('print_uploaded_files', id, 'print_uploaded_files');
        });
        saved.push({
          _id: fileId,
          originalName: (file.originalname || 'anh-in.jpg').slice(0, 255),
          mimeType: stored.mimeType,
          width: stored.width,
          height: stored.height,
          size: stored.size,
          thumbnailUrl: `/api/print-orders/files/${fileId}?size=thumb`,
          originalUrl: `/api/print-orders/files/${fileId}`,
        });
      }
      sendResponse(res, 201, true, 'Đã tải ảnh in lên.', saved);
    }),
  );

  router.get(
    '/files/:fileId',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      const a = actor(req);
      const file = await readSql(async (unit) => {
        const id = await unit.resolve('print_uploaded_files', req.params.fileId, [
          'print_uploaded_files',
        ]);
        return unit.one('SELECT * FROM print_uploaded_files WHERE id=? AND deleted_at IS NULL', [
          id,
        ]);
      });
      if (!file) throw new SqlProblem(404, 'Không tìm thấy ảnh.');
      if (String(file.owner_id) !== a.sqlId && !isStaff(a)) {
        throw new SqlProblem(403, 'Không có quyền truy cập tệp ảnh này.');
      }
      try {
        await sendPrintStoredFile(
          res,
          req.query.size === 'thumb' ? file.thumb_storage_id : file.storage_id,
          req.query.download === 'true' ? file.original_name : undefined,
        );
      } catch (error) {
        if (error instanceof WorkflowProblem) throw new SqlProblem(error.status, error.message);
        throw error;
      }
    }),
  );

  router.delete(
    '/files/:fileId',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      const a = actor(req);
      const removed = await transaction(async (unit) => {
        const id = await unit.resolve('print_uploaded_files', req.params.fileId, [
          'print_uploaded_files',
        ]);
        const file = await unit.one(
          'SELECT * FROM print_uploaded_files WHERE id=? AND deleted_at IS NULL FOR UPDATE',
          [id],
        );
        if (!file) throw new SqlProblem(404, 'Không tìm thấy ảnh.');
        if (String(file.owner_id) !== a.sqlId && !isStaff(a)) {
          throw new SqlProblem(403, 'Không có quyền xóa tệp ảnh này.');
        }
        const activeOrder = await unit.one(
          "SELECT o.id FROM print_order_items i JOIN print_orders o ON o.id=i.print_order_id WHERE i.upload_file_id=? AND o.status NOT IN ('completed','cancelled') LIMIT 1",
          [id],
        );
        if (activeOrder) {
          throw new SqlProblem(409, 'Không thể xóa ảnh nguồn khi đơn in chưa hoàn thành.');
        }
        await unit.update('print_uploaded_files', 'id', id, {
          deleted_at: new Date(),
          updated_at: new Date(),
        });
        return file;
      }, true);
      await removePrintFiles([removed.storage_id, removed.thumb_storage_id]);
      sendResponse(res, 200, true, 'Đã xóa ảnh.');
    }),
  );

  router.get(
    '/entitlements/me',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      const a = actor(req);
      const rows = await readSql(async (unit) => {
        const targetClient =
          isStaff(a) && req.query.clientId
            ? await unit.resolve('users', entityId(req.query.clientId), ['users'])
            : a.sqlId;
        const list = await unit.rows(
          'SELECT * FROM print_gift_entitlements WHERE client_id=? ORDER BY created_at DESC',
          [targetClient],
        );
        return Promise.all(
          list.map(async (row) => ({
            _id: await unit.external(
              'print_gift_entitlements',
              String(row.id),
              'print_gift_entitlements',
            ),
            sourceType: row.source_type,
            sourceOrderId: await unit.external(
              'orders',
              String(row.source_order_id),
              row.source_type === 'concept' ? 'conceptorders' : 'bookings',
            ),
            packageName: row.package_name,
            totalQuantity: row.total_quantity,
            usedQuantity: row.used_quantity,
            sizeId: row.size_id || undefined,
            sizeName: row.size_name || undefined,
            materialId: row.material_id || undefined,
            materialName: row.material_name || undefined,
            includeFrame: !!row.include_frame,
            includeGlass: !!row.include_glass,
            allowCustomConfig: !!row.allow_custom_config,
            extraPrintPrice: integer(row.extra_print_price),
            expiresAt: row.expires_at,
          })),
        );
      });
      sendResponse(res, 200, true, 'OK', rows);
    }),
  );

  router.get(
    '/albums/:sourceType/:sourceOrderId/context',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      const sourceType =
        req.params.sourceType === 'concept'
          ? 'concept'
          : req.params.sourceType === 'yearbook'
            ? 'yearbook'
            : (() => {
                throw new SqlProblem(404, 'Loại album không hợp lệ.');
              })();
      const ctx = await readSql((unit) =>
        getSqlAlbumPrintContext(unit, sourceType, req.params.sourceOrderId, actor(req), false),
      );
      sendResponse(res, 200, true, 'OK', ctx);
    }),
  );

  router.post(
    '/quote',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      const body = req.body || {};
      const source = body.source === 'album' ? 'album' : 'standalone';
      const deliveryMethod = body.deliveryMethod === 'pickup' ? 'pickup' : 'delivery';
      const confirmExtra = body.confirmExtra === true;
      const rawItems = Array.isArray(body.items) ? body.items : [];
      if (!rawItems.length) throw new SqlProblem(400, 'Chọn ít nhất 1 ảnh để tính giá in.');
      const a = actor(req);

      const quote = await readSql(async (unit) => {
        const catalog = await loadSqlPrintCatalogLookup(unit);
        if (source === 'album') {
          const sourceType = body.albumServiceType === 'concept' ? 'concept' : 'yearbook';
          const ctx = await getSqlAlbumPrintContext(
            unit,
            sourceType,
            String(body.sourceOrderId || ''),
            a,
            false,
          );
          if (!ctx.eligible) throw new SqlProblem(409, ctx.blockReason);
          const allowedMap = new Map(ctx.photos.map((p) => [p.id, p]));
          const items: QuoteItemInput[] = rawItems.map((row: any) => {
            const candidate = allowedMap.get(String(row?.sourcePhotoId || ''));
            if (!candidate)
              throw new SqlProblem(400, 'Chỉ được chọn ảnh final hợp lệ trong album.');
            return {
              sourceKind: candidate.sourceKind,
              sourcePhotoId: candidate.id,
              fileName: candidate.fileName,
              materialId: String(row?.materialId || ''),
              sizeId: String(row?.sizeId || ''),
              frameId: String(row?.frameId || ''),
              glassId: String(row?.glassId || ''),
              quantity: Number(row?.quantity || 0),
              note: typeof row?.note === 'string' ? row.note.trim().slice(0, 500) : '',
            };
          });
          return wrapQuoteError(() =>
            calculatePrintQuote({
              source: 'album',
              items,
              deliveryMethod,
              catalog,
              entitlement: ctx.entitlement,
              confirmExtra,
            }),
          );
        }
        const items: QuoteItemInput[] = rawItems.map((row: any) => ({
          sourceKind: 'upload',
          uploadFileId: String(row?.uploadFileId || ''),
          fileName: text(row?.fileName || 'anh-in.jpg', 255),
          materialId: String(row?.materialId || ''),
          sizeId: String(row?.sizeId || ''),
          frameId: String(row?.frameId || ''),
          glassId: String(row?.glassId || ''),
          quantity: Number(row?.quantity || 0),
          note: typeof row?.note === 'string' ? row.note.trim().slice(0, 500) : '',
        }));
        return wrapQuoteError(() =>
          calculatePrintQuote({
            source: 'standalone',
            items,
            deliveryMethod,
            catalog,
            confirmExtra: true,
          }),
        );
      });
      sendResponse(res, 200, true, 'OK', quote);
    }),
  );

  router.post(
    '/',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      await expireSqlPrintOrders();
      const a = actor(req);
      const body = req.body || {};
      const key = text(req.get('Idempotency-Key') || '', 128);
      const source = body.source === 'album' ? 'album' : 'standalone';
      const deliveryMethod = body.deliveryMethod === 'pickup' ? 'pickup' : 'delivery';
      const recipientName = text(body.shipping?.recipientName, 120);
      const phone = phoneText(body.shipping?.phone);
      const address =
        deliveryMethod === 'pickup'
          ? text(body.shipping?.address || 'Nhận trực tiếp tại Studio', 500)
          : text(body.shipping?.address, 500);
      const shippingNote = text(body.shipping?.note, 1000, false);
      const customerNote = text(body.customerNote, 1000, false);
      const confirmExtra = body.confirmExtra === true;
      const rawItems = Array.isArray(body.items) ? body.items : [];
      if (!rawItems.length) throw new SqlProblem(400, 'Vui lòng chọn ít nhất 1 ảnh để đặt in.');

      const albumBuffers = new Map<string, { name: string; buffer: Buffer }>();
      if (source === 'album') {
        const sourceType = body.albumServiceType === 'concept' ? 'concept' : 'yearbook';
        await readSql(async (unit) => {
          const ctx = await getSqlAlbumPrintContext(
            unit,
            sourceType,
            String(body.sourceOrderId || ''),
            a,
            false,
          );
          if (!ctx.eligible) throw new SqlProblem(409, ctx.blockReason);
          const allowedMap = new Map(ctx.photos.map((p) => [p.id, p]));
          for (const row of rawItems) {
            const photoId = String(row?.sourcePhotoId || '');
            const candidate = allowedMap.get(photoId);
            if (!candidate) {
              throw new SqlProblem(400, 'Ảnh được chọn không phải ảnh final hợp lệ trong album.');
            }
            if (!albumBuffers.has(photoId)) {
              const buffer = await resolveSqlAlbumPhotoBuffer(unit, candidate.sourceKind, photoId);
              albumBuffers.set(photoId, { name: candidate.fileName, buffer });
            }
          }
        });
      }

      const storedAlbumFiles = new Map<
        string,
        { name: string; stored: Awaited<ReturnType<typeof storePrintImageBuffer>> }
      >();
      try {
        for (const [photoId, entry] of albumBuffers.entries()) {
          storedAlbumFiles.set(photoId, {
            name: entry.name,
            stored: await storePrintImageBuffer(entry.buffer),
          });
        }
      } catch (error) {
        await removePrintFiles(
          [...storedAlbumFiles.values()].flatMap((v) => [
            v.stored.storageId,
            v.stored.thumbStorageId,
          ]),
        );
        if (error instanceof WorkflowProblem) throw new SqlProblem(error.status, error.message);
        throw error;
      }

      const detail = await transaction(async (unit) => {
        let targetClientSqlId = a.sqlId;
        await lockActor(unit, a, [0, 1, 6, 7]);
        if (isStaff(a) && body.clientId) {
          const cid = await unit.resolve('users', entityId(body.clientId), ['users']);
          const targetUser = await unit.one(
            'SELECT id FROM users WHERE id=? AND role_id=6 AND is_active=1 FOR UPDATE',
            [cid],
          );
          if (!targetUser) throw new SqlProblem(400, 'Không tìm thấy tài khoản khách hàng hợp lệ.');
          targetClientSqlId = String(targetUser.id);
        }

        let albumCtx: Awaited<ReturnType<typeof getSqlAlbumPrintContext>> | null = null;
        if (source === 'album') {
          const sourceType = body.albumServiceType === 'concept' ? 'concept' : 'yearbook';
          albumCtx = await getSqlAlbumPrintContext(
            unit,
            sourceType,
            String(body.sourceOrderId || ''),
            a,
            true,
          );
          if (!albumCtx.eligible) throw new SqlProblem(409, albumCtx.blockReason);
          targetClientSqlId = albumCtx.clientSqlId;
        }

        const fingerprint = digest({
          source,
          deliveryMethod,
          albumServiceType: body.albumServiceType,
          sourceOrderId: body.sourceOrderId,
          items: rawItems,
          shipping: { recipientName, phone, address, note: shippingNote },
          customerNote,
          clientId: targetClientSqlId,
        });

        const existing = await unit.one(
          'SELECT * FROM print_orders WHERE client_id=? AND checkout_key=? FOR UPDATE',
          [targetClientSqlId, key],
        );
        if (existing) {
          if (existing.fingerprint !== fingerprint) {
            throw new SqlProblem(409, 'Mã yêu cầu đặt in đã được sử dụng cho nội dung khác.');
          }
          return sqlPrintOrderDto(unit, existing, a);
        }

        const catalog = await loadSqlPrintCatalogLookup(unit);
        const now = new Date();
        const quoteItems: QuoteItemInput[] = [];
        const fileSqlIds = new Map<string, string>();

        if (source === 'album' && albumCtx) {
          for (const [photoId, entry] of storedAlbumFiles.entries()) {
            const fid = await unit.insert('print_uploaded_files', {
              owner_id: targetClientSqlId,
              original_name: entry.name.slice(0, 255),
              mime_type: entry.stored.mimeType,
              width: entry.stored.width,
              height: entry.stored.height,
              size_bytes: entry.stored.size,
              storage_id: entry.stored.storageId,
              thumb_storage_id: entry.stored.thumbStorageId,
              deleted_at: null,
              created_at: now,
              updated_at: now,
            });
            fileSqlIds.set(photoId, fid);
          }
          const allowedMap = new Map(albumCtx.photos.map((p) => [p.id, p]));
          for (const row of rawItems) {
            const photoId = String(row?.sourcePhotoId || '');
            const candidate = allowedMap.get(photoId);
            if (!candidate) throw new SqlProblem(400, 'Ảnh trong album không hợp lệ.');
            quoteItems.push({
              sourceKind: candidate.sourceKind,
              sourcePhotoId: photoId,
              uploadFileId: fileSqlIds.get(photoId),
              fileName: candidate.fileName,
              materialId: String(row?.materialId || ''),
              sizeId: String(row?.sizeId || ''),
              frameId: String(row?.frameId || ''),
              glassId: String(row?.glassId || ''),
              quantity: Number(row?.quantity || 0),
              note: typeof row?.note === 'string' ? row.note.trim().slice(0, 500) : '',
            });
          }
        } else {
          for (const row of rawItems) {
            const extFile = String(row?.uploadFileId || '');
            const sqlFileId = await unit.resolve('print_uploaded_files', extFile, [
              'print_uploaded_files',
            ]);
            const fileRow = await unit.one(
              'SELECT * FROM print_uploaded_files WHERE id=? AND deleted_at IS NULL',
              [sqlFileId],
            );
            if (!fileRow || (String(fileRow.owner_id) !== targetClientSqlId && !isStaff(a))) {
              throw new SqlProblem(404, 'Không tìm thấy ảnh đã tải lên hoặc bạn không có quyền.');
            }
            fileSqlIds.set(extFile, sqlFileId);
            quoteItems.push({
              sourceKind: 'upload',
              uploadFileId: sqlFileId,
              fileName: fileRow.original_name,
              materialId: String(row?.materialId || ''),
              sizeId: String(row?.sizeId || ''),
              frameId: String(row?.frameId || ''),
              glassId: String(row?.glassId || ''),
              quantity: Number(row?.quantity || 0),
              note: typeof row?.note === 'string' ? row.note.trim().slice(0, 500) : '',
            });
          }
        }

        const quote = wrapQuoteError(() =>
          calculatePrintQuote({
            source,
            items: quoteItems,
            deliveryMethod,
            catalog,
            entitlement: albumCtx?.entitlement || null,
            confirmExtra: source === 'standalone' ? true : confirmExtra,
          }),
        );

        if (albumCtx?.entitlement?.id && quote.freeImagesUsed > 0) {
          const ent = await unit.one(
            'SELECT total_quantity, used_quantity FROM print_gift_entitlements WHERE id=? FOR UPDATE',
            [albumCtx.entitlement.id],
          );
          if (
            !ent ||
            Number(ent.used_quantity) + quote.freeImagesUsed > Number(ent.total_quantity)
          ) {
            throw new SqlProblem(409, 'Lượt ảnh in tặng vừa thay đổi. Vui lòng tải lại trang.');
          }
          await unit.execute(
            'UPDATE print_gift_entitlements SET used_quantity = used_quantity + ?, updated_at=? WHERE id=?',
            [quote.freeImagesUsed, now, albumCtx.entitlement.id],
          );
        }

        const isFreeOrder = quote.totalToPay === 0;
        const expiresAt = isFreeOrder ? null : new Date(+now + PRINT_PAYMENT_HOLD_MS);
        const paymentReference = isFreeOrder
          ? null
          : 'PRIN' + randomBytes(8).toString('hex').toUpperCase();

        const orderId = await unit.insert('print_orders', {
          order_code: createOrderCode(),
          client_id: targetClientSqlId,
          created_by: a.sqlId,
          assigned_to: null,
          source,
          album_service_type: albumCtx ? albumCtx.sourceType : null,
          source_order_id: albumCtx ? albumCtx.sqlOrderId : null,
          album_id: albumCtx ? albumCtx.albumSqlId : null,
          package_id: albumCtx ? albumCtx.packageSqlId : null,
          package_name: albumCtx ? albumCtx.packageName : '',
          entitlement_id: albumCtx?.entitlement?.id || null,
          status: isFreeOrder ? 'received' : 'awaiting_payment',
          payment_status: isFreeOrder ? 'free' : 'pending',
          pricing: json({
            printSubtotal: quote.printSubtotal,
            frameSubtotal: quote.frameSubtotal,
            glassSubtotal: quote.glassSubtotal,
            shippingFee: quote.shippingFee,
            giftDiscount: quote.giftDiscount,
            extraFee: quote.extraFee,
            totalAmount: quote.totalAmount,
            totalToPay: quote.totalToPay,
            freeImagesUsed: quote.freeImagesUsed,
            extraImagesCount: quote.extraImagesCount,
            totalCopies: quote.totalCopies,
            totalItems: quote.totalItems,
          }),
          payment_reference: paymentReference,
          studio_note: '',
          customer_note: customerNote,
          locked_at: now,
          confirmed_at: isFreeOrder ? now : null,
          expires_at: expiresAt,
          version: 0,
          checkout_key: key,
          fingerprint,
          created_at: now,
          updated_at: now,
        });

        if (!isFreeOrder && paymentReference && expiresAt) {
          const cfg = paymentProviderConfig();
          await unit.insert('print_payments', {
            print_order_id: orderId,
            client_id: targetClientSqlId,
            kind: 'payment',
            amount: quote.totalToPay,
            received: 0,
            method: 'sepay',
            reference: paymentReference,
            provider: 'sepay',
            mode: cfg.mode,
            bank_code: cfg.bankCode,
            bank_gateway: cfg.bankGateway,
            bank_name: cfg.bankName,
            account_number: cfg.accountNumber,
            account_name: cfg.accountName,
            status: 'pending',
            expires_at: expiresAt,
            created_at: now,
            updated_at: now,
          });
        }

        for (const item of quote.items) {
          const uploadSqlId =
            source === 'album' ? fileSqlIds.get(item.sourcePhotoId || '') : item.uploadFileId;
          await unit.insert('print_order_items', {
            print_order_id: orderId,
            source_kind: item.sourceKind,
            upload_file_id: uploadSqlId || null,
            source_photo_id: item.sourcePhotoId || null,
            file_name: item.fileName,
            material_id: await unit.resolve('print_materials', item.materialId, [
              'print_materials',
            ]),
            material_name: item.materialName,
            size_id: await unit.resolve('print_sizes', item.sizeId, ['print_sizes']),
            size_name: item.sizeName,
            frame_id: await unit.resolve('print_frames', item.frameId, ['print_frames']),
            frame_name: item.frameName,
            glass_id: await unit.resolve('print_glasses', item.glassId, ['print_glasses']),
            glass_name: item.glassName,
            quantity: item.quantity,
            free_units: item.freeUnits,
            paid_units: item.paidUnits,
            unit_print_price: item.unitPrintPrice,
            unit_frame_price: item.unitFramePrice,
            unit_glass_price: item.unitGlassPrice,
            print_subtotal: item.printSubtotal,
            frame_subtotal: item.frameSubtotal,
            glass_subtotal: item.glassSubtotal,
            gift_discount: item.giftDiscount,
            line_total: item.lineTotal,
            note: item.note || '',
            created_at: now,
            updated_at: now,
          });
        }

        await unit.insert('print_shipping_information', {
          print_order_id: orderId,
          client_id: targetClientSqlId,
          delivery_method: deliveryMethod,
          recipient_name: recipientName,
          phone,
          address,
          note: shippingNote,
          carrier: '',
          tracking_code: '',
          estimated_delivery_at: null,
          created_at: now,
          updated_at: now,
        });

        await unit.insert('print_order_status_history', {
          print_order_id: orderId,
          old_status: '',
          new_status: isFreeOrder ? 'received' : 'awaiting_payment',
          updated_by: a.sqlId,
          updated_by_name: a.name || a.username || 'Khách hàng',
          note: isFreeOrder
            ? 'Đơn sử dụng 100% ảnh tặng từ gói chụp, tự động tiếp nhận.'
            : 'Khởi tạo đơn in ảnh, chờ xác nhận thanh toán SePay.',
          tracking_code: '',
          at: now,
        });

        const orderRow = await unit.one('SELECT * FROM print_orders WHERE id=?', [orderId]);
        return sqlPrintOrderDto(unit, orderRow!, a);
      }, true);

      sendResponse(res, 201, true, 'Đã tạo đơn in ảnh.', detail);
    }),
  );

  router.get(
    '/',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      await expireSqlPrintOrders();
      const a = actor(req);
      const page = Math.max(1, Number(req.query.page || 1));
      const limit = Math.min(100, Math.max(1, Number(req.query.limit || 20)));
      const result = await readSql(async (unit) => {
        const where: string[] = [];
        const args: unknown[] = [];
        if (!isStaff(a)) {
          where.push('o.client_id=?');
          args.push(a.sqlId);
        } else {
          if (req.query.clientId) {
            where.push('o.client_id=?');
            args.push(await unit.resolve('users', entityId(req.query.clientId), ['users']));
          }
          if (req.query.assignedTo) {
            where.push('o.assigned_to=?');
            args.push(await unit.resolve('users', entityId(req.query.assignedTo), ['users']));
          }
        }
        if (req.query.status) {
          where.push('o.status=?');
          args.push(String(req.query.status));
        }
        if (req.query.source && ['standalone', 'album'].includes(String(req.query.source))) {
          where.push('o.source=?');
          args.push(String(req.query.source));
        }
        if (req.query.paymentStatus) {
          where.push('o.payment_status=?');
          args.push(String(req.query.paymentStatus));
        }
        if (req.query.from) {
          where.push('o.created_at >= ?');
          args.push(new Date(String(req.query.from)));
        }
        if (req.query.to) {
          const end = new Date(String(req.query.to));
          end.setHours(23, 59, 59, 999);
          where.push('o.created_at <= ?');
          args.push(end);
        }
        if (req.query.search && typeof req.query.search === 'string' && req.query.search.trim()) {
          const q = `%${req.query.search.trim()}%`;
          where.push(
            '(o.order_code LIKE ? OR o.payment_reference LIKE ? OR u.name LIKE ? OR u.username LIKE ?)',
          );
          args.push(q, q, q, q);
        }
        const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
        const countRow = await unit.one<{ cnt: number }>(
          `SELECT COUNT(*) AS cnt FROM print_orders o JOIN users u ON u.id=o.client_id ${clause}`,
          args,
        );
        const rows = await unit.rows(
          `SELECT o.* FROM print_orders o JOIN users u ON u.id=o.client_id ${clause} ORDER BY o.created_at DESC LIMIT ? OFFSET ?`,
          [...args, limit, (page - 1) * limit],
        );
        const items = await Promise.all(
          rows.map(async (row) => {
            const full = await sqlPrintOrderDto(unit, row, a);
            const firstPayment = full.payments.find((p) => p.kind === 'payment');
            return {
              ...full,
              paymentMethod:
                firstPayment?.method || (row.payment_status === 'free' ? 'free' : null),
            };
          }),
        );
        const total = Number(countRow?.cnt || 0);
        return {
          items: req.query.paymentMethod
            ? items.filter((item) => item.paymentMethod === req.query.paymentMethod)
            : items,
          total,
          page,
          limit,
          totalPages: Math.max(1, Math.ceil(total / limit)),
        };
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );

  router.get(
    '/:id',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      await expireSqlPrintOrders();
      const a = actor(req);
      const detail = await readSql(async (unit) => {
        const id = await unit.resolve('print_orders', req.params.id, ['print_orders']);
        const order = await unit.one('SELECT * FROM print_orders WHERE id=?', [id]);
        if (!order || (String(order.client_id) !== a.sqlId && !isStaff(a))) {
          throw new SqlProblem(404, 'Không tìm thấy đơn in ảnh.');
        }
        return sqlPrintOrderDto(unit, order, a);
      });
      sendResponse(res, 200, true, 'OK', detail);
    }),
  );

  router.get(
    '/:id/items/:itemId/image',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      const a = actor(req);
      const found = await readSql(async (unit) => {
        const orderId = await unit.resolve('print_orders', req.params.id, ['print_orders']);
        const order = await unit.one('SELECT * FROM print_orders WHERE id=?', [orderId]);
        if (!order || (String(order.client_id) !== a.sqlId && !isStaff(a))) {
          throw new SqlProblem(404, 'Không tìm thấy đơn in ảnh.');
        }
        const itemId = await unit.resolve('print_order_items', req.params.itemId, [
          'print_order_items',
        ]);
        const item = await unit.one(
          'SELECT * FROM print_order_items WHERE id=? AND print_order_id=?',
          [itemId, orderId],
        );
        if (!item || !item.upload_file_id)
          throw new SqlProblem(404, 'Không tìm thấy ảnh của đơn in.');
        const file = await unit.one('SELECT * FROM print_uploaded_files WHERE id=?', [
          item.upload_file_id,
        ]);
        if (!file) throw new SqlProblem(404, 'Tệp ảnh không còn tồn tại.');
        return { item, file };
      });
      try {
        await sendPrintStoredFile(
          res,
          req.query.size === 'thumb' ? found.file.thumb_storage_id : found.file.storage_id,
          req.query.download === 'true'
            ? found.item.file_name || found.file.original_name
            : undefined,
        );
      } catch (error) {
        if (error instanceof WorkflowProblem) throw new SqlProblem(error.status, error.message);
        throw error;
      }
    }),
  );

  router.patch(
    '/:id/status',
    roles(0, 1),
    handle(async (req, res) => {
      const a = actor(req);
      const body = req.body || {};
      const nextStatus = body.status as keyof typeof PRINT_STATUS_LABELS;
      if (!(nextStatus in PRINT_STATUS_LABELS)) {
        throw new SqlProblem(400, 'Trạng thái đơn in không hợp lệ.');
      }
      const detail = await transaction(async (unit) => {
        await lockActor(unit, a, [0, 1]);
        const id = await unit.resolve('print_orders', req.params.id, ['print_orders']);
        const order = await unit.one('SELECT * FROM print_orders WHERE id=? FOR UPDATE', [id]);
        if (!order) throw new SqlProblem(404, 'Không tìm thấy đơn in.');
        if (body.expectedVersion !== undefined && Number(body.expectedVersion) !== order.version) {
          throw new SqlProblem(409, 'Đơn in vừa thay đổi. Vui lòng tải lại.');
        }
        const oldStatus = order.status as keyof typeof PRINT_STATUS_LABELS;
        if (oldStatus !== nextStatus) {
          const allowed = PRINT_STATUS_TRANSITIONS[oldStatus] || [];
          if (!allowed.includes(nextStatus)) {
            throw new SqlProblem(
              400,
              `Không thể chuyển trạng thái từ "${PRINT_STATUS_LABELS[oldStatus]}" sang "${PRINT_STATUS_LABELS[nextStatus]}".`,
            );
          }
        }
        const shipping = await unit.one(
          'SELECT * FROM print_shipping_information WHERE print_order_id=? FOR UPDATE',
          [id],
        );
        const trackingCode = text(body.trackingCode, 120, false);
        const carrier = text(body.carrier, 120, false);
        const note = text(body.note, 1000, false);
        if (shipping) {
          const finalTracking = trackingCode || shipping.tracking_code;
          if (
            nextStatus === 'shipping' &&
            shipping.delivery_method === 'delivery' &&
            !finalTracking
          ) {
            throw new SqlProblem(400, 'Vui lòng nhập mã vận đơn khi chuyển sang Đang vận chuyển.');
          }
          await unit.update('print_shipping_information', 'id', String(shipping.id), {
            tracking_code: finalTracking,
            carrier: carrier || shipping.carrier,
            estimated_delivery_at:
              body.estimatedDeliveryAt !== undefined
                ? body.estimatedDeliveryAt
                  ? new Date(body.estimatedDeliveryAt)
                  : null
                : shipping.estimated_delivery_at,
            updated_at: new Date(),
          });
        }
        const assignedSqlId =
          body.assignedTo !== undefined
            ? body.assignedTo
              ? await unit.resolve('users', entityId(body.assignedTo), ['users'])
              : null
            : order.assigned_to;
        const now = new Date();
        await unit.update('print_orders', 'id', id, {
          status: nextStatus,
          studio_note:
            body.studioNote !== undefined ? text(body.studioNote, 2000, false) : order.studio_note,
          assigned_to: assignedSqlId,
          version: Number(order.version) + 1,
          updated_at: now,
        });
        if (nextStatus === 'cancelled' && oldStatus !== 'cancelled') {
          await unit.execute(
            "UPDATE print_payments SET status='void', updated_at=? WHERE print_order_id=? AND status='pending'",
            [now, id],
          );
          await releaseUnusedPrintGift(unit, order, now);
        }
        await unit.insert('print_order_status_history', {
          print_order_id: id,
          old_status: oldStatus,
          new_status: nextStatus,
          updated_by: a.sqlId,
          updated_by_name: a.name || a.username || 'Admin',
          note: note || (oldStatus === nextStatus ? 'Cập nhật thông tin xử lý đơn.' : ''),
          tracking_code: trackingCode || shipping?.tracking_code || '',
          at: now,
        });
        return sqlPrintOrderDto(
          unit,
          (await unit.one('SELECT * FROM print_orders WHERE id=?', [id]))!,
          a,
        );
      }, true);
      sendResponse(res, 200, true, 'Đã cập nhật trạng thái đơn in.', detail);
    }),
  );

  router.post(
    '/:id/cancel',
    roles(0, 1, 6),
    handle(async (req, res) => {
      const a = actor(req);
      const note = text(req.body?.reason || 'Khách hàng hủy đơn in.', 1000, false) || 'Hủy đơn in.';
      const detail = await transaction(async (unit) => {
        const id = await unit.resolve('print_orders', req.params.id, ['print_orders']);
        const order = await unit.one('SELECT * FROM print_orders WHERE id=? FOR UPDATE', [id]);
        if (!order) throw new SqlProblem(404, 'Không tìm thấy đơn in.');
        const owner = String(order.client_id) === a.sqlId;
        if (!owner && !isAdmin(a)) throw new SqlProblem(403, 'Không có quyền hủy đơn in này.');
        const okOwner = ['awaiting_payment', 'paid', 'received'].includes(order.status);
        const okAdmin = ['awaiting_payment', 'paid', 'received', 'checking_file', 'issue'].includes(
          order.status,
        );
        if ((owner && !isAdmin(a) && !okOwner) || (isAdmin(a) && !okAdmin)) {
          throw new SqlProblem(409, 'Đơn đang trong quá trình in/gia công, không thể hủy.');
        }
        const now = new Date();
        await unit.execute(
          "UPDATE print_payments SET status='void', updated_at=? WHERE print_order_id=? AND status='pending'",
          [now, id],
        );
        await releaseUnusedPrintGift(unit, order, now);
        await unit.update('print_orders', 'id', id, {
          status: 'cancelled',
          version: Number(order.version) + 1,
          updated_at: now,
        });
        await unit.insert('print_order_status_history', {
          print_order_id: id,
          old_status: order.status,
          new_status: 'cancelled',
          updated_by: a.sqlId,
          updated_by_name: a.name || a.username,
          note,
          tracking_code: '',
          at: now,
        });
        return sqlPrintOrderDto(
          unit,
          (await unit.one('SELECT * FROM print_orders WHERE id=?', [id]))!,
          a,
        );
      }, true);
      sendResponse(res, 200, true, 'Đã hủy đơn in ảnh.', detail);
    }),
  );

  router.post(
    '/:id/reconcile',
    roles(0, 1),
    handle(async (req, res) => {
      const a = actor(req);
      const note = text(req.body?.note, 1000);
      const detail = await transaction(async (unit) => {
        await lockActor(unit, a, [0, 1]);
        const id = await unit.resolve('print_orders', req.params.id, ['print_orders']);
        const order = await unit.one('SELECT * FROM print_orders WHERE id=? FOR UPDATE', [id]);
        if (!order) throw new SqlProblem(404, 'Không tìm thấy đơn in.');
        if (order.status !== 'awaiting_payment' || order.payment_status === 'paid') {
          throw new SqlProblem(409, 'Đơn không ở trạng thái chờ thanh toán.');
        }
        const payment = await unit.one(
          "SELECT * FROM print_payments WHERE print_order_id=? AND kind='payment' AND status='pending' FOR UPDATE",
          [id],
        );
        if (!payment) throw new SqlProblem(404, 'Không tìm thấy yêu cầu thanh toán.');
        const now = new Date();
        const catId = await ensureSqlCategory(unit, 'Thu tiền in ảnh', 'income');
        const txId = await unit.insert('finance_transactions', {
          category_id: catId,
          type: 'income',
          amount: integer(payment.amount),
          description: `Thu đơn in ảnh ${order.order_code}`,
          transaction_at: now,
          created_by: a.sqlId,
          refund_processed: false,
          payment_source: 'manual',
          print_order_id: id,
          print_payment_id: payment.id,
          created_at: now,
          updated_at: now,
        });
        await unit.update('print_payments', 'id', String(payment.id), {
          method: ['bank_transfer', 'cash', 'manual', 'other'].includes(req.body?.method)
            ? req.body.method
            : 'manual',
          received: integer(payment.amount),
          status: 'paid',
          paid_at: now,
          actor_id: a.sqlId,
          note,
          transaction_id: txId,
          updated_at: now,
        });
        await unit.update('print_orders', 'id', id, {
          status: 'paid',
          payment_status: 'paid',
          confirmed_at: now,
          locked_at: order.locked_at || now,
          version: Number(order.version) + 1,
          updated_at: now,
        });
        await unit.insert('print_order_status_history', {
          print_order_id: id,
          old_status: order.status,
          new_status: 'paid',
          updated_by: a.sqlId,
          updated_by_name: a.name || a.username || 'Admin',
          note: `Xác nhận thanh toán thủ công: ${note}`,
          tracking_code: '',
          at: now,
        });
        return sqlPrintOrderDto(
          unit,
          (await unit.one('SELECT * FROM print_orders WHERE id=?', [id]))!,
          a,
        );
      }, true);
      sendResponse(res, 200, true, 'Đã xác nhận thanh toán thủ công cho đơn in.', detail);
    }),
  );

  router.post(
    '/:id/refund',
    roles(0, 1),
    handle(async (req, res) => {
      const a = actor(req);
      const note = text(req.body?.note, 1000);
      const detail = await transaction(async (unit) => {
        await lockActor(unit, a, [0, 1]);
        const id = await unit.resolve('print_orders', req.params.id, ['print_orders']);
        const order = await unit.one('SELECT * FROM print_orders WHERE id=? FOR UPDATE', [id]);
        if (!order) throw new SqlProblem(404, 'Không tìm thấy đơn in.');
        const paidRow = await unit.one<{ s: string }>(
          "SELECT COALESCE(SUM(amount),0) AS s FROM print_payments WHERE print_order_id=? AND kind='payment' AND status='paid'",
          [id],
        );
        const refRow = await unit.one<{ s: string }>(
          "SELECT COALESCE(SUM(amount),0) AS s FROM print_payments WHERE print_order_id=? AND kind='refund'",
          [id],
        );
        const refundable = Math.max(0, integer(paidRow?.s || 0) - integer(refRow?.s || 0));
        const amount = integer(
          req.body?.amount ?? refundable,
          'Số tiền hoàn',
          1,
          Math.max(1, refundable),
        );
        if (refundable < 1) throw new SqlProblem(400, 'Đơn không còn số dư để hoàn tiền.');
        const now = new Date();
        const catId = await ensureSqlCategory(unit, 'Hoàn tiền in ảnh', 'expense');
        const payId = await unit.insert('print_payments', {
          print_order_id: id,
          client_id: order.client_id,
          kind: 'refund',
          amount,
          received: amount,
          method: 'manual',
          reference: 'PRRF' + randomBytes(8).toString('hex').toUpperCase(),
          status: 'refunded',
          actor_id: a.sqlId,
          note,
          paid_at: now,
          created_at: now,
          updated_at: now,
        });
        const txId = await unit.insert('finance_transactions', {
          category_id: catId,
          type: 'expense',
          amount,
          description: `Hoàn tiền đơn in ảnh ${order.order_code}: ${note}`,
          transaction_at: now,
          created_by: a.sqlId,
          refund_processed: true,
          payment_source: 'manual',
          print_order_id: id,
          print_payment_id: payId,
          created_at: now,
          updated_at: now,
        });
        await unit.update('print_payments', 'id', payId, { transaction_id: txId, updated_at: now });
        await unit.update('print_orders', 'id', id, {
          payment_status: amount === refundable ? 'refunded' : 'partial_refund',
          version: Number(order.version) + 1,
          updated_at: now,
        });
        await unit.insert('print_order_status_history', {
          print_order_id: id,
          old_status: order.status,
          new_status: order.status,
          updated_by: a.sqlId,
          updated_by_name: a.name || a.username || 'Admin',
          note: `Hoàn tiền ${amount.toLocaleString('vi-VN')} đ: ${note}`,
          tracking_code: '',
          at: now,
        });
        return sqlPrintOrderDto(
          unit,
          (await unit.one('SELECT * FROM print_orders WHERE id=?', [id]))!,
          a,
        );
      }, true);
      sendResponse(res, 200, true, 'Đã ghi nhận hoàn tiền đơn in.', detail);
    }),
  );

  router.post(
    '/:id/note',
    roles(0, 1, 7),
    handle(async (req, res) => {
      const a = actor(req);
      const note = text(req.body?.note, 1000);
      const detail = await transaction(async (unit) => {
        const id = await unit.resolve('print_orders', req.params.id, ['print_orders']);
        const order = await unit.one('SELECT * FROM print_orders WHERE id=? FOR UPDATE', [id]);
        if (!order) throw new SqlProblem(404, 'Không tìm thấy đơn in.');
        const now = new Date();
        await unit.update('print_orders', 'id', id, {
          studio_note: note,
          version: Number(order.version) + 1,
          updated_at: now,
        });
        await unit.insert('print_order_status_history', {
          print_order_id: id,
          old_status: order.status,
          new_status: order.status,
          updated_by: a.sqlId,
          updated_by_name: a.name || a.username,
          note: `Ghi chú hỗ trợ: ${note}`,
          tracking_code: '',
          at: now,
        });
        return sqlPrintOrderDto(
          unit,
          (await unit.one('SELECT * FROM print_orders WHERE id=?', [id]))!,
          a,
        );
      }, true);
      sendResponse(res, 200, true, 'Đã lưu ghi chú đơn in.', detail);
    }),
  );

  return router;
}
