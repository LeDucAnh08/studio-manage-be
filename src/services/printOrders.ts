import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isValidObjectId, type ClientSession, Types } from 'mongoose';
import User from '../models/User';
import Package from '../models/Package';
import Booking from '../models/Booking';
import BookingWorkflow from '../models/BookingWorkflow';
import BookingAlbum from '../models/BookingAlbum';
import BookingAlbumPhoto from '../models/BookingAlbumPhoto';
import BookingDeliveryPhoto from '../models/BookingDeliveryPhoto';
import ConceptDetail from '../models/ConceptDetail';
import ConceptOrder from '../models/ConceptOrder';
import ConceptAlbum from '../models/ConceptAlbum';
import ConceptPhoto from '../models/ConceptPhoto';
import ConceptDeliveryPhoto from '../models/ConceptDeliveryPhoto';
import PrintOrder, { PRINT_ORDER_STATUSES, type PrintOrderStatus } from '../models/PrintOrder';
import PrintOrderItem from '../models/PrintOrderItem';
import PrintOrderStatusHistory from '../models/PrintOrderStatusHistory';
import PrintGiftEntitlement from '../models/PrintGiftEntitlement';
import PrintPayment from '../models/PrintPayment';
import PrintUploadFile from '../models/PrintUploadFile';
import ShippingInformation from '../models/ShippingInformation';
import { deliveryFile } from './bookingDelivery';
import { readDriveImage, type DriveImage } from './driveAlbumSource';
import { loadPrintCatalogLookup } from './printCatalog';
import { calculatePrintQuote, type QuoteItemInput } from './printPricing';
import {
  createPrintPaymentRecord,
  createPrintRefundTransaction,
  PRINT_PAYMENT_HOLD_MS,
  printPaymentDto,
  recordPrintIncomeTransaction,
} from './printPayments';
import { storePrintImageBuffer } from './printStorage';
import { WorkflowProblem, withResourceTransaction } from './workflowTransactions';
import type { PrintGiftConfig } from '../models/printGiftSchema';

export const PRINT_STATUS_LABELS: Record<PrintOrderStatus, string> = {
  awaiting_payment: 'Chờ thanh toán',
  paid: 'Đã thanh toán',
  received: 'Đã tiếp nhận',
  checking_file: 'Đang kiểm tra file',
  printing: 'Đang in',
  framing: 'Đang gia công khung/kính',
  packing: 'Đang đóng gói',
  shipping: 'Đang vận chuyển',
  delivered: 'Đã giao',
  completed: 'Hoàn thành',
  cancelled: 'Đã hủy',
  issue: 'Có vấn đề cần xử lý',
};

export const PRINT_STATUS_TRANSITIONS: Record<PrintOrderStatus, readonly PrintOrderStatus[]> = {
  awaiting_payment: ['cancelled'],
  paid: ['received', 'checking_file', 'issue', 'cancelled'],
  received: ['checking_file', 'printing', 'issue', 'cancelled'],
  checking_file: ['printing', 'issue', 'cancelled'],
  printing: ['framing', 'packing', 'issue'],
  framing: ['packing', 'issue'],
  packing: ['shipping', 'delivered', 'issue'],
  shipping: ['delivered', 'issue'],
  delivered: ['completed', 'issue'],
  issue: ['received', 'checking_file', 'printing', 'framing', 'packing', 'shipping', 'cancelled'],
  completed: [],
  cancelled: [],
};

const isAdmin = (actor: any) => actor.roles.some((role: number) => role === 0 || role === 1);
const isSale = (actor: any) => actor.roles.includes(7);
const isStaffViewer = (actor: any) => isAdmin(actor) || isSale(actor);

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

const text = (value: unknown, max: number, required = true) => {
  if (typeof value !== 'string') {
    if (!required && (value === undefined || value === null)) return '';
    throw new WorkflowProblem(400, 'Dữ liệu văn bản không hợp lệ.');
  }
  const trimmed = value.trim();
  if (required && !trimmed) throw new WorkflowProblem(400, 'Thiếu thông tin bắt buộc.');
  if (trimmed.length > max) throw new WorkflowProblem(400, `Nội dung tối đa ${max} ký tự.`);
  return trimmed;
};

const phoneText = (value: unknown) => {
  const clean = text(value, 30, true).replace(/\s+/g, '');
  if (!/^(?:\+?84|0)\d{8,11}$/.test(clean)) {
    throw new WorkflowProblem(400, 'Số điện thoại nhận hàng không hợp lệ.');
  }
  return clean;
};

const createOrderCode = () => {
  const day = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 10).replace(/-/g, '');
  return `IN-${day}-${randomBytes(3).toString('hex').toUpperCase()}`;
};

export interface AlbumPrintPhotoCandidate {
  id: string;
  sourceKind: 'album_local' | 'album_drive';
  fileName: string;
  width?: number;
  height?: number;
  thumbnailUrl: string;
}

export async function getAlbumPrintContext(
  sourceType: 'yearbook' | 'concept',
  sourceOrderId: string,
  actor: any,
  session?: ClientSession,
) {
  if (!isValidObjectId(sourceOrderId)) {
    throw new WorkflowProblem(404, 'Không tìm thấy đơn chụp.');
  }

  let clientId: Types.ObjectId;
  let albumId: Types.ObjectId | null = null;
  let packageId: Types.ObjectId;
  let packageName = '';
  let printGift: PrintGiftConfig | undefined;
  let eligible = false;
  let blockReason = '';
  let completedAt: Date | null = null;
  let photos: AlbumPrintPhotoCandidate[] = [];

  if (sourceType === 'yearbook') {
    const booking = await Booking.findById(sourceOrderId).session(session || null);
    const workflow = await BookingWorkflow.findOne({ booking: sourceOrderId }).session(
      session || null,
    );
    if (!booking || !workflow) throw new WorkflowProblem(404, 'Không tìm thấy đơn chụp kỷ yếu.');
    if (String(booking.client) !== String(actor._id) && !isStaffViewer(actor)) {
      throw new WorkflowProblem(403, 'Không có quyền truy cập đơn chụp này.');
    }
    clientId = booking.client;
    packageId = booking.package;
    packageName = booking.packageName || booking.packageSnapshot?.name || 'Gói kỷ yếu';
    const pkg = await Package.findById(booking.package).session(session || null).lean();
    printGift = (booking.packageSnapshot as any)?.printGift || (pkg as any)?.printGift;

    const album = await BookingAlbum.findOne({ booking: booking._id }).session(session || null);
    albumId = album?._id ?? null;

    const totalRequired = workflow.quote?.totalRequired || 0;
    const netPaid = (workflow.payments || []).reduce(
      (sum: number, p: any) => sum + (p.kind === 'refund' ? -p.amount : p.amount),
      0,
    );
    const paidInFull = totalRequired > 0 && netPaid >= totalRequired;
    const selectionDone = !album || !['draft', 'selecting', 'awaiting_extra'].includes(album.status);
    const openRevisions = (workflow.progress?.revisionRequests || []).some(
      (r: any) => r.status === 'open',
    );
    const version = workflow.progress?.deliveryVersion || 0;
    const feedbackAndFinalDone =
      ['accepted', 'completed'].includes(workflow.lifecycle) &&
      !openRevisions &&
      version > 0;
    completedAt = workflow.feedback?.at || workflow.progress?.acceptedAt || null;

    if (!paidInFull) blockReason = 'Cần thanh toán đầy đủ trước khi chọn ảnh in.';
    else if (!selectionDone) blockReason = 'Cần hoàn tất chọn ảnh trong album trước khi in.';
    else if (!feedbackAndFinalDone)
      blockReason = 'Chỉ được chọn ảnh in sau khi hoàn tất feedback và nghiệm thu ảnh final.';

    if (version > 0) {
      const latestEntry = [...(workflow.deliveryHistory || [])]
        .reverse()
        .find((entry: any) => entry.version === version);
      const localIds = latestEntry?.photos?.length
        ? latestEntry.photos
        : workflow.progress?.photos || [];
      const driveIds = latestEntry?.drivePhotos?.length
        ? latestEntry.drivePhotos
        : workflow.progress?.drivePhotos || [];

      const [localRows, driveRows] = await Promise.all([
        localIds.length
          ? BookingDeliveryPhoto.find({
              _id: { $in: localIds },
              deletedAt: { $exists: false },
            })
              .session(session || null)
              .lean()
          : [],
        driveIds.length
          ? BookingAlbumPhoto.find({ _id: { $in: driveIds }, available: true })
              .session(session || null)
              .lean()
          : [],
      ]);

      photos = [
        ...(localRows as any[]).map((row) => ({
          id: String(row._id),
          sourceKind: 'album_local' as const,
          fileName: row.name,
          width: row.width,
          height: row.height,
          thumbnailUrl: `/api/bookings/${booking._id}/delivery/photos/${row._id}?size=thumb`,
        })),
        ...(driveRows as any[]).map((row) => ({
          id: String(row._id),
          sourceKind: 'album_drive' as const,
          fileName: row.drive?.name || 'anh-final.jpg',
          width: row.drive?.width,
          height: row.drive?.height,
          thumbnailUrl: `/api/bookings/${booking._id}/delivery/drive-photos/${row._id}?size=thumb`,
        })),
      ];
    }
    if (!blockReason && photos.length === 0) {
      blockReason = 'Chưa có tệp ảnh final trong album để chọn in.';
    }
    eligible = !blockReason && photos.length > 0;
  } else {
    const order = await ConceptOrder.findById(sourceOrderId).session(session || null);
    if (!order) throw new WorkflowProblem(404, 'Không tìm thấy đơn chụp concept.');
    if (String(order.client) !== String(actor._id) && !isStaffViewer(actor)) {
      throw new WorkflowProblem(403, 'Không có quyền truy cập đơn chụp này.');
    }
    clientId = order.client;
    packageId = order.package;
    packageName = order.snapshot?.name || 'Gói concept';
    const pkg = await ConceptDetail.findById(order.package).session(session || null).lean();
    printGift = order.snapshot?.printGift || (pkg as any)?.printGift;

    const album = await ConceptAlbum.findOne({ order: order._id }).session(session || null);
    albumId = album?._id ?? null;

    const balancePaid = order.paymentRequests.some(
      (p: any) => p.kind === 'balance' && p.status === 'paid',
    );
    const hasPendingPayments = order.paymentRequests.some((p: any) => p.status === 'pending');
    const paidInFull = balancePaid && !hasPendingPayments;
    const version = album?.deliveryVersion || 0;
    const feedbackAndFinalDone = Boolean(
      album && album.status === 'completed' && version > 0 && ['shot', 'completed'].includes(order.status),
    );
    completedAt = (order as any).completedAt || (album as any)?.updatedAt || null;

    if (!paidInFull) blockReason = 'Cần thanh toán đầy đủ trước khi chọn ảnh in.';
    else if (!album || ['draft', 'selecting', 'awaiting_extra'].includes(album.status))
      blockReason = 'Cần hoàn tất chọn ảnh trong album trước khi in.';
    else if (!feedbackAndFinalDone)
      blockReason = 'Chỉ được chọn ảnh in sau khi hoàn tất feedback và nghiệm thu ảnh final.';

    if (album && version > 0) {
      const [localRows, driveRows] = await Promise.all([
        ConceptDeliveryPhoto.find({
          order: order._id,
          publishedVersions: version,
          deletedAt: { $exists: false },
        })
          .session(session || null)
          .lean(),
        ConceptPhoto.find({
          album: album._id,
          deliveryVersion: version,
          available: true,
        })
          .session(session || null)
          .lean(),
      ]);

      photos = [
        ...(localRows as any[]).map((row) => ({
          id: String(row._id),
          sourceKind: 'album_local' as const,
          fileName: row.name,
          width: row.width,
          height: row.height,
          thumbnailUrl: `/api/concept-orders/${order._id}/delivery/photos/${row._id}?size=thumb`,
        })),
        ...(driveRows as any[]).map((row) => ({
          id: String(row._id),
          sourceKind: 'album_drive' as const,
          fileName: row.drive?.name || 'anh-final.jpg',
          width: row.drive?.width,
          height: row.drive?.height,
          thumbnailUrl: `/api/concept-orders/${order._id}/album/photos/${row._id}?size=thumb`,
        })),
      ];
    }
    if (!blockReason && photos.length === 0) {
      blockReason = 'Chưa có tệp ảnh final trong album để chọn in.';
    }
    eligible = !blockReason && photos.length > 0;
  }

  let entitlement = await PrintGiftEntitlement.findOne({
    sourceType,
    sourceOrderId,
  }).session(session || null);

  if (eligible && printGift?.enabled && printGift.quantity > 0) {
    const expiresAt =
      printGift.validDays && completedAt
        ? new Date(+new Date(completedAt) + printGift.validDays * 86_400_000)
        : printGift.validDays
          ? new Date(Date.now() + printGift.validDays * 86_400_000)
          : null;
    if (!entitlement) {
      const created = await PrintGiftEntitlement.create(
        [
          {
            client: clientId,
            sourceType,
            sourceOrderId,
            albumId,
            packageId,
            packageName,
            totalQuantity: printGift.quantity,
            usedQuantity: 0,
            sizeId: printGift.sizeId,
            sizeName: printGift.sizeName,
            materialId: printGift.materialId,
            materialName: printGift.materialName,
            includeFrame: Boolean(printGift.includeFrame),
            includeGlass: Boolean(printGift.includeGlass),
            allowCustomConfig: Boolean(printGift.allowCustomConfig),
            extraPrintPrice: printGift.extraPrintPrice || 0,
            expiresAt,
          },
        ],
        { session },
      );
      entitlement = created[0];
    }
  }

  return {
    sourceType,
    sourceOrderId,
    clientId,
    albumId,
    packageId,
    packageName,
    eligible,
    blockReason,
    printGift,
    entitlement,
    photos,
  };
}

export async function expirePrintOrders(now = new Date()) {
  const expired = await PrintOrder.find({
    status: 'awaiting_payment',
    expiresAt: { $lte: now },
  })
    .select('_id')
    .lean();
  for (const row of expired) {
    await withResourceTransaction(async (session) => {
      const order = await PrintOrder.findOne({
        _id: row._id,
        status: 'awaiting_payment',
        expiresAt: { $lte: now },
      }).session(session);
      if (!order) return;
      if (order.entitlementId && order.pricing.freeImagesUsed > 0) {
        await PrintGiftEntitlement.updateOne(
          { _id: order.entitlementId, usedQuantity: { $gte: order.pricing.freeImagesUsed } },
          { $inc: { usedQuantity: -order.pricing.freeImagesUsed } },
          { session },
        );
      }
      await PrintPayment.updateMany(
        { printOrder: order._id, status: 'pending' },
        { $set: { status: 'void' } },
        { session },
      );
      order.status = 'cancelled';
      order.paymentStatus = 'unpaid';
      order.version += 1;
      await order.save({ session });
      await PrintOrderStatusHistory.create(
        [
          {
            printOrder: order._id,
            oldStatus: 'awaiting_payment',
            newStatus: 'cancelled',
            updatedBy: order.client,
            updatedByName: 'Hệ thống',
            note: 'Hết thời hạn thanh toán SePay; đơn tự động hủy và hoàn lượt ảnh tặng (nếu có).',
            at: now,
          },
        ],
        { session },
      );
    });
  }
}

export async function quotePrintOrder(input: any, actor: any) {
  const source = input?.source === 'album' ? 'album' : 'standalone';
  const deliveryMethod = input?.deliveryMethod === 'pickup' ? 'pickup' : 'delivery';
  const confirmExtra = input?.confirmExtra === true;
  const rawItems = Array.isArray(input?.items) ? input.items : [];
  if (!rawItems.length) throw new WorkflowProblem(400, 'Chọn ít nhất 1 ảnh để tính giá in.');

  const catalog = await loadPrintCatalogLookup();
  let entitlement = null;

  if (source === 'album') {
    const sourceType = input?.albumServiceType === 'concept' ? 'concept' : 'yearbook';
    const ctx = await getAlbumPrintContext(sourceType, String(input?.sourceOrderId || ''), actor);
    if (!ctx.eligible) throw new WorkflowProblem(409, ctx.blockReason);
    const allowedMap = new Map(ctx.photos.map((p) => [p.id, p]));
    const normalizedItems: QuoteItemInput[] = rawItems.map((row: any) => {
      const candidate = allowedMap.get(String(row?.sourcePhotoId || ''));
      if (!candidate) {
        throw new WorkflowProblem(400, 'Chỉ được chọn ảnh final hợp lệ trong album.');
      }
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
    entitlement = ctx.entitlement;
    return calculatePrintQuote({
      source: 'album',
      items: normalizedItems,
      deliveryMethod,
      catalog,
      entitlement,
      confirmExtra,
    });
  }

  const normalizedItems: QuoteItemInput[] = rawItems.map((row: any) => ({
    sourceKind: 'upload' as const,
    uploadFileId: String(row?.uploadFileId || ''),
    fileName: text(row?.fileName || 'anh-in.jpg', 255),
    materialId: String(row?.materialId || ''),
    sizeId: String(row?.sizeId || ''),
    frameId: String(row?.frameId || ''),
    glassId: String(row?.glassId || ''),
    quantity: Number(row?.quantity || 0),
    note: typeof row?.note === 'string' ? row.note.trim().slice(0, 500) : '',
  }));
  return calculatePrintQuote({
    source: 'standalone',
    items: normalizedItems,
    deliveryMethod,
    catalog,
    confirmExtra: true,
  });
}

async function resolveAlbumPhotoBuffer(
  sourceType: 'yearbook' | 'concept',
  sourceKind: 'album_local' | 'album_drive',
  photoId: string,
) {
  if (sourceKind === 'album_local') {
    const filePath = deliveryFile(photoId, false);
    return readFile(filePath);
  }
  const photo =
    sourceType === 'yearbook'
      ? await BookingAlbumPhoto.findById(photoId).lean()
      : await ConceptPhoto.findById(photoId).lean();
  if (!photo || !(photo as any).drive) {
    throw new WorkflowProblem(404, 'Không đọc được tệp ảnh gốc từ album.');
  }
  const result = await readDriveImage((photo as any).drive as DriveImage, false);
  return result.bytes;
}

export async function createPrintOrder(input: any, actor: any, rawKey: string) {
  await expirePrintOrders();
  const key = text(rawKey, 128);
  const source = input?.source === 'album' ? 'album' : 'standalone';
  const deliveryMethod = input?.deliveryMethod === 'pickup' ? 'pickup' : 'delivery';
  const recipientName = text(input?.shipping?.recipientName, 120);
  const phone = phoneText(input?.shipping?.phone);
  const address =
    deliveryMethod === 'pickup'
      ? text(input?.shipping?.address || 'Nhận trực tiếp tại Studio', 500)
      : text(input?.shipping?.address, 500);
  const shippingNote = text(input?.shipping?.note, 1000, false);
  const customerNote = text(input?.customerNote, 1000, false);
  const confirmExtra = input?.confirmExtra === true;
  const rawItems = Array.isArray(input?.items) ? input.items : [];
  if (!rawItems.length) throw new WorkflowProblem(400, 'Vui lòng chọn ít nhất 1 ảnh để đặt in.');

  let targetClientId = actor._id;
  if (isStaffViewer(actor) && input?.clientId && isValidObjectId(input.clientId)) {
    const targetUser = await User.findOne({ _id: input.clientId, roles: 6, isActive: true }).lean();
    if (!targetUser) throw new WorkflowProblem(400, 'Không tìm thấy tài khoản khách hàng hợp lệ.');
    targetClientId = targetUser._id;
  }

  const fingerprint = digest({
    source,
    deliveryMethod,
    albumServiceType: input?.albumServiceType,
    sourceOrderId: input?.sourceOrderId,
    items: rawItems,
    shipping: { recipientName, phone, address, note: shippingNote },
    customerNote,
    clientId: String(targetClientId),
  });

  // For album orders, snapshot final Drive/local photos safely before the transaction so external I/O
  // stays outside DB locks.
  const albumPhotoSnapshots = new Map<string, Types.ObjectId>();
  let albumCtx: Awaited<ReturnType<typeof getAlbumPrintContext>> | null = null;
  if (source === 'album') {
    const sourceType = input?.albumServiceType === 'concept' ? 'concept' : 'yearbook';
    albumCtx = await getAlbumPrintContext(sourceType, String(input?.sourceOrderId || ''), actor);
    if (!albumCtx.eligible) throw new WorkflowProblem(409, albumCtx.blockReason);
    targetClientId = albumCtx.clientId;
    const allowedMap = new Map(albumCtx.photos.map((p) => [p.id, p]));
    for (const row of rawItems) {
      const photoId = String(row?.sourcePhotoId || '');
      const candidate = allowedMap.get(photoId);
      if (!candidate) {
        throw new WorkflowProblem(400, 'Ảnh được chọn không phải ảnh final hợp lệ trong album.');
      }
      if (!albumPhotoSnapshots.has(photoId)) {
        const buffer = await resolveAlbumPhotoBuffer(sourceType, candidate.sourceKind, photoId);
        const stored = await storePrintImageBuffer(buffer);
        const uploadDoc = await PrintUploadFile.create({
          owner: targetClientId,
          originalName: candidate.fileName,
          mimeType: stored.mimeType,
          width: stored.width,
          height: stored.height,
          size: stored.size,
          storageId: stored.storageId,
          thumbStorageId: stored.thumbStorageId,
        });
        albumPhotoSnapshots.set(photoId, uploadDoc._id as Types.ObjectId);
      }
    }
  }

  const catalog = await loadPrintCatalogLookup();

  return withResourceTransaction(async (session) => {
    const existing = await PrintOrder.findOne({ client: targetClientId, checkoutKey: key })
      .select('+fingerprint')
      .session(session);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new WorkflowProblem(409, 'Mã yêu cầu đặt in đã được sử dụng cho nội dung khác.');
      }
      return existing;
    }

    let quoteItems: QuoteItemInput[] = [];
    let freshEntitlement = null;

    if (source === 'album' && albumCtx) {
      const ctx = await getAlbumPrintContext(
        albumCtx.sourceType,
        albumCtx.sourceOrderId,
        actor,
        session,
      );
      if (!ctx.eligible) throw new WorkflowProblem(409, ctx.blockReason);
      freshEntitlement = ctx.entitlement;
      const allowedMap = new Map(ctx.photos.map((p) => [p.id, p]));
      quoteItems = rawItems.map((row: any) => {
        const photoId = String(row?.sourcePhotoId || '');
        const candidate = allowedMap.get(photoId);
        if (!candidate) throw new WorkflowProblem(400, 'Ảnh trong album không hợp lệ.');
        return {
          sourceKind: candidate.sourceKind,
          sourcePhotoId: candidate.id,
          uploadFileId: String(albumPhotoSnapshots.get(photoId)),
          fileName: candidate.fileName,
          materialId: String(row?.materialId || ''),
          sizeId: String(row?.sizeId || ''),
          frameId: String(row?.frameId || ''),
          glassId: String(row?.glassId || ''),
          quantity: Number(row?.quantity || 0),
          note: typeof row?.note === 'string' ? row.note.trim().slice(0, 500) : '',
        };
      });
    } else {
      const fileIds = rawItems.map((row: any) => String(row?.uploadFileId || ''));
      if (fileIds.some((id: string) => !isValidObjectId(id))) {
        throw new WorkflowProblem(400, 'Tệp ảnh tải lên không hợp lệ.');
      }
      const files = await PrintUploadFile.find({
        _id: { $in: fileIds },
        deletedAt: null,
        ...(!isStaffViewer(actor) ? { owner: targetClientId } : {}),
      })
        .session(session)
        .lean();
      const fileMap = new Map(files.map((f: any) => [String(f._id), f]));
      quoteItems = rawItems.map((row: any) => {
        const upload = fileMap.get(String(row?.uploadFileId || '')) as any;
        if (!upload) {
          throw new WorkflowProblem(404, 'Không tìm thấy ảnh đã tải lên hoặc bạn không có quyền.');
        }
        return {
          sourceKind: 'upload' as const,
          uploadFileId: String(upload._id),
          fileName: upload.originalName,
          materialId: String(row?.materialId || ''),
          sizeId: String(row?.sizeId || ''),
          frameId: String(row?.frameId || ''),
          glassId: String(row?.glassId || ''),
          quantity: Number(row?.quantity || 0),
          note: typeof row?.note === 'string' ? row.note.trim().slice(0, 500) : '',
        };
      });
    }

    const quote = calculatePrintQuote({
      source,
      items: quoteItems,
      deliveryMethod,
      catalog,
      entitlement: freshEntitlement,
      confirmExtra: source === 'standalone' ? true : confirmExtra,
    });

    if (freshEntitlement && quote.freeImagesUsed > 0) {
      const updatedEnt = await PrintGiftEntitlement.findOneAndUpdate(
        {
          _id: freshEntitlement._id,
          $expr: {
            $lte: [{ $add: ['$usedQuantity', quote.freeImagesUsed] }, '$totalQuantity'],
          },
        },
        { $inc: { usedQuantity: quote.freeImagesUsed } },
        { new: true, session },
      );
      if (!updatedEnt) {
        throw new WorkflowProblem(409, 'Lượt ảnh in tặng vừa thay đổi. Vui lòng tải lại trang.');
      }
    }

    const now = new Date();
    const isFreeOrder = quote.totalToPay === 0;
    const expiresAt = isFreeOrder ? null : new Date(+now + PRINT_PAYMENT_HOLD_MS);

    const order = new PrintOrder({
      orderCode: createOrderCode(),
      client: targetClientId,
      createdBy: actor._id,
      source,
      ...(source === 'album' && albumCtx
        ? {
            albumServiceType: albumCtx.sourceType,
            sourceOrderId: albumCtx.sourceOrderId,
            albumId: albumCtx.albumId,
            packageId: albumCtx.packageId,
            packageName: albumCtx.packageName,
            entitlementId: freshEntitlement?._id ?? null,
          }
        : {}),
      status: isFreeOrder ? 'received' : 'awaiting_payment',
      paymentStatus: isFreeOrder ? 'free' : 'pending',
      pricing: {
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
      },
      customerNote,
      lockedAt: now,
      confirmedAt: isFreeOrder ? now : null,
      expiresAt,
      checkoutKey: key,
      fingerprint,
    });

    if (!isFreeOrder) {
      const payment = createPrintPaymentRecord(order._id, targetClientId, quote.totalToPay, expiresAt!);
      order.paymentReference = payment.reference;
      await payment.save({ session });
    }

    await order.save({ session });

    await PrintOrderItem.insertMany(
      quote.items.map((item) => ({
        printOrder: order._id,
        sourceKind: item.sourceKind,
        uploadFile: item.uploadFileId ? new Types.ObjectId(item.uploadFileId) : null,
        sourcePhotoId: item.sourcePhotoId,
        fileName: item.fileName,
        materialId: new Types.ObjectId(item.materialId),
        materialName: item.materialName,
        sizeId: new Types.ObjectId(item.sizeId),
        sizeName: item.sizeName,
        frameId: new Types.ObjectId(item.frameId),
        frameName: item.frameName,
        glassId: new Types.ObjectId(item.glassId),
        glassName: item.glassName,
        quantity: item.quantity,
        freeUnits: item.freeUnits,
        paidUnits: item.paidUnits,
        unitPrintPrice: item.unitPrintPrice,
        unitFramePrice: item.unitFramePrice,
        unitGlassPrice: item.unitGlassPrice,
        printSubtotal: item.printSubtotal,
        frameSubtotal: item.frameSubtotal,
        glassSubtotal: item.glassSubtotal,
        giftDiscount: item.giftDiscount,
        lineTotal: item.lineTotal,
        note: item.note || '',
      })),
      { session },
    );

    await ShippingInformation.create(
      [
        {
          printOrder: order._id,
          client: targetClientId,
          deliveryMethod,
          recipientName,
          phone,
          address,
          note: shippingNote,
        },
      ],
      { session },
    );

    await PrintOrderStatusHistory.create(
      [
        {
          printOrder: order._id,
          oldStatus: '',
          newStatus: order.status,
          updatedBy: actor._id,
          updatedByName: actor.name || actor.username || 'Khách hàng',
          note: isFreeOrder
            ? 'Đơn sử dụng 100% ảnh tặng từ gói chụp, tự động tiếp nhận.'
            : 'Khởi tạo đơn in ảnh, chờ xác nhận thanh toán SePay.',
          at: now,
        },
      ],
      { session },
    );

    return order;
  });
}

export async function getPrintOrderDetail(
  id: string,
  actor: any,
): Promise<Record<string, any>> {
  await expirePrintOrders();
  if (!isValidObjectId(id)) throw new WorkflowProblem(404, 'Không tìm thấy đơn in ảnh.');
  const order = await PrintOrder.findById(id)
    .populate('client', 'name username email')
    .populate('createdBy', 'name username')
    .populate('assignedTo', 'name username')
    .lean();
  if (!order) throw new WorkflowProblem(404, 'Không tìm thấy đơn in ảnh.');
  const ownerId = String((order.client as any)?._id || order.client);
  if (ownerId !== String(actor._id) && !isStaffViewer(actor)) {
    throw new WorkflowProblem(404, 'Không tìm thấy đơn in ảnh.');
  }

  const [items, history, shipping, payments] = await Promise.all([
    PrintOrderItem.find({ printOrder: order._id }).lean(),
    PrintOrderStatusHistory.find({ printOrder: order._id }).sort({ at: 1 }).lean(),
    ShippingInformation.findOne({ printOrder: order._id }).lean(),
    PrintPayment.find({ printOrder: order._id }).sort({ createdAt: 1 }).lean(),
  ]);

  const activePayment = payments.find((p: any) => p.kind === 'payment' && p.status === 'pending');

  return {
    ...order,
    statusLabel: PRINT_STATUS_LABELS[order.status as PrintOrderStatus] || order.status,
    allowedTransitions: isAdmin(actor)
      ? PRINT_STATUS_TRANSITIONS[order.status as PrintOrderStatus] || []
      : [],
    canManage: isAdmin(actor),
    canSupport: isStaffViewer(actor),
    canCancel:
      (ownerId === String(actor._id) &&
        ['awaiting_payment', 'paid', 'received'].includes(order.status)) ||
      (isAdmin(actor) &&
        ['awaiting_payment', 'paid', 'received', 'checking_file', 'issue'].includes(order.status)),
    items: items.map((item: any) => ({
      ...item,
      thumbnailUrl: item.uploadFile ? `/api/print-orders/${order._id}/items/${item._id}/image?size=thumb` : '',
      originalUrl: item.uploadFile ? `/api/print-orders/${order._id}/items/${item._id}/image` : '',
    })),
    statusHistory: history.map((h: any) => ({
      ...h,
      oldStatusLabel: h.oldStatus ? PRINT_STATUS_LABELS[h.oldStatus as PrintOrderStatus] || h.oldStatus : '',
      newStatusLabel: PRINT_STATUS_LABELS[h.newStatus as PrintOrderStatus] || h.newStatus,
    })),
    shipping,
    payments: payments.map((p: any) => printPaymentDto(p)),
    activePayment: activePayment ? printPaymentDto(activePayment) : null,
  };
}

export async function listPrintOrders(query: any, actor: any) {
  await expirePrintOrders();
  const page = Math.max(1, Number(query?.page || 1));
  const limit = Math.min(100, Math.max(1, Number(query?.limit || 20)));
  const filter: Record<string, any> = {};
  if (!isStaffViewer(actor)) {
    filter.client = actor._id;
  } else {
    if (query?.clientId && isValidObjectId(query.clientId)) filter.client = query.clientId;
    if (query?.assignedTo && isValidObjectId(query.assignedTo)) filter.assignedTo = query.assignedTo;
  }
  if (query?.status && PRINT_ORDER_STATUSES.includes(query.status)) filter.status = query.status;
  if (query?.source && ['standalone', 'album'].includes(query.source)) filter.source = query.source;
  if (query?.paymentStatus && ['unpaid', 'pending', 'paid', 'free', 'refunded', 'partial_refund'].includes(query.paymentStatus)) {
    filter.paymentStatus = query.paymentStatus;
  }
  if (query?.from || query?.to) {
    filter.createdAt = {};
    if (query.from) filter.createdAt.$gte = new Date(String(query.from));
    if (query.to) {
      const end = new Date(String(query.to));
      end.setHours(23, 59, 59, 999);
      filter.createdAt.$lte = end;
    }
  }
  if (query?.search && typeof query.search === 'string' && query.search.trim()) {
    const keyword = query.search.trim();
    const matchingUsers = await User.find({
      $or: [
        { name: { $regex: keyword, $options: 'i' } },
        { username: { $regex: keyword, $options: 'i' } },
      ],
    })
      .select('_id')
      .lean();
    filter.$or = [
      { orderCode: { $regex: keyword, $options: 'i' } },
      { paymentReference: { $regex: keyword, $options: 'i' } },
      { client: { $in: matchingUsers.map((u) => u._id) } },
    ];
  }

  const [rows, total] = await Promise.all([
    PrintOrder.find(filter)
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate('client', 'name username email')
      .populate('assignedTo', 'name username')
      .lean(),
    PrintOrder.countDocuments(filter),
  ]);

  const orderIds = rows.map((r: any) => r._id);
  const [shippings, payments] = await Promise.all([
    ShippingInformation.find({ printOrder: { $in: orderIds } }).lean(),
    PrintPayment.find({ printOrder: { $in: orderIds }, kind: 'payment' }).lean(),
  ]);
  const shipMap = new Map(shippings.map((s: any) => [String(s.printOrder), s]));
  const payMap = new Map(payments.map((p: any) => [String(p.printOrder), p]));

  const items = rows
    .filter((r: any) => {
      if (!query?.paymentMethod) return true;
      const p = payMap.get(String(r._id)) as any;
      return (p?.method || (r.paymentStatus === 'free' ? 'free' : '')) === query.paymentMethod;
    })
    .map((r: any) => ({
      ...r,
      statusLabel: PRINT_STATUS_LABELS[r.status as PrintOrderStatus] || r.status,
      shipping: shipMap.get(String(r._id)) || null,
      paymentMethod: (payMap.get(String(r._id)) as any)?.method || (r.paymentStatus === 'free' ? 'free' : null),
    }));

  return {
    items,
    total,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(total / limit)),
  };
}

export async function updatePrintOrderStatus(id: string, actor: any, body: any) {
  if (!isAdmin(actor)) {
    throw new WorkflowProblem(403, 'Chỉ admin được phép cập nhật trạng thái đơn in.');
  }
  if (!isValidObjectId(id)) throw new WorkflowProblem(404, 'Không tìm thấy đơn in.');
  const nextStatus = body?.status as PrintOrderStatus;
  if (!PRINT_ORDER_STATUSES.includes(nextStatus)) {
    throw new WorkflowProblem(400, 'Trạng thái đơn in không hợp lệ.');
  }
  const note = text(body?.note, 1000, false);
  const trackingCode = text(body?.trackingCode, 120, false);
  const carrier = text(body?.carrier, 120, false);
  const studioNote = body?.studioNote !== undefined ? text(body.studioNote, 2000, false) : undefined;
  const assignedTo =
    body?.assignedTo !== undefined
      ? body.assignedTo === null || body.assignedTo === ''
        ? null
        : isValidObjectId(body.assignedTo)
          ? body.assignedTo
          : (() => {
              throw new WorkflowProblem(400, 'Người phụ trách không hợp lệ.');
            })()
      : undefined;
  const estimatedDeliveryAt =
    body?.estimatedDeliveryAt !== undefined
      ? body.estimatedDeliveryAt
        ? new Date(body.estimatedDeliveryAt)
        : null
      : undefined;
  if (estimatedDeliveryAt && !Number.isFinite(+estimatedDeliveryAt)) {
    throw new WorkflowProblem(400, 'Ngày giao dự kiến không hợp lệ.');
  }

  return withResourceTransaction(async (session) => {
    const order = await PrintOrder.findById(id).session(session);
    if (!order) throw new WorkflowProblem(404, 'Không tìm thấy đơn in.');
    if (
      body?.expectedVersion !== undefined &&
      Number(body.expectedVersion) !== order.version
    ) {
      throw new WorkflowProblem(409, 'Đơn in vừa thay đổi. Vui lòng tải lại.');
    }

    const oldStatus = order.status as PrintOrderStatus;
    if (oldStatus !== nextStatus) {
      const allowed = PRINT_STATUS_TRANSITIONS[oldStatus] || [];
      if (!allowed.includes(nextStatus)) {
        throw new WorkflowProblem(
          400,
          `Không thể chuyển trạng thái từ "${PRINT_STATUS_LABELS[oldStatus]}" sang "${PRINT_STATUS_LABELS[nextStatus]}".`,
        );
      }
      order.status = nextStatus;
    }

    const shipping = await ShippingInformation.findOne({ printOrder: order._id }).session(session);
    if (shipping) {
      if (trackingCode) shipping.trackingCode = trackingCode;
      if (carrier) shipping.carrier = carrier;
      if (estimatedDeliveryAt !== undefined) shipping.estimatedDeliveryAt = estimatedDeliveryAt;
      if (
        nextStatus === 'shipping' &&
        shipping.deliveryMethod === 'delivery' &&
        !shipping.trackingCode
      ) {
        throw new WorkflowProblem(400, 'Vui lòng nhập mã vận đơn khi chuyển sang Đang vận chuyển.');
      }
      await shipping.save({ session });
    }

    if (studioNote !== undefined) order.studioNote = studioNote;
    if (assignedTo !== undefined) order.assignedTo = assignedTo;

    if (nextStatus === 'cancelled' && oldStatus !== 'cancelled') {
      await PrintPayment.updateMany(
        { printOrder: order._id, status: 'pending' },
        { $set: { status: 'void' } },
        { session },
      );
      if (
        order.entitlementId &&
        order.pricing.freeImagesUsed > 0 &&
        ['awaiting_payment', 'paid', 'received', 'checking_file', 'issue'].includes(oldStatus)
      ) {
        await PrintGiftEntitlement.updateOne(
          { _id: order.entitlementId, usedQuantity: { $gte: order.pricing.freeImagesUsed } },
          { $inc: { usedQuantity: -order.pricing.freeImagesUsed } },
          { session },
        );
      }
    }

    order.version += 1;
    await order.save({ session });

    await PrintOrderStatusHistory.create(
      [
        {
          printOrder: order._id,
          oldStatus,
          newStatus: order.status,
          updatedBy: actor._id,
          updatedByName: actor.name || actor.username || 'Admin',
          note: note || (oldStatus === order.status ? 'Cập nhật thông tin xử lý đơn.' : ''),
          trackingCode: shipping?.trackingCode || trackingCode || '',
          at: new Date(),
        },
      ],
      { session },
    );

    return order;
  });
}

export async function cancelPrintOrderByActor(id: string, actor: any, reason: unknown) {
  if (!isValidObjectId(id)) throw new WorkflowProblem(404, 'Không tìm thấy đơn in.');
  const note = text(reason || 'Khách hàng hủy đơn in.', 1000, false) || 'Hủy đơn in.';
  return withResourceTransaction(async (session) => {
    const order = await PrintOrder.findById(id).session(session);
    if (!order) throw new WorkflowProblem(404, 'Không tìm thấy đơn in.');
    const isOwner = String(order.client) === String(actor._id);
    if (!isOwner && !isAdmin(actor)) {
      throw new WorkflowProblem(403, 'Không có quyền hủy đơn in này.');
    }
    const allowedOwner = ['awaiting_payment', 'paid', 'received'].includes(order.status);
    const allowedAdmin = ['awaiting_payment', 'paid', 'received', 'checking_file', 'issue'].includes(
      order.status,
    );
    if ((isOwner && !isAdmin(actor) && !allowedOwner) || (isAdmin(actor) && !allowedAdmin)) {
      throw new WorkflowProblem(409, 'Đơn đang trong quá trình in/gia công, không thể hủy.');
    }
    const oldStatus = order.status;
    order.status = 'cancelled';
    order.version += 1;
    await PrintPayment.updateMany(
      { printOrder: order._id, status: 'pending' },
      { $set: { status: 'void' } },
      { session },
    );
    if (order.entitlementId && order.pricing.freeImagesUsed > 0) {
      await PrintGiftEntitlement.updateOne(
        { _id: order.entitlementId, usedQuantity: { $gte: order.pricing.freeImagesUsed } },
        { $inc: { usedQuantity: -order.pricing.freeImagesUsed } },
        { session },
      );
    }
    await order.save({ session });
    await PrintOrderStatusHistory.create(
      [
        {
          printOrder: order._id,
          oldStatus,
          newStatus: 'cancelled',
          updatedBy: actor._id,
          updatedByName: actor.name || actor.username,
          note,
          at: new Date(),
        },
      ],
      { session },
    );
    return order;
  });
}

export async function reconcileOrRefundPrintOrder(
  id: string,
  actor: any,
  action: 'manual_payment' | 'refund',
  body: any,
) {
  if (!isAdmin(actor)) {
    throw new WorkflowProblem(403, 'Chỉ admin được phép đối soát hoặc hoàn tiền.');
  }
  if (!isValidObjectId(id)) throw new WorkflowProblem(404, 'Không tìm thấy đơn in.');
  const note = text(body?.note, 1000);

  return withResourceTransaction(async (session) => {
    const order = await PrintOrder.findById(id).session(session);
    if (!order) throw new WorkflowProblem(404, 'Không tìm thấy đơn in.');

    if (action === 'manual_payment') {
      if (order.status !== 'awaiting_payment' || order.paymentStatus === 'paid') {
        throw new WorkflowProblem(409, 'Đơn không ở trạng thái chờ thanh toán.');
      }
      const pendingPayment = await PrintPayment.findOne({
        printOrder: order._id,
        kind: 'payment',
        status: 'pending',
      }).session(session);
      if (!pendingPayment) throw new WorkflowProblem(404, 'Không tìm thấy yêu cầu thanh toán.');
      const method = ['bank_transfer', 'cash', 'manual', 'other'].includes(body?.method)
        ? body.method
        : 'manual';
      pendingPayment.method = method;
      pendingPayment.received = pendingPayment.amount;
      pendingPayment.status = 'paid';
      pendingPayment.paidAt = new Date();
      pendingPayment.actor = actor._id;
      pendingPayment.note = note;
      await recordPrintIncomeTransaction(order, pendingPayment, session, 'manual', undefined, actor._id);
      await pendingPayment.save({ session });

      const oldStatus = order.status;
      order.status = 'paid';
      order.paymentStatus = 'paid';
      order.confirmedAt = new Date();
      order.lockedAt = order.lockedAt || new Date();
      order.version += 1;
      await order.save({ session });

      await PrintOrderStatusHistory.create(
        [
          {
            printOrder: order._id,
            oldStatus,
            newStatus: 'paid',
            updatedBy: actor._id,
            updatedByName: actor.name || actor.username || 'Admin',
            note: `Xác nhận thanh toán thủ công: ${note}`,
            at: new Date(),
          },
        ],
        { session },
      );
      return order;
    }

    const paidTotal = (
      await PrintPayment.find({ printOrder: order._id, kind: 'payment', status: 'paid' }).session(
        session,
      )
    ).reduce((sum: number, p: any) => sum + p.amount, 0);
    const refundedTotal = (
      await PrintPayment.find({ printOrder: order._id, kind: 'refund' }).session(session)
    ).reduce((sum: number, p: any) => sum + p.amount, 0);
    const refundable = Math.max(0, paidTotal - refundedTotal);
    const amount = Number(body?.amount ?? refundable);
    if (!Number.isSafeInteger(amount) || amount < 1 || amount > refundable) {
      throw new WorkflowProblem(400, `Số tiền hoàn phải từ 1 đến ${refundable.toLocaleString('vi-VN')} đ.`);
    }

    await createPrintRefundTransaction(order, amount, note, actor._id, session);
    order.paymentStatus = amount === refundable ? 'refunded' : 'partial_refund';
    order.version += 1;
    await order.save({ session });

    await PrintOrderStatusHistory.create(
      [
        {
          printOrder: order._id,
          oldStatus: order.status,
          newStatus: order.status,
          updatedBy: actor._id,
          updatedByName: actor.name || actor.username || 'Admin',
          note: `Hoàn tiền ${amount.toLocaleString('vi-VN')} đ: ${note}`,
          at: new Date(),
        },
      ],
      { session },
    );
    return order;
  });
}

export async function addSupportNotePrintOrder(id: string, actor: any, noteText: unknown) {
  if (!isStaffViewer(actor)) {
    throw new WorkflowProblem(403, 'Không có quyền ghi chú đơn in.');
  }
  if (!isValidObjectId(id)) throw new WorkflowProblem(404, 'Không tìm thấy đơn in.');
  const note = text(noteText, 1000);
  return withResourceTransaction(async (session) => {
    const order = await PrintOrder.findById(id).session(session);
    if (!order) throw new WorkflowProblem(404, 'Không tìm thấy đơn in.');
    order.studioNote = note;
    order.version += 1;
    await order.save({ session });
    await PrintOrderStatusHistory.create(
      [
        {
          printOrder: order._id,
          oldStatus: order.status,
          newStatus: order.status,
          updatedBy: actor._id,
          updatedByName: actor.name || actor.username,
          note: `Ghi chú hỗ trợ: ${note}`,
          at: new Date(),
        },
      ],
      { session },
    );
    return order;
  });
}
