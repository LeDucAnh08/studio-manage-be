import { randomBytes } from 'node:crypto';
import type { ClientSession } from 'mongoose';
import PrintOrder from '../models/PrintOrder';
import PrintPayment from '../models/PrintPayment';
import PrintOrderStatusHistory from '../models/PrintOrderStatusHistory';
import Category from '../models/Category';
import Transaction from '../models/Transaction';
import { normalizeBankGateway, sandboxUiEnabled, sepayConfig } from './depositPayment';
import { WorkflowProblem } from './workflowTransactions';

export const PRINT_PAYMENT_HOLD_MS = 30 * 60_000;

export function createPrintPaymentRecord(
  orderId: unknown,
  clientId: unknown,
  amount: number,
  expiresAt: Date,
) {
  const cfg = sepayConfig();
  return new PrintPayment({
    printOrder: orderId,
    client: clientId,
    kind: 'payment',
    amount,
    received: 0,
    method: 'sepay',
    reference: 'PRIN' + randomBytes(8).toString('hex').toUpperCase(),
    provider: 'sepay',
    mode: cfg.mode,
    bankCode: cfg.bankCode,
    bankGateway: normalizeBankGateway(cfg.bankGateway),
    bankName: cfg.bankName,
    accountNumber: cfg.accountNumber,
    accountName: cfg.accountName,
    status: 'pending',
    expiresAt,
  });
}

export function printPaymentDto(p: any) {
  if (!p) return null;
  let active = false;
  try {
    const cfg = sepayConfig();
    active =
      cfg.mode === p.mode &&
      cfg.bankCode === p.bankCode &&
      cfg.accountNumber === p.accountNumber &&
      normalizeBankGateway(cfg.bankGateway) === p.bankGateway;
  } catch {
    /* disabled or rotated */
  }
  const status =
    p.status !== 'pending'
      ? p.status
      : !active
        ? 'unavailable'
        : p.expiresAt && +new Date(p.expiresAt) <= Date.now()
          ? 'expired'
          : 'pending';
  const amount = Math.max(0, p.amount - (p.received || 0));
  return {
    id: String(p._id),
    kind: p.kind,
    method: p.method,
    reference: p.reference,
    amount,
    total: p.amount,
    received: p.received || 0,
    bankName: p.bankName,
    accountNumber: p.accountNumber,
    accountName: p.accountName,
    expiresAt: p.expiresAt,
    paidAt: p.paidAt,
    status,
    demoSimulation: sandboxUiEnabled(),
    qrUrl:
      status === 'pending' && p.bankCode && p.accountNumber
        ? `https://vietqr.app/img?${new URLSearchParams({
            acc: p.accountNumber,
            bank: p.bankCode,
            amount: String(amount),
            des: p.reference,
            template: 'qronly',
            holder: p.accountName || '',
          })}`
        : null,
  };
}

export async function recordPrintIncomeTransaction(
  order: any,
  payment: any,
  session: ClientSession,
  source: 'sepay' | 'manual',
  receiptId?: unknown,
  actorId?: unknown,
) {
  let category = await Category.findOne({ name: 'Thu tiền in ảnh', type: 'income' }).session(
    session,
  );
  if (!category) {
    category = await Category.create(
      [
        {
          name: 'Thu tiền in ảnh',
          type: 'income',
          description: 'Doanh thu đơn in ảnh và khung kính',
          isDefault: false,
        },
      ],
      { session },
    ).then((rows) => rows[0]);
  }
  const existing = await Transaction.findOne({
    printOrder: order._id,
    printPayment: payment._id,
  }).session(session);
  if (existing) return existing;
  const [tx] = await Transaction.create(
    [
      {
        type: 'income',
        amount: payment.amount,
        categoryId: category!._id,
        description: `Thu đơn in ảnh ${order.orderCode}`,
        date: new Date(),
        createdBy: actorId || order.client,
        paymentSource: source,
        ...(receiptId ? { providerReceipt: receiptId } : {}),
        printOrder: order._id,
        printPayment: payment._id,
      },
    ],
    { session },
  );
  payment.transaction = tx._id;
  return tx;
}

export async function applyPrintReceipt(
  receipt: any,
  session: ClientSession,
  config: ReturnType<typeof sepayConfig>,
) {
  const codes = [
    ...new Set<string>(receipt.content.toUpperCase().match(/\bPRIN[A-F0-9]{16}\b/g) || []),
  ];
  const payment =
    codes.length === 1
      ? await PrintPayment.findOne({ reference: codes[0], kind: 'payment' }).session(session)
      : null;
  const order = payment
    ? await PrintOrder.findById(payment.printOrder).session(session)
    : null;
  if (order) receipt.printOrder = order._id;

  let reason: string | undefined;
  if (receipt.direction !== 'in') {
    receipt.status = 'ignored';
    reason = 'Giao dịch tiền ra';
  } else if (
    receipt.hasConflict ||
    codes.length !== 1 ||
    (receipt.code && receipt.code.toUpperCase() !== codes[0])
  ) {
    reason = 'Mã thanh toán không khớp';
  } else if (!order || !payment) {
    reason = 'Không tìm thấy yêu cầu thanh toán đơn in';
  } else if (
    receipt.mode !== config.mode ||
    payment.mode !== config.mode ||
    payment.bankCode !== config.bankCode ||
    payment.accountNumber !== config.accountNumber ||
    receipt.accountNumber !== payment.accountNumber ||
    receipt.gateway !== normalizeBankGateway(config.bankGateway) ||
    receipt.gateway !== payment.bankGateway
  ) {
    reason = 'Sai cấu hình tài khoản/ngân hàng';
  } else if (
    payment.status !== 'pending' ||
    order.status !== 'awaiting_payment'
  ) {
    reason = 'Đơn in không còn ở trạng thái chờ thanh toán';
  } else if (
    (payment.expiresAt && +new Date(payment.expiresAt) <= Date.now()) ||
    (payment.expiresAt && +receipt.transactionDate >= +new Date(payment.expiresAt)) ||
    +receipt.transactionDate < +new Date(payment.createdAt) - 1000 ||
    +receipt.transactionDate > Date.now() + 300000
  ) {
    reason = 'Tiền đến ngoài thời hạn thanh toán';
  } else if (receipt.amount !== payment.amount - (payment.received || 0)) {
    reason =
      receipt.amount < payment.amount - (payment.received || 0)
        ? 'Thanh toán thiếu số tiền đơn in'
        : 'Số tiền vượt khoản cần thanh toán';
  } else {
    const now = new Date();
    payment.received = payment.amount;
    payment.status = 'paid';
    payment.paidAt = now;
    payment.providerReceipt = receipt._id;
    await recordPrintIncomeTransaction(order, payment, session, 'sepay', receipt._id);
    await payment.save({ session });

    const oldStatus = order.status;
    order.status = 'paid';
    order.paymentStatus = 'paid';
    order.confirmedAt = now;
    order.lockedAt = order.lockedAt || now;
    order.version += 1;
    await order.save({ session });

    await PrintOrderStatusHistory.create(
      [
        {
          printOrder: order._id,
          oldStatus,
          newStatus: 'paid',
          updatedBy: order.client,
          updatedByName: 'Hệ thống SePay',
          note: `Xác nhận thanh toán SePay (${receipt.amount.toLocaleString('vi-VN')} đ)`,
          at: now,
        },
      ],
      { session },
    );

    receipt.status = 'applied';
    receipt.printPayment = payment._id;
  }

  if (reason) {
    receipt.status = receipt.status === 'ignored' ? 'ignored' : 'review';
    receipt.reason = reason;
  }
  await receipt.save({ session });
}

export async function createPrintRefundTransaction(
  order: any,
  amount: number,
  note: string,
  actorId: unknown,
  session: ClientSession,
) {
  let category = await Category.findOne({ name: 'Hoàn tiền in ảnh', type: 'expense' }).session(
    session,
  );
  if (!category) {
    category = await Category.create(
      [
        {
          name: 'Hoàn tiền in ảnh',
          type: 'expense',
          description: 'Chi hoàn tiền đơn in ảnh',
          isDefault: false,
        },
      ],
      { session },
    ).then((rows) => rows[0]);
  }
  const refundPayment = new PrintPayment({
    printOrder: order._id,
    client: order.client,
    kind: 'refund',
    amount,
    received: amount,
    method: 'manual',
    reference: 'PRRF' + randomBytes(8).toString('hex').toUpperCase(),
    status: 'refunded',
    actor: actorId,
    note,
    paidAt: new Date(),
  });
  const [tx] = await Transaction.create(
    [
      {
        type: 'expense',
        amount,
        categoryId: category!._id,
        description: `Hoàn tiền đơn in ảnh ${order.orderCode}: ${note}`,
        date: new Date(),
        createdBy: actorId,
        paymentSource: 'manual',
        printOrder: order._id,
        printPayment: refundPayment._id,
      },
    ],
    { session },
  );
  refundPayment.transaction = tx._id;
  await refundPayment.save({ session });
  return refundPayment;
}
