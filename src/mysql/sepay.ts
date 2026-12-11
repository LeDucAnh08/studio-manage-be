import { Router, raw, json as jsonBody } from 'express';
import { createHash, createHmac, timingSafeEqual, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  transaction,
  readSql,
  readJson,
  json,
  SqlProblem,
  integer,
  sqlIdentity,
  type SqlUnit,
} from './database';
import {
  paymentDto,
  paymentProviderConfig,
  paymentSimulationEnabled,
  postPayment,
} from './payments';
import {
  loadConceptOrder,
  confirmConceptOrder,
  saveConceptOrder,
  conceptEvent,
} from './conceptOrderStore';
import {
  loadRental,
  confirmRentalOrder,
  saveRental,
  netRental,
  rentalCharge,
  rentalEvent,
  rentalDto,
  calendarDay,
  DAY,
} from './rentalStore';
import { confirmYearbookOrder } from './yearbookResources';
import { applySqlPrintReceipt, sqlPrintPaymentDto } from './printOrders';
import { sqlProtect, lockActor } from './accounts';
import { actor, handle, roles, type SqlActor } from './http';
import { text } from './catalog';
import { sendResponse } from '../utils/response';

export function authenticateSePay(
  body: Buffer,
  signature: unknown,
  timestamp: unknown,
  now = Date.now(),
) {
  const config = paymentProviderConfig();
  if (
    typeof signature !== 'string' ||
    !/^sha256=[a-f0-9]{64}$/.test(signature) ||
    typeof timestamp !== 'string' ||
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(now / 1000 - Number(timestamp)) > 300
  )
    throw new SqlProblem(401, 'Invalid SePay signature or timestamp');
  const expected = createHmac('sha256', config.secret)
    .update(timestamp)
    .update('.')
    .update(body)
    .digest();
  if (!timingSafeEqual(expected, Buffer.from(signature.slice(7), 'hex')))
    throw new SqlProblem(401, 'Invalid SePay signature');
}
export function parseSePayPayload(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new SqlProblem(400, 'Invalid SePay payload');
  const item = input as Record<string, unknown>,
    read = (key: string, max: number, required = true) => {
      const value = item[key];
      if (!required && (value === undefined || value === null || value === '')) return '';
      if (typeof value !== 'string' || value.length > max || (required && !value.trim()))
        throw new SqlProblem(400, `Invalid SePay ${key}`);
      return value.trim();
    };
  if (
    !Number.isSafeInteger(item.id) ||
    Number(item.id) < 1 ||
    !Number.isSafeInteger(item.transferAmount) ||
    Number(item.transferAmount) < 1 ||
    Number(item.transferAmount) > 100_000_000_000 ||
    !['in', 'out'].includes(String(item.transferType))
  )
    throw new SqlProblem(400, 'Invalid SePay transaction or amount');
  const dateText = read('transactionDate', 19);
  if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(dateText))
    throw new SqlProblem(400, 'Invalid bank timestamp');
  const transactionDate = new Date(dateText.replace(' ', 'T') + '+07:00');
  if (
    !Number.isFinite(+transactionDate) ||
    new Date(+transactionDate + 7 * 3600000).toISOString().slice(0, 19).replace('T', ' ') !==
      dateText
  )
    throw new SqlProblem(400, 'Invalid bank calendar date');
  const gateway = read('gateway', 80)
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  if (!gateway) throw new SqlProblem(400, 'Invalid SePay gateway');
  return {
    providerTransactionId: String(item.id),
    gateway,
    accountNumber: read('accountNumber', 80),
    content: read('content', 2000),
    code: read('code', 80, false),
    amount: Number(item.transferAmount),
    direction: item.transferType as 'in' | 'out',
    transactionDate,
    bankReference: read('referenceCode', 120, false) || undefined,
  };
}
type BankData = ReturnType<typeof parseSePayPayload>;
const referenceFrom = (content: string, code?: string) => {
  const matches = [
    ...new Set(content.toUpperCase().match(/\b(?:YUME|RENT|RENB|CONC|PRIN)[A-F0-9]{16}\b/g) || []),
  ];
  return matches.length === 1 && (!code || code.toUpperCase() === matches[0]) ? matches[0] : null;
};
const payloadHash = (data: BankData) =>
  createHash('sha256').update(JSON.stringify(data)).digest('hex');
function sameReceipt(row: Record<string, any>, data: BankData) {
  return (
    integer(row.amount) === data.amount &&
    row.content === data.content &&
    row.account_number === data.accountNumber &&
    row.gateway === data.gateway &&
    (row.code || '') === data.code &&
    (row.bank_reference || '') === (data.bankReference || '') &&
    +new Date(row.transaction_at) === +data.transactionDate &&
    row.direction === data.direction
  );
}
async function receiptOrder(unit: SqlUnit, reference: string) {
  const canonical = reference.replace(/^RENB/, 'RENT');
  return unit.one(
    'SELECT r.*,o.service_type FROM payment_requests r JOIN orders o ON o.id=r.order_id WHERE r.reference=? LIMIT 1',
    [canonical],
  );
}
async function markReview(unit: SqlUnit, receipt: any, reason: string, orderId?: string) {
  await unit.update('sepay_receipts', 'id', String(receipt.id), {
    status: receipt.direction === 'out' ? 'ignored' : 'review',
    reason,
    order_id: orderId || receipt.order_id || null,
    updated_at: new Date(),
  });
}
async function applyRental(
  unit: SqlUnit,
  receipt: any,
  request: any,
  reference: string,
  override = false,
) {
  const order = await loadRental(unit, String(request.order_id), undefined, true),
    config = paymentProviderConfig(),
    balance = reference.startsWith('RENB'),
    now = new Date(),
    amount = integer(receipt.amount),
    before = netRental(order);
  let reason = '';
  if (!order.autoCheckout) reason = 'Không tìm thấy đơn thuê tự động.';
  else if (
    receipt.mode !== request.mode ||
    receipt.account_number !== request.account_number ||
    receipt.gateway !== request.bank_gateway ||
    request.bank_code !== config.bankCode
  )
    reason = 'Không khớp cấu hình ngân hàng của đơn thuê.';
  else if (
    +new Date(receipt.transaction_at) < +new Date(request.created_at) - 1000 ||
    +new Date(receipt.transaction_at) > +now + 300000
  )
    reason = 'Thời điểm giao dịch không khớp đơn thuê.';
  else if (
    balance &&
    !override &&
    (order.quote?.depositKind !== 'advance' ||
      order.status !== 'confirmed' ||
      order.checkedOutAt ||
      ['requested', 'proposed'].includes(order.change?.status) ||
      order.reservationIssue?.startsWith('Cần xử lý giao hàng: ') ||
      order.reservationIssue?.startsWith('Thanh toán phần còn lại cần đối soát: ') ||
      before < order.quote.deposit)
  )
    reason = 'Đơn chưa đủ điều kiện thu phần tiền thuê còn lại. Studio cần đối soát.';
  else if (
    balance &&
    !override &&
    +new Date(receipt.transaction_at) >= +calendarDay(order.quote.returnDate) + DAY
  )
    reason = 'Tiền thuê về sau hạn thanh toán. Studio cần đối soát.';
  else if (balance && !override && amount > rentalCharge(order.quote) - before)
    reason = 'Số tiền vượt phần tiền thuê còn thiếu. Studio cần đối soát.';
  else if (
    (!balance || override) &&
    ![
      'awaiting_deposit',
      'expired',
      'payment_review',
      ...(override ? ['confirmed', 'cancelled'] : []),
    ].includes(order.status)
  )
    reason = 'Đơn không còn chờ cọc. Studio cần đối soát khoản tiền thêm.';
  else if (!balance && !override && amount > order.quote.deposit - before)
    reason = 'Số tiền vượt cọc còn thiếu. Studio cần đối soát khoản tiền thêm.';
  if (reason) {
    order.reservationIssue = order.reservationIssue?.startsWith('Cần xử lý giao hàng: ')
      ? order.reservationIssue
      : order.status === 'confirmed' && order.quote.depositKind === 'advance'
        ? 'Thanh toán phần còn lại cần đối soát: ' + reason
        : reason;
    order.version++;
    await saveRental(unit, order);
    await markReview(unit, receipt, reason, order._sqlId);
    return false;
  }
  if (order.status === 'awaiting_deposit' && +new Date(order.reservation?.expiresAt) <= +now) {
    order.status = 'expired';
    order.reservation.status = 'expired';
  }
  const wasExpired = ['expired', 'payment_review'].includes(order.status),
    kind = balance || before >= order.quote.deposit ? 'balance' : 'deposit';
  await unit.update('sepay_receipts', 'id', String(receipt.id), { order_id: order._sqlId });
  // Legacy rental balance is virtual (RENT -> RENB), while expired deposits may
  // still be credited for staff review. Do not fabricate a fresh QR/deadline.
  const requestId =
    kind === 'deposit' && request.status === 'pending' && amount <= integer(request.amount) - before
      ? String(request.id)
      : undefined;
  const posted = await postPayment(unit, {
    orderId: order._sqlId,
    kind,
    amount,
    method: 'bank_transfer',
    reference: receipt.bank_reference || receipt.provider_transaction_id,
    source: 'sepay',
    requestId,
    receiptId: String(receipt.id),
    receivedAt: receipt.transaction_at,
  });
  order.payments.push({
    _id: posted.id,
    kind,
    amount,
    method: 'bank_transfer',
    reference: receipt.bank_reference || receipt.provider_transaction_id,
    at: receipt.transaction_at,
  });
  order.paymentLockedAt = order.paymentLockedAt || now;
  await confirmRentalOrder(unit, order);
  if (order.status === 'confirmed' && !order.reservationIssue?.startsWith('Cần xử lý giao hàng: '))
    order.reservationIssue = undefined;
  if (wasExpired && order.status !== 'confirmed') {
    order.status = 'payment_review';
    order.reservationIssue =
      order.reservationIssue ||
      'Tiền về sau hạn, chưa đủ cọc để kiểm tra giữ lại hàng. Studio cần đối soát hoàn tiền.';
  }
  order.version++;
  rentalEvent(order, 'payment.sepay', `Đã ghi nhận ${amount.toLocaleString('vi-VN')} đ qua SePay.`);
  await saveRental(unit, order);
  return true;
}
async function applyReceipt(unit: SqlUnit, receipt: any) {
  const config = paymentProviderConfig(),
    reference = referenceFrom(receipt.content, receipt.code),
    now = new Date();
  if (receipt.direction === 'out') {
    await markReview(unit, receipt, 'Giao dịch tiền ra');
    return;
  }
  if (receipt.has_conflict || !reference) {
    await markReview(unit, receipt, 'Mã thanh toán không khớp hoặc dữ liệu đang có xung đột.');
    return;
  }
  if (reference.startsWith('PRIN')) {
    await applySqlPrintReceipt(unit, receipt, reference);
    return;
  }
  const request = await receiptOrder(unit, reference);
  if (!request) {
    await markReview(unit, receipt, 'Không tìm thấy yêu cầu thu.');
    return;
  }
  const orderId = String(request.order_id);
  await unit.one('SELECT id FROM orders WHERE id=? FOR UPDATE', [orderId]);
  if (receipt.order_id && String(receipt.order_id) !== orderId) {
    await markReview(unit, receipt, 'Giao dịch đã khớp một đơn khác.');
    return;
  }
  if (
    receipt.mode !== config.mode ||
    receipt.account_number !== config.accountNumber ||
    receipt.gateway !== config.bankGateway
  ) {
    await markReview(
      unit,
      receipt,
      'Giao dịch ngân hàng không khớp môi trường/tài khoản/ngân hàng.',
      orderId,
    );
    return;
  }
  if (request.service_type === 'rental') {
    await applyRental(unit, receipt, request, reference);
    return;
  }
  let reason = '';
  if (
    receipt.mode !== request.mode ||
    request.bank_code !== config.bankCode ||
    receipt.account_number !== request.account_number ||
    receipt.gateway !== request.bank_gateway
  )
    reason = 'Sai cấu hình tài khoản/ngân hàng.';
  else if (request.status !== 'pending') reason = 'Yêu cầu thu không còn hiệu lực.';
  else if (
    !request.expires_at ||
    +new Date(request.expires_at) <= +now ||
    +new Date(receipt.transaction_at) >= +new Date(request.expires_at) ||
    +new Date(receipt.transaction_at) < +new Date(request.created_at) - 1000 ||
    +new Date(receipt.transaction_at) > +now + 300000
  )
    reason = 'Tiền đến ngoài thời hạn thanh toán.';
  const received = await unit.one<{ amount: string }>(
    "SELECT COALESCE(SUM(amount),0) AS amount FROM payments WHERE request_id=? AND kind<>'refund'",
    [request.id],
  );
  if (!reason && integer(receipt.amount) > integer(request.amount) - integer(received!.amount))
    reason = 'Số tiền vượt khoản còn thiếu.';
  let concept: any, yearbook: any;
  if (request.service_type === 'concept') {
    concept = await loadConceptOrder(unit, orderId, undefined, true);
    if (['expired', 'cancelled', 'completed'].includes(concept.status))
      reason = reason || 'Đơn không còn hiệu lực.';
  } else {
    yearbook = await unit.one('SELECT * FROM yearbook_orders WHERE order_id=? FOR UPDATE', [
      orderId,
    ]);
    if (
      !yearbook ||
      yearbook.intake_status !== 'approved' ||
      !yearbook.agreement_snapshot ||
      yearbook.lifecycle !== 'awaiting_deposit' ||
      yearbook.package_reservation_status !== 'held' ||
      !yearbook.package_reservation_expires_at ||
      +new Date(yearbook.package_reservation_expires_at) <= +now ||
      +new Date(receipt.transaction_at) >= +new Date(yearbook.package_reservation_expires_at)
    )
      reason = reason || 'Đơn đã hủy, đã thanh toán hoặc không còn chờ cọc.';
  }
  if (reason) {
    await markReview(unit, receipt, reason, orderId);
    return;
  }
  await unit.update('sepay_receipts', 'id', String(receipt.id), { order_id: orderId });
  await postPayment(unit, {
    orderId,
    kind: request.kind,
    amount: integer(receipt.amount),
    source: 'sepay',
    requestId: String(request.id),
    receiptId: String(receipt.id),
    reference: receipt.bank_reference || receipt.provider_transaction_id,
    receivedAt: receipt.transaction_at,
  });
  const complete = integer(received!.amount) + integer(receipt.amount) === integer(request.amount);
  if (concept) {
    if (complete && request.kind === 'deposit') await confirmConceptOrder(unit, concept);
    if (complete && request.kind === 'extra')
      await unit.execute(
        "UPDATE albums SET status='queued',version=version+1 WHERE order_id=? AND status='awaiting_extra'",
        [orderId],
      );
    if (complete && request.kind === 'revision')
      await unit.execute(
        "UPDATE revision_requests SET status='paid' WHERE order_id=? AND payment_request_id=?",
        [orderId, request.id],
      );
    concept.version++;
    conceptEvent(
      concept,
      'payment',
      complete && request.kind === 'deposit'
        ? 'Đã nhận đủ cọc; lịch đã xác nhận.'
        : `Đã nhận ${receipt.amount} đ cho khoản thu.`,
    );
    await saveConceptOrder(unit, concept);
  } else {
    if (complete) await confirmYearbookOrder(unit, orderId);
    await unit.execute(
      'UPDATE orders SET version=version+1,updated_at=UTC_TIMESTAMP(3) WHERE id=?',
      [orderId],
    );
    await unit.insert('order_events', {
      order_id: orderId,
      source: 'workflow',
      action: 'payment.sepay',
      message: complete
        ? 'Đã nhận đủ tiền cọc — lịch đã được xác nhận.'
        : `Đã nhận ${receipt.amount} đ tiền cọc qua SePay.`,
      audience: 'client',
      occurred_at: now,
    });
  }
}
export async function processSePayReceipt(value: string) {
  try {
    await transaction(async (unit) => {
      const id = await unit.resolve('sepay_receipts', value, ['sepayreceipts']),
        receipt = await unit.one('SELECT * FROM sepay_receipts WHERE id=? FOR UPDATE', [id]);
      if (receipt?.status === 'pending') await applyReceipt(unit, receipt);
    }, true);
  } catch (error) {
    if (!(error instanceof SqlProblem) || error.status >= 500) throw error;
    await transaction(async (unit) => {
      const id = await unit.resolve('sepay_receipts', value, ['sepayreceipts']),
        receipt = await unit.one(
          "SELECT * FROM sepay_receipts WHERE id=? AND status='pending' FOR UPDATE",
          [id],
        );
      if (!receipt) return;
      const reference = referenceFrom(receipt.content, receipt.code),
        request = reference ? await receiptOrder(unit, reference) : null;
      await markReview(
        unit,
        receipt,
        error.message,
        request ? String(request.order_id) : undefined,
      );
    }, true);
  }
}
export async function ingestSePayPayload(input: unknown) {
  const data = parseSePayPayload(input),
    config = paymentProviderConfig(),
    hash = payloadHash(data);
  const id = await transaction(async (unit) => {
    const rows = await unit.rows(
      `SELECT * FROM sepay_receipts WHERE mode=? AND (provider_transaction_id=?${data.bankReference ? ' OR (gateway=? AND account_number=? AND bank_reference=?)' : ''}) ORDER BY id FOR UPDATE`,
      [
        config.mode,
        data.providerTransactionId,
        ...(data.bankReference ? [data.gateway, data.accountNumber, data.bankReference] : []),
      ],
    );
    if (rows.length) {
      for (const prior of rows)
        if (rows.length > 1 || !sameReceipt(prior, data)) {
          const conflicts = readJson<any[]>(prior.conflicts, []);
          if (!conflicts.some((c) => c.payloadHash === hash))
            conflicts.push({ ...data, payloadHash: hash });
          await unit.update('sepay_receipts', 'id', String(prior.id), {
            has_conflict: true,
            reason: 'Mã giao dịch ngân hàng trùng nhưng có dữ liệu khác; cần đối soát.',
            status: prior.status === 'pending' ? 'review' : prior.status,
            conflicts: json(conflicts),
            updated_at: new Date(),
          });
        }
      return String(
        rows.find((row) => row.provider_transaction_id === data.providerTransactionId)?.id ||
          rows[0].id,
      );
    }
    const reference = referenceFrom(data.content, data.code),
      now = new Date();
    return unit.insert('sepay_receipts', {
      mode: config.mode,
      provider_transaction_id: data.providerTransactionId,
      bank_reference: data.bankReference || null,
      gateway: data.gateway,
      account_number: data.accountNumber,
      content: data.content,
      code: data.code || null,
      amount: data.amount,
      direction: data.direction,
      transaction_at: data.transactionDate,
      status: reference || data.direction === 'out' ? 'pending' : 'review',
      reason: reference ? null : 'Mã trong nội dung và mã SePay không khớp hoặc không hợp lệ',
      has_conflict: false,
      payload_hash: hash,
      created_at: now,
      updated_at: now,
    });
  }, true);
  await processSePayReceipt(id);
  return id;
}
const journalDirectory = () => {
  const isolated =
    process.env.NODE_ENV === 'test' &&
    process.env.MYSQL_WEBHOOK_TEST_ISOLATION === 'true' &&
    ['127.0.0.1', 'localhost'].includes(process.env.MYSQL_HOST || '') &&
    /^studio_mysql_test_[a-f0-9]{16}$/.test(process.env.MYSQL_DATABASE || '');
  return path.resolve(
    __dirname,
    '../../../.workflow-tools',
    isolated ? 'mysql-test-journal/' + process.env.MYSQL_DATABASE : 'mysql-webhook-journal',
  );
};
let journalReady: Promise<void> | undefined;
async function prepareJournal() {
  if (!journalReady)
    journalReady = (async () => {
      const directory = journalDirectory();
      await fs.mkdir(directory, { recursive: true, mode: 0o700 });
      if (process.platform === 'win32') {
        const user = execFileSync('whoami.exe', [], { encoding: 'utf8', windowsHide: true }).trim();
        execFileSync('icacls.exe', [directory, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`], {
          windowsHide: true,
          stdio: 'ignore',
        });
      }
    })();
  return journalReady;
}
export async function journalWebhook(body: Buffer, signature: string, timestamp: string) {
  authenticateSePay(body, signature, timestamp);
  const payload = JSON.parse(body.toString('utf8'));
  parseSePayPayload(payload);
  await prepareJournal();
  const config = paymentProviderConfig(),
    record = {
      version: 1,
      body: body.toString('base64'),
      signature,
      timestamp,
      acceptedAt: new Date().toISOString(),
      mode: config.mode,
      target: sqlIdentity().fingerprint,
    },
    hash = createHash('sha256').update(body).digest('hex'),
    destination = path.join(journalDirectory(), hash + '.json');
  try {
    await fs.access(destination);
    return hash;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temporary = path.join(journalDirectory(), hash + '.' + randomUUID() + '.tmp'),
    integrity = createHmac('sha256', config.secret).update(JSON.stringify(record)).digest('hex'),
    file = await fs.open(temporary, 'wx', 0o600);
  try {
    await file.writeFile(JSON.stringify({ ...record, integrity }) + '\n', 'utf8');
    await file.sync();
  } finally {
    await file.close();
  }
  try {
    await fs.link(temporary, destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    await fs.unlink(temporary);
  }
  return hash;
}
export async function replayWebhookJournal() {
  await prepareJournal();
  const config = paymentProviderConfig();
  let count = 0;
  for (const name of await fs.readdir(journalDirectory())) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const filename = path.join(journalDirectory(), name);
    try {
      await fs.access(filename + '.done');
      continue;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const { integrity, ...record } = JSON.parse(await fs.readFile(filename, 'utf8')),
      expected = createHmac('sha256', config.secret).update(JSON.stringify(record)).digest('hex');
    if (
      typeof integrity !== 'string' ||
      !/^[a-f0-9]{64}$/.test(integrity) ||
      !timingSafeEqual(Buffer.from(integrity, 'hex'), Buffer.from(expected, 'hex')) ||
      record.version !== 1 ||
      record.mode !== config.mode ||
      record.target !== sqlIdentity().fingerprint
    )
      throw new SqlProblem(503, 'Nhật ký webhook không khớp chữ ký hoặc database đích.');
    const body = Buffer.from(record.body, 'base64');
    if (createHash('sha256').update(body).digest('hex') + '.json' !== name)
      throw new SqlProblem(503, 'Nhật ký webhook không khớp nội dung.');
    authenticateSePay(body, record.signature, record.timestamp, +new Date(record.acceptedAt));
    const id = await ingestSePayPayload(JSON.parse(body.toString('utf8'))),
      done = await fs.open(filename + '.done', 'wx', 0o600);
    try {
      await done.writeFile(
        JSON.stringify({ receiptId: id, processedAt: new Date().toISOString() }) + '\n',
      );
      await done.sync();
    } finally {
      await done.close();
    }
    count++;
  }
  return count;
}
async function receiptDto(unit: SqlUnit, row: any) {
  const order = row.order_id
      ? await unit.one('SELECT service_type FROM orders WHERE id=?', [row.order_id])
      : null,
    external = order
      ? await unit.external(
          'orders',
          row.order_id,
          order.service_type === 'yearbook'
            ? 'bookings'
            : order.service_type === 'concept'
              ? 'conceptorders'
              : 'rentalorders',
        )
      : undefined;
  return {
    _id: await unit.external('sepay_receipts', row.id, 'sepayreceipts'),
    mode: row.mode,
    providerTransactionId: row.provider_transaction_id,
    bankReference: row.bank_reference || undefined,
    gateway: row.gateway,
    accountNumber: row.account_number,
    content: row.content,
    code: row.code || undefined,
    amount: integer(row.amount),
    direction: row.direction,
    transactionDate: row.transaction_at,
    status: row.status,
    reason: row.reason || undefined,
    hasConflict: !!row.has_conflict,
    conflicts: readJson<any[]>(row.conflicts, []).map(
      ({ payloadHash: _hash, ...conflict }) => conflict,
    ),
    ...(external
      ? {
          [order!.service_type === 'yearbook'
            ? 'booking'
            : order!.service_type === 'concept'
              ? 'conceptOrder'
              : 'rentalOrder']: external,
        }
      : {}),
    resolvedBy: row.resolved_by
      ? await unit.external('users', row.resolved_by, 'users')
      : undefined,
    resolutionNote: row.resolution_note || undefined,
    resolvedAt: row.resolved_at || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
export function paymentRoutes() {
  const router = Router();
  router.post(
    '/sepay/sandbox/simulate',
    (_req, res, next) => {
      if (!paymentSimulationEnabled()) {
        sendResponse(res, 404, false, 'Không có chức năng này.');
        return;
      }
      next();
    },
    sqlProtect,
    roles(0, 1, 6),
    jsonBody({ limit: '2kb' }),
    handle(async (req, res) => {
      const reference = req.body?.reference,
        key = req.get('Idempotency-Key');
      if (
        typeof reference !== 'string' ||
        !/^(?:RENT|RENB|YUME|CONC|PRIN)[A-F0-9]{16}$/.test(reference) ||
        !key ||
        !/^[a-zA-Z0-9_-]{8,128}$/.test(key)
      )
        throw new SqlProblem(400, 'Mã thanh toán hoặc khóa gửi không hợp lệ.');
      const result = await transaction(async (unit) => {
        if (!paymentSimulationEnabled()) throw new SqlProblem(404, 'Không có chức năng này.');
        const by = await lockActor(unit, actor(req), [0, 1, 6]),
          print = reference.startsWith('PRIN'),
          request = print
            ? await unit.one(
                "SELECT p.*,o.client_id FROM print_payments p JOIN print_orders o ON o.id=p.print_order_id WHERE p.reference=? AND p.kind='payment' FOR UPDATE",
                [reference],
              )
            : await unit.one(
                'SELECT r.*,o.client_id,o.service_type FROM payment_requests r JOIN orders o ON o.id=r.order_id WHERE r.reference=? FOR UPDATE',
                [reference.replace(/^RENB/, 'RENT')],
              );
        if (!request || (by.roles.includes(6) && String(request.client_id) !== by.sqlId))
          throw new SqlProblem(404, 'Không tìm thấy thanh toán thử của bạn.');
        const hash = createHash('sha256')
            .update(`${sqlIdentity().fingerprint}:${by.sqlId}:${reference}:${key}`)
            .digest('hex'),
          bankReference = 'LOCAL-UI-' + hash.slice(0, 40),
          prior = await unit.one(
            "SELECT * FROM sepay_receipts WHERE mode='sandbox' AND bank_reference=? FOR UPDATE",
            [bankReference],
          );
        if (prior) return { status: prior.status };
        let payment;
        if (print) payment = await sqlPrintPaymentDto(unit, request);
        else if (request.service_type === 'rental') {
          const order = await loadRental(unit, String(request.order_id), by, true),
            dto = await rentalDto(unit, order, by);
          payment = reference.startsWith('RENB') ? dto.balancePayment : dto.depositPayment;
        } else {
          const received = await unit.one<{ amount: string }>(
            "SELECT COALESCE(SUM(amount),0) AS amount FROM payments WHERE request_id=? AND kind<>'refund'",
            [request.id],
          );
          payment = paymentDto(request, integer(received!.amount));
        }
        if (!payment || payment.status !== 'pending' || payment.amount <= 0)
          throw new SqlProblem(409, 'Phiên thanh toán không còn hiệu lực. Hãy tải lại hồ sơ.');
        const config = paymentProviderConfig(),
          now = new Date(),
          id = await unit.insert('sepay_receipts', {
            mode: 'sandbox',
            provider_transaction_id: bankReference,
            bank_reference: bankReference,
            gateway: config.bankGateway,
            account_number: config.accountNumber,
            content: reference,
            code: reference,
            amount: payment.amount,
            direction: 'in',
            transaction_at: now,
            status: 'pending',
            has_conflict: false,
            payload_hash: hash,
            created_at: now,
            updated_at: now,
          }),
          receipt = await unit.one('SELECT * FROM sepay_receipts WHERE id=?', [id]);
        // Use the same atomic money/resource gates as a provider receipt. A failed
        // confirmation rolls back the simulation so it cannot leave partial credit.
        await applyReceipt(unit, receipt);
        const saved = await unit.one('SELECT status,reason FROM sepay_receipts WHERE id=?', [id]);
        if (saved?.status !== 'applied')
          throw new SqlProblem(409, saved?.reason || 'Đơn chưa đủ điều kiện thanh toán.');
        if (print)
          await unit.insert('print_order_status_history', {
            print_order_id: request.print_order_id,
            old_status: 'paid',
            new_status: 'paid',
            updated_by: by.sqlId,
            updated_by_name: by.name || by.username,
            note: `Giả lập thanh toán development — không chuyển tiền thật (${bankReference}).`,
            tracking_code: '',
            at: now,
          });
        else
          await unit.insert('order_events', {
            order_id: request.order_id,
            actor_id: by.sqlId,
            source: 'workflow',
            action: 'payment.simulate',
            message: `Giả lập thanh toán development — không chuyển tiền thật (${bankReference}).`,
            audience: 'client',
            occurred_at: now,
          });
        return { status: saved.status };
      }, true);
      sendResponse(res, 200, true, 'Đã giả lập thanh toán; không chuyển tiền thật.', result);
    }),
  );
  router.post(
    '/sepay/webhook',
    raw({ type: 'application/json', limit: '32kb' }),
    async (req, res) => {
      try {
        if (!Buffer.isBuffer(req.body)) throw new SqlProblem(400, 'JSON raw body required');
        const signature = req.get('X-SePay-Signature'),
          timestamp = req.get('X-SePay-Timestamp');
        authenticateSePay(req.body, signature, timestamp);
        let payload: unknown;
        try {
          payload = JSON.parse(req.body.toString('utf8'));
        } catch {
          throw new SqlProblem(400, 'Invalid JSON');
        }
        if (process.env.MYSQL_MAINTENANCE_MODE === 'true')
          await journalWebhook(req.body, signature!, timestamp!);
        else await ingestSePayPayload(payload);
        res.status(200).json({ success: true });
      } catch (error) {
        const status = error instanceof SqlProblem ? error.status : 500;
        if (status >= 500)
          console.error(
            '[MySQL SePay]',
            error instanceof SqlProblem ? error.code || error.name : (error as Error).name,
          );
        res.status(status).json({
          success: false,
          message:
            status >= 500
              ? 'Payment processing unavailable; retry delivery'
              : (error as Error).message,
        });
      }
    },
  );
  router.get(
    '/sepay/receipts',
    sqlProtect,
    roles(0, 1),
    handle(async (req, res) => {
      const page = integer(req.query.page ?? 1, 'Trang', 1, 100000),
        limit = integer(req.query.limit ?? 20, 'Số dòng', 1, 50);
      await readSql(async (unit) => {
        const where = "status IN ('pending','review') OR has_conflict=1",
          rows = await unit.rows(
            `SELECT * FROM sepay_receipts WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
          ),
          total = await unit.one<{ count: string }>(
            `SELECT COUNT(*) AS count FROM sepay_receipts WHERE ${where}`,
          );
        sendResponse(
          res,
          200,
          true,
          'OK',
          await Promise.all(rows.map((row) => receiptDto(unit, row))),
          { page, limit, total: integer(total!.count) },
        );
      });
    }),
  );
  router.post(
    '/sepay/receipts/:id/resolve-rental',
    jsonBody({ limit: '4kb' }),
    sqlProtect,
    roles(0, 1),
    handle(async (req, res) => {
      const by = actor(req),
        note = text(req.body?.note, 1000);
      await transaction(async (unit) => {
        await lockActor(unit, by, [0, 1]);
        const id = await unit.resolve('sepay_receipts', req.params.id, ['sepayreceipts']),
          orderId = await unit.resolve('orders', req.body?.rentalId, ['rentalorders']),
          receipt = await unit.one('SELECT * FROM sepay_receipts WHERE id=? FOR UPDATE', [id]);
        if (
          !receipt ||
          receipt.direction !== 'in' ||
          receipt.has_conflict ||
          (receipt.order_id && String(receipt.order_id) !== orderId)
        )
          throw new SqlProblem(409, 'Giao dịch không đủ điều kiện đối soát đơn thuê.');
        if (receipt.status === 'applied') return;
        if (receipt.status !== 'review')
          throw new SqlProblem(409, 'Giao dịch chưa ở trạng thái cần đối soát.');
        const config = paymentProviderConfig();
        if (
          receipt.mode !== config.mode ||
          receipt.account_number !== config.accountNumber ||
          receipt.gateway !== config.bankGateway
        )
          throw new SqlProblem(409, 'Giao dịch không khớp cấu hình ngân hàng.');
        const request = await unit.one(
          "SELECT * FROM payment_requests WHERE order_id=? AND kind='deposit' ORDER BY id LIMIT 1",
          [orderId],
        );
        if (!request) throw new SqlProblem(409, 'Đơn thuê không có mã thanh toán.');
        const codes = [
          ...new Set<string>(
            (receipt.content || '')
              .toUpperCase()
              .match(/\b(?:YUME|CONC|RENT|RENB)[A-F0-9]{16}\b/g) || [],
          ),
        ];
        if (
          codes.length &&
          (codes.length !== 1 || codes[0].replace(/^RENB/, 'RENT') !== request.reference)
        )
          throw new SqlProblem(409, 'Không chuyển tiền đã khớp mã khác sang đơn này.');
        if (!(await applyRental(unit, receipt, request, codes[0] || request.reference, true)))
          throw new SqlProblem(409, 'Chưa thể đối soát giao dịch.');
        await unit.update('sepay_receipts', 'id', id, {
          resolved_by: by.sqlId,
          resolution_note: note,
          resolved_at: new Date(),
        });
      }, true);
      sendResponse(res, 200, true, 'Đã đối soát giao dịch vào đơn thuê.');
    }),
  );
  return router;
}
