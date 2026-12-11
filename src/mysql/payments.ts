import { randomBytes } from 'node:crypto';
import { integer, SqlProblem, sqlIdentity, type SqlUnit } from './database';

export function paymentProviderConfig() {
  const env = process.env;
  const config = {
    mode: env.SEPAY_MODE || '',
    secret: env.SEPAY_WEBHOOK_SECRET?.trim() || '',
    bankCode: env.PAYMENT_BANK_CODE?.trim() || '',
    bankGateway: (env.SEPAY_BANK_GATEWAY || env.PAYMENT_BANK_CODE || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, ''),
    bankName: env.PAYMENT_BANK_NAME?.trim() || '',
    accountNumber: env.PAYMENT_ACCOUNT_NUMBER?.trim() || '',
    accountName: env.PAYMENT_ACCOUNT_NAME?.trim() || '',
  };
  if (
    env.SEPAY_ENABLED !== 'true' ||
    env.CLIENT_WORKFLOW_ENABLED?.toLowerCase() !== 'true' ||
    !['sandbox', 'live'].includes(config.mode) ||
    Object.values(config).some((value) => !value) ||
    config.secret.length < 32 ||
    !/^[A-Za-z0-9]{2,30}$/.test(config.bankCode) ||
    !/^[A-Za-z0-9]{5,40}$/.test(config.accountNumber)
  )
    throw new SqlProblem(503, 'Chưa cấu hình đầy đủ tài khoản ngân hàng và webhook SePay.');
  const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(env.MYSQL_HOST || '');
  const isolated =
    loopback &&
    env.MYSQL_DATABASE?.startsWith('studio_sepay_') &&
    env.SEPAY_SANDBOX_DATABASE === env.MYSQL_DATABASE;
  const fixture =
    loopback &&
    env.NODE_ENV === 'test' &&
    /^studio_mysql_test_[a-f0-9]{16}$/.test(env.MYSQL_DATABASE || '') &&
    env.MYSQL_PAYMENT_TEST_DATABASE === env.MYSQL_DATABASE;
  let primary = false;
  if (
    env.NODE_ENV === 'development' &&
    env.SEPAY_TEST_ON_MAIN_DB === 'true' &&
    env.SEPAY_TEST_ON_MYSQL
  ) {
    try {
      primary = env.SEPAY_TEST_ON_MYSQL === sqlIdentity().fingerprint;
    } catch {
      /* Require initialized server identity. */
    }
  }
  if (config.mode === 'sandbox' && !isolated && !fixture && !primary)
    throw new SqlProblem(
      503,
      'SePay Test cần xác nhận đúng database MySQL đã chọn hoặc database thử nghiệm riêng.',
    );
  if (
    config.mode === 'live' &&
    (isolated || fixture || /^(studio_sepay_|studio_mysql_test_)/.test(env.MYSQL_DATABASE || ''))
  )
    throw new SqlProblem(503, 'Không được nhận tiền thật trong database thử nghiệm.');
  if (
    [
      'ocb',
      'kienlongbank',
      'msb',
      'bidv',
      'vietinbank',
      '970448',
      '970452',
      '970426',
      '970418',
      '970415',
    ].includes(config.bankCode.toLowerCase())
  )
    throw new SqlProblem(503, 'Kết nối ngân hàng này cần cấu hình VA/nội dung đặc biệt.');
  return config;
}

export function paymentSimulationEnabled() {
  if (
    process.env.SEPAY_DEMO_UI !== 'true' ||
    process.env.NODE_ENV !== 'development' ||
    process.env.EMAIL_ENABLED !== 'false' ||
    process.env.MYSQL_MAINTENANCE_MODE === 'true'
  )
    return false;
  try {
    return paymentProviderConfig().mode === 'sandbox';
  } catch {
    return false;
  }
}

export async function createPaymentRequest(
  unit: SqlUnit,
  input: {
    orderId: string;
    kind: string;
    amount: number;
    expiresAt: Date;
    reference?: string;
  },
) {
  const config = paymentProviderConfig(),
    amount = integer(input.amount, 'Số tiền', 1);
  if (
    !['deposit', 'balance', 'extra', 'revision'].includes(input.kind) ||
    !Number.isFinite(+new Date(input.expiresAt)) ||
    +new Date(input.expiresAt) <= Date.now()
  )
    throw new SqlProblem(400, 'Loại khoản thu hoặc hạn thanh toán không hợp lệ.');
  const order = await unit.one('SELECT id,service_type FROM orders WHERE id=? FOR UPDATE', [
    input.orderId,
  ]);
  if (!order) throw new SqlProblem(404, 'Không tìm thấy đơn.');
  const prefix =
    order.service_type === 'yearbook' ? 'YUME' : order.service_type === 'rental' ? 'RENT' : 'CONC';
  const reference = input.reference || prefix + randomBytes(8).toString('hex').toUpperCase();
  if (!/^[A-Za-z0-9]{4,100}$/.test(reference))
    throw new SqlProblem(400, 'Nội dung thanh toán không hợp lệ.');
  const row = {
    order_id: input.orderId,
    kind: input.kind,
    reference,
    amount,
    provider: 'sepay',
    mode: config.mode,
    bank_code: config.bankCode,
    bank_gateway: config.bankGateway,
    bank_name: config.bankName,
    account_number: config.accountNumber,
    account_name: config.accountName,
    status: 'pending',
    expires_at: new Date(input.expiresAt),
    created_at: new Date(),
  };
  const id = await unit.insert('payment_requests', row);
  return { id, ...row };
}

export function paymentDto(row: Record<string, any>, received = 0) {
  const total = integer(row.amount, 'Số tiền', 0),
    paid = integer(received, 'Đã thanh toán', 0);
  const remaining = Math.max(0, total - paid);
  let status = row.status;
  if (status === 'pending' && row.expires_at && +new Date(row.expires_at) <= Date.now())
    status = 'expired';
  if (status === 'void') status = 'expired';
  if (status === 'pending') {
    try {
      const config = paymentProviderConfig();
      if (
        row.provider !== 'sepay' ||
        config.mode !== row.mode ||
        config.bankCode !== row.bank_code ||
        config.bankGateway !== row.bank_gateway ||
        config.accountNumber !== row.account_number
      )
        status = 'unavailable';
    } catch {
      status = 'unavailable';
    }
  }
  const params = new URLSearchParams({
    acc: row.account_number || '',
    bank: row.bank_code || '',
    amount: String(remaining),
    des: row.reference,
    template: 'qronly',
    holder: row.account_name || '',
  });
  const qrUrl = status === 'pending' && remaining > 0 ? `https://vietqr.app/img?${params}` : null;
  return {
    id: String(row.id),
    kind: row.kind,
    provider: row.provider,
    mode: row.mode,
    reference: row.reference,
    amount: remaining,
    total,
    received: paid,
    status,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    bankCode: row.bank_code,
    bankGateway: row.bank_gateway,
    bankName: row.bank_name,
    accountNumber: row.account_number,
    accountName: row.account_name,
    qrUrl,
    downloadUrl: qrUrl ? qrUrl + '&download=true' : null,
    demoSimulation: status === 'pending' && row.mode === 'sandbox' && paymentSimulationEnabled(),
  };
}

export async function paymentRequestsForOrder(unit: SqlUnit, orderId: string) {
  const rows = await unit.rows(
    `SELECT r.*, COALESCE(p.received,0) AS received FROM payment_requests r
    LEFT JOIN (SELECT request_id,SUM(CASE WHEN kind='refund' THEN -amount ELSE amount END) AS received
      FROM payments WHERE order_id=? GROUP BY request_id) p ON p.request_id=r.id
    WHERE r.order_id=? ORDER BY r.created_at,r.id`,
    [orderId, orderId],
  );
  return Promise.all(
    rows.map(async (row) => ({
      ...paymentDto(row, integer(row.received)),
      id: await unit.external('payment_requests', row.id),
    })),
  );
}

/** Caller owns resource/order locks and applies service confirmation before committing. */
export async function postPayment(
  unit: SqlUnit,
  input: {
    orderId: string;
    kind: string;
    amount: number;
    method?: string;
    reference?: string;
    source: 'manual' | 'sepay';
    recordedBy?: string;
    requestId?: string;
    receiptId?: string;
    receivedAt?: Date;
  },
) {
  const amount = integer(input.amount, 'Số tiền', 1),
    at = input.receivedAt ? new Date(input.receivedAt) : new Date();
  if (
    !['deposit', 'balance', 'refund', 'extra', 'revision', 'unallocated'].includes(input.kind) ||
    (input.method && !['cash', 'bank_transfer', 'other'].includes(input.method)) ||
    !Number.isFinite(+at) ||
    (input.source === 'manual' && !input.recordedBy) ||
    (input.source === 'sepay' && !input.receiptId)
  )
    throw new SqlProblem(400, 'Thông tin thu chi không hợp lệ.');
  const order = await unit.one('SELECT * FROM orders WHERE id=? FOR UPDATE', [input.orderId]);
  if (!order) throw new SqlProblem(404, 'Không tìm thấy đơn.');
  if (
    input.reference &&
    (input.kind === 'refund' || input.method === 'bank_transfer') &&
    (await unit.one(
      "SELECT id FROM payments WHERE order_id=? AND reference=? AND (kind='refund')=? LIMIT 1",
      [input.orderId, input.reference, input.kind === 'refund'],
    ))
  )
    throw new SqlProblem(409, 'Chứng từ này đã được ghi nhận.');
  let request: Record<string, any> | null = null;
  if (input.requestId) {
    request = await unit.one(
      'SELECT * FROM payment_requests WHERE id=? AND order_id=? FOR UPDATE',
      [input.requestId, input.orderId],
    );
    if (!request || request.kind !== input.kind || request.status !== 'pending')
      throw new SqlProblem(409, 'Khoản thu không còn hiệu lực.');
    const prior = await unit.one(
      "SELECT COALESCE(SUM(amount),0) AS amount FROM payments WHERE request_id=? AND kind<>'refund'",
      [input.requestId],
    );
    request.received = integer(prior!.amount);
    if (amount > integer(request.amount) - request.received)
      throw new SqlProblem(409, 'Số tiền vượt khoản thu còn thiếu.');
  }
  if (input.source === 'sepay') {
    const receipt = await unit.one('SELECT * FROM sepay_receipts WHERE id=? FOR UPDATE', [
      input.receiptId,
    ]);
    if (
      !receipt ||
      !['pending', 'review'].includes(receipt.status) ||
      receipt.has_conflict ||
      receipt.direction !== 'in' ||
      integer(receipt.amount) !== amount ||
      (receipt.order_id && String(receipt.order_id) !== input.orderId) ||
      (await unit.one('SELECT id FROM payments WHERE provider_receipt_id=?', [input.receiptId]))
    )
      throw new SqlProblem(409, 'Giao dịch ngân hàng không thể ghi nhận.');
    if (
      request &&
      (request.mode !== receipt.mode ||
        request.bank_gateway !== receipt.gateway ||
        request.account_number !== receipt.account_number)
    )
      throw new SqlProblem(409, 'Giao dịch không khớp tài khoản thanh toán.');
  }
  const id = await unit.insert('payments', {
    order_id: input.orderId,
    request_id: input.requestId || null,
    kind: input.kind,
    amount,
    method: input.method || (input.source === 'sepay' ? 'bank_transfer' : null),
    reference: input.reference || null,
    source: input.source,
    provider_receipt_id: input.receiptId || null,
    recorded_by: input.recordedBy || null,
    received_at: at,
  });
  const type = input.kind === 'refund' ? 'expense' : 'income';
  const name =
    order.service_type === 'concept'
      ? 'Chụp concept'
      : order.service_type === 'rental'
        ? input.kind === 'refund'
          ? 'Hoàn cọc thuê'
          : input.kind === 'deposit'
            ? 'Cọc thuê'
            : 'Thanh toán thuê'
        : input.kind === 'refund'
          ? 'Hoàn tiền kỉ yếu'
          : input.kind === 'deposit'
            ? 'Cọc chụp kỉ yếu'
            : 'Thanh toán kỉ yếu';
  let category = await unit.one(
    'SELECT id FROM finance_categories WHERE name=? AND type=? ORDER BY id LIMIT 1',
    [name, type],
  );
  if (!category)
    category = {
      id: await unit.insert('finance_categories', {
        name,
        type,
        is_default: order.service_type === 'concept' ? 0 : 1,
        created_by: input.recordedBy || null,
        created_at: at,
        updated_at: at,
      }),
    };
  const yearbook =
    order.service_type === 'yearbook'
      ? await unit.one('SELECT class_id FROM yearbook_orders WHERE order_id=?', [input.orderId])
      : null;
  await unit.insert('finance_transactions', {
    order_id: input.orderId,
    payment_id: id,
    class_id: yearbook?.class_id || null,
    category_id: category.id,
    type,
    amount,
    description: `${input.kind}: ${order.service_type} ${input.orderId}`,
    transaction_at: at,
    created_by: input.recordedBy || null,
    refund_processed: input.kind === 'refund',
    payment_source: input.source,
    provider_receipt_id: input.receiptId || null,
    created_at: at,
    updated_at: at,
  });
  if (request && request.received + amount === integer(request.amount))
    await unit.update('payment_requests', 'id', input.requestId!, { status: 'paid' });
  if (input.receiptId)
    await unit.update('sepay_receipts', 'id', input.receiptId, {
      status: 'applied',
      order_id: input.orderId,
      updated_at: new Date(),
    });
  return { id };
}
