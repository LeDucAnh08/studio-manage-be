import { createHash } from 'node:crypto';
import { SqlProblem, integer, json, readJson, type SqlUnit } from './database';
import type { SqlActor } from './http';
import { paymentRequestsForOrder, paymentDto } from './payments';
import { rentalViewStatuses, getRentalStage } from '../services/rentalStages';
import { enqueueOrderStateEmail } from './email';

export { rentalViewStatuses };
export const DAY = 86400000;
export const dayString = (value: Date | string | number) =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
    ? value
    : new Date(+new Date(value) + 7 * 3600000).toISOString().slice(0, 10);
export const calendarDay = (value: Date | string | number) =>
  new Date(dayString(value) + 'T00:00:00+07:00');
export function rentalPeriod(receive: unknown, returned: unknown, future = true) {
  const parse = (value: unknown) => {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value))
      throw new SqlProblem(400, 'Ngày nhận và ngày trả phải có định dạng YYYY-MM-DD.');
    const date = new Date(value + 'T00:00:00Z');
    if (!Number.isFinite(+date) || date.toISOString().slice(0, 10) !== value)
      throw new SqlProblem(400, 'Ngày nhận hoặc ngày trả không hợp lệ.');
    return calendarDay(value);
  };
  const receiveDate = parse(receive),
    returnDate = parse(returned),
    days = (+returnDate - +receiveDate) / DAY + 1;
  if (!Number.isInteger(days) || days < 1 || days > 366)
    throw new SqlProblem(400, 'Ngày trả phải từ ngày nhận và kỳ thuê tối đa 366 ngày.');
  if (future && receiveDate < calendarDay(new Date()))
    throw new SqlProblem(400, 'Ngày nhận phải từ hôm nay.');
  return { receiveDate, returnDate, rentalDays: days };
}
export function rentalPolicy() {
  const setting = (key: string, fallback: number, min: number, max: number) =>
    integer(process.env[key] ?? fallback, key, min, max);
  const holdMinutes = setting('RENTAL_HOLD_MINUTES', 15, 1, 120),
    maxPending = setting('RENTAL_MAX_PENDING', 2, 1, 10),
    leadHours = setting('RENTAL_MIN_LEAD_HOURS', 24, 0, 720),
    turnaroundDays = setting('RENTAL_TURNAROUND_DAYS', 1, 0, 14),
    openHour = setting('RENTAL_OPEN_HOUR', 9, 0, 23),
    closeHour = setting('RENTAL_CLOSE_HOUR', 17, 1, 24);
  const closedWeekdays = (process.env.RENTAL_CLOSED_WEEKDAYS || '')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean)
    .map((v) => integer(v, 'Ngày nghỉ', 0, 6));
  if (closeHour <= openHour) throw new SqlProblem(503, 'Khung giờ phục vụ thuê không hợp lệ.');
  const depositPercent = 30;
  const terms = [
    `Tiền thuê tính theo ngày, gồm cả ngày nhận và ngày trả. Cọc trước ${depositPercent}% tổng tiền thuê (làm tròn lên đến đồng), được trừ vào tiền thuê; thanh toán phần còn lại trước khi nhận đồ.`,
    `Trang phục được giữ tạm ${holdMinutes} phút. Chưa đủ cọc khi hết hạn: đơn hết hiệu lực, số tiền đã nhận được đối soát hoàn lại.`,
    'Sau khi studio ghi nhận bất kỳ khoản cọc/thanh toán nào, khách không được hủy hoặc đổi mẫu, size, số lượng, ngày nhận/trả hay gia hạn.',
    `Nhận và trả trong khung ${openHour}:00–${closeHour}:00 (giờ Việt Nam), vào ngày studio phục vụ. Đặt trước tối thiểu ${leadHours} giờ tính đến giờ mở cửa ngày nhận.`,
    'Trả muộn, hỏng hoặc mất được studio lập đối soát; phụ phí cần khách xác nhận. Nếu studio không thể giao đủ hàng, studio xử lý hoàn tiền; khách không bị buộc đổi mẫu.',
    'Chuyển khoản phải đúng mã đơn. Tiền thiếu, thừa, về muộn hoặc sai mã cần đối soát; không dùng ảnh chụp chuyển khoản để tự xác nhận thuê.',
  ];
  return {
    version:
      'rental-auto-v1-' +
      createHash('sha256')
        .update(
          JSON.stringify({
            holdMinutes,
            maxPending,
            leadHours,
            turnaroundDays,
            openHour,
            closeHour,
            closedWeekdays,
            terms,
          }),
        )
        .digest('hex')
        .slice(0, 12),
    holdMinutes,
    maxPending,
    leadHours,
    turnaroundDays,
    openHour,
    closeHour,
    closedWeekdays,
    depositPercent,
    terms,
  };
}
export function validateRentalDates(
  period: { receiveDate: Date; returnDate: Date },
  now = new Date(),
) {
  const policy = rentalPolicy();
  if (
    +calendarDay(period.receiveDate) + policy.openHour * 3600000 <
    +now + policy.leadHours * 3600000
  )
    throw new SqlProblem(409, `Cần đặt trước tối thiểu ${policy.leadHours} giờ so với giờ nhận.`);
  if (
    [period.receiveDate, period.returnDate].some((date) =>
      policy.closedWeekdays.includes(new Date(+calendarDay(date) + 7 * 3600000).getUTCDay()),
    )
  )
    throw new SqlProblem(409, 'Ngày nhận/trả rơi vào ngày studio không phục vụ.');
  return policy;
}
export const netRental = (order: any) =>
  order.payments.reduce(
    (sum: number, payment: any) =>
      sum + (payment.kind === 'refund' ? -payment.amount : payment.amount),
    0,
  );
export const rentalPaid = (order: any) =>
  !!order.paymentLockedAt || order.payments.some((p: any) => p.kind !== 'refund' && p.amount > 0);
export const rentalCharge = (quote: any) =>
  integer(quote.fee + (quote.depositKind === 'advance' ? 0 : quote.deposit), 'Tổng phải thu');
export const rentalPayable = (order: any) =>
  ['expired', 'payment_review'].includes(order.status) && order.autoCheckout
    ? 0
    : order.status === 'cancelled'
      ? (order.change?.finalFee ?? 0)
      : order.returnedAt
        ? order.settlement?.acceptedAt
          ? order.settlement.total
          : order.quote.fee
        : rentalCharge(order.quote);
export function rentalFinancials(order: any) {
  const received = netRental(order),
    payable = rentalPayable(order);
  return {
    netReceived: received,
    payable,
    due: Math.max(0, payable - received),
    refundDue:
      ['cancelled', 'expired', 'payment_review'].includes(order.status) ||
      order.settlement?.acceptedAt ||
      (order.autoCheckout && !order.returnedAt)
        ? Math.max(0, received - payable)
        : 0,
  };
}
export const rentalEvent = (order: any, action: string, message: string, by?: SqlActor) =>
  order.events.push({
    action,
    message: by?.roles.includes(7) ? `Sale ${by.name || by.username}: ${message}` : message,
    at: new Date(),
    actorSqlId: by?.sqlId,
  });
export function availableStockForPeriod(
  good: number,
  reservations: { quantity: number; receiveDate: string; returnDate: string }[],
  receive: string,
  returned: string,
) {
  // Sweep interval boundaries: disjoint reservations consume different days.
  const points = new Map<number, number>(),
    start = +calendarDay(receive),
    end = +calendarDay(returned);
  for (const row of reservations) {
    const from = Math.max(start, +calendarDay(row.receiveDate)),
      until = Math.min(end, +calendarDay(row.returnDate));
    if (from > until) continue;
    points.set(from, (points.get(from) || 0) + row.quantity);
    points.set(until + DAY, (points.get(until + DAY) || 0) - row.quantity);
  }
  let used = 0,
    maximum = 0;
  for (const [, delta] of [...points.entries()].sort((a, b) => a[0] - b[0])) {
    used += delta;
    maximum = Math.max(maximum, used);
  }
  return Math.max(0, good - maximum);
}
export async function rentalStockAvailable(
  unit: SqlUnit,
  costumeId: string,
  size: string,
  receiveDate: Date,
  returnDate: Date,
  excludeOrder?: string,
) {
  const good = await unit.one<{ quantity: string }>(
    "SELECT COALESCE(SUM(quantity),0) AS quantity FROM costume_inventory WHERE costume_id=? AND size=? AND `condition`='good'",
    [costumeId, size],
  );
  const held = await unit.rows(
    `SELECT MAX(r.quantity) AS quantity,r.receive_date,r.return_date,ro.status AS rental_status,ro.auto_checkout,ro.returned_at,COALESCE(q.turnaround_days,0) AS turnaround_days,MAX(rr.good) AS returned_good FROM costume_reservations r LEFT JOIN rental_orders ro ON ro.order_id=r.order_id LEFT JOIN quotes q ON q.order_id=r.order_id AND q.is_current=1 LEFT JOIN rental_returns rr ON rr.order_id=r.order_id AND rr.costume_id=r.costume_id AND rr.size=r.size WHERE r.costume_id=? AND r.size=? AND r.status IN ('temporary','held','approved','confirmed') AND (r.status NOT IN ('temporary','held') OR r.expires_at>UTC_TIMESTAMP(3)) AND (? IS NULL OR r.order_id IS NULL OR r.order_id<>?) GROUP BY COALESCE(CAST(r.order_id AS CHAR),CONCAT('schedule:',r.schedule_id)),r.receive_date,r.return_date,ro.status,ro.auto_checkout,ro.returned_at,q.turnaround_days`,
    [costumeId, size, excludeOrder || null, excludeOrder || null],
  );
  const rows = rentalOccupancy(held);
  // A legacy schedule selecting only costume IDs has no reliable per-size stock.
  const unknown = await unit.one(
    `SELECT s.id FROM schedules s JOIN schedule_costumes sc ON sc.schedule_id=s.id WHERE sc.costume_id=? AND s.status IN ('pending','confirmed','completed') AND s.shoot_date BETWEEN ? AND ? AND (? IS NULL OR s.order_id IS NULL OR s.order_id<>?) AND NOT EXISTS (SELECT 1 FROM costume_reservations r WHERE r.schedule_id=s.id AND r.costume_id=sc.costume_id) LIMIT 1`,
    [
      costumeId,
      dayString(receiveDate),
      dayString(returnDate),
      excludeOrder || null,
      excludeOrder || null,
    ],
  );
  if (unknown) return 0;
  return availableStockForPeriod(
    integer(good?.quantity ?? 0),
    rows,
    dayString(receiveDate),
    dayString(returnDate),
  );
}
function rentalOccupancy(held: Record<string, any>[]) {
  return held.flatMap((row) => {
    if (['returned', 'completed'].includes(row.rental_status)) {
      if (!row.auto_checkout || !row.returned_at || !row.turnaround_days) return [];
      return [
        {
          quantity: integer(row.returned_good ?? 0),
          receiveDate: dayString(row.returned_at),
          returnDate: dayString(+calendarDay(row.returned_at) + integer(row.turnaround_days) * DAY),
        },
      ];
    }
    const overdue =
      row.rental_status === 'checked_out' && dayString(row.return_date) < dayString(new Date());
    return [
      {
        quantity: integer(row.quantity),
        receiveDate: dayString(row.receive_date),
        returnDate: overdue
          ? '9999-12-31'
          : dayString(+calendarDay(row.return_date) + integer(row.turnaround_days) * DAY),
      },
    ];
  });
}
/** Catalog read snapshot; confirmation continues to use the locked stock check above. */
export async function rentalCatalogStock(
  unit: SqlUnit,
  ids: string[],
  receiveDate: Date,
  returnDate: Date,
) {
  const result = new Map<string, Record<string, number>>();
  if (!ids.length) return result;
  const marks = ids.map(() => '?').join(',');
  const good = await unit.rows(
    `SELECT costume_id,size,SUM(quantity) AS quantity FROM costume_inventory WHERE costume_id IN (${marks}) AND \`condition\`='good' GROUP BY costume_id,size`,
    ids,
  );
  const held = await unit.rows(
    `SELECT r.costume_id,r.size,MAX(r.quantity) AS quantity,r.receive_date,r.return_date,ro.status AS rental_status,ro.auto_checkout,ro.returned_at,COALESCE(q.turnaround_days,0) AS turnaround_days,MAX(rr.good) AS returned_good FROM costume_reservations r LEFT JOIN rental_orders ro ON ro.order_id=r.order_id LEFT JOIN quotes q ON q.order_id=r.order_id AND q.is_current=1 LEFT JOIN rental_returns rr ON rr.order_id=r.order_id AND rr.costume_id=r.costume_id AND rr.size=r.size WHERE r.costume_id IN (${marks}) AND r.status IN ('temporary','held','approved','confirmed') AND (r.status NOT IN ('temporary','held') OR r.expires_at>UTC_TIMESTAMP(3)) GROUP BY r.costume_id,r.size,COALESCE(CAST(r.order_id AS CHAR),CONCAT('schedule:',r.schedule_id)),r.receive_date,r.return_date,ro.status,ro.auto_checkout,ro.returned_at,q.turnaround_days`,
    ids,
  );
  const unknown = await unit.rows(
    `SELECT DISTINCT sc.costume_id FROM schedules s JOIN schedule_costumes sc ON sc.schedule_id=s.id WHERE sc.costume_id IN (${marks}) AND s.status IN ('pending','confirmed','completed') AND s.shoot_date BETWEEN ? AND ? AND NOT EXISTS(SELECT 1 FROM costume_reservations r WHERE r.schedule_id=s.id AND r.costume_id=sc.costume_id)`,
    [...ids, dayString(receiveDate), dayString(returnDate)],
  );
  const blocked = new Set(unknown.map((row) => String(row.costume_id))),
    holds = new Map<string, Record<string, any>[]>();
  for (const row of held) {
    const key = String(row.costume_id) + ':' + row.size;
    const rows = holds.get(key) || [];
    rows.push(row);
    holds.set(key, rows);
  }
  for (const row of good) {
    const id = String(row.costume_id);
    if (blocked.has(id)) continue;
    const quantity = availableStockForPeriod(
      integer(row.quantity),
      rentalOccupancy(holds.get(id + ':' + row.size) || []),
      dayString(receiveDate),
      dayString(returnDate),
    );
    if (quantity > 0) {
      const sizes = result.get(id) || {};
      sizes[row.size] = quantity;
      result.set(id, sizes);
    }
  }
  return result;
}
export async function ensureRentalStock(unit: SqlUnit, quote: any, excludeOrder?: string) {
  const days = integer(quote.turnaroundDays ?? 0, 'Ngày chuẩn bị', 0, 14),
    end = new Date(+calendarDay(quote.returnDate) + days * DAY);
  const requested = new Map<string, { line: any; id: string; quantity: number }>();
  for (const line of quote.lines) {
    const id = line.costumeSqlId || (await unit.resolve('costumes', line.costumeId, ['costumes'])),
      key = id + ':' + line.size,
      prior = requested.get(key);
    if (prior) prior.quantity += line.quantity;
    else requested.set(key, { line, id, quantity: line.quantity });
  }
  for (const { line, id, quantity } of requested.values()) {
    if (quote.pricingMode) {
      const costume = await unit.one('SELECT is_rental_item FROM costumes WHERE id=?', [id]);
      if (!costume?.is_rental_item)
        throw new SqlProblem(409, 'Mẫu này không còn được phép cho thuê.');
    }
    if (
      (await rentalStockAvailable(unit, id, line.size, quote.receiveDate, end, excludeOrder)) <
      quantity
    )
      throw new SqlProblem(409, `Không đủ ${line.name || 'trang phục'}, size ${line.size}.`);
  }
}
export async function rentalLines(unit: SqlUnit, input: unknown, quoted = false, daily = true) {
  if (!Array.isArray(input) || input.length < 1 || input.length > 30)
    throw new SqlProblem(400, 'Cần 1–30 dòng trang phục/phụ kiện.');
  const seen = new Set<string>(),
    lines = [];
  for (const value of input) {
    const id = await unit.resolve('costumes', value?.costumeId, ['costumes']);
    const costume = await unit.one('SELECT * FROM costumes WHERE id=? AND is_rental_item=1', [id]);
    const size = typeof value?.size === 'string' ? value.size.trim() : '';
    if (
      !costume ||
      !size ||
      size.length > 12 ||
      !(await unit.one(
        "SELECT id FROM costume_inventory WHERE costume_id=? AND size=? AND `condition`='good' AND quantity>0",
        [id, size],
      ))
    )
      throw new SqlProblem(400, 'Mẫu hoặc kích cỡ chưa được phép cho thuê.');
    if (seen.has(id + ':' + size))
      throw new SqlProblem(400, 'Mỗi mẫu và kích cỡ chỉ chọn một lần.');
    seen.add(id + ':' + size);
    const price = quoted
      ? value.unitPrice
      : daily
        ? costume.rental_daily_price
        : costume.rental_price;
    if (price === null || price === undefined)
      throw new SqlProblem(409, 'Mẫu chưa cấu hình giá thuê/ngày. Vui lòng liên hệ studio.');
    lines.push({
      costumeId: await unit.external('costumes', id, 'costumes'),
      costumeSqlId: id,
      name: costume.name,
      size,
      quantity: integer(value.quantity, 'Số lượng', 1, 10000),
      unitPrice: integer(price, 'Đơn giá', daily ? 1 : 0, 100_000_000_000),
    });
  }
  return lines;
}
async function quoteDto(unit: SqlUnit, row: any) {
  const lines = await unit.rows('SELECT * FROM quote_lines WHERE quote_id=? ORDER BY position,id', [
    row.id,
  ]);
  const costumeIds = [
    ...new Set(lines.filter((line) => line.costume_id).map((line) => String(line.costume_id))),
  ];
  const compRows = costumeIds.length
    ? await unit.rows<{ id: string; compensation_price: string | number | null }>(
        `SELECT CAST(id AS CHAR) AS id, compensation_price FROM costumes WHERE id IN (${costumeIds.map(() => '?').join(',')})`,
        costumeIds,
      )
    : [];
  const compBySqlId = new Map(
    compRows.map((c) => [
      String(c.id),
      c.compensation_price === null || c.compensation_price === undefined
        ? null
        : integer(c.compensation_price),
    ]),
  );
  return {
    _sqlId: String(row.id),
    version: row.version ?? undefined,
    pricingMode: row.pricing_mode || undefined,
    rentalDays: row.rental_days ?? undefined,
    turnaroundDays: row.turnaround_days ?? undefined,
    fee: row.fee === null ? undefined : integer(row.fee),
    deposit: integer(row.deposit_required),
    depositKind: row.deposit_kind || undefined,
    depositPercent: row.deposit_percent ?? undefined,
    receiveDate: row.receive_date ? calendarDay(row.receive_date) : undefined,
    returnDate: row.return_date ? calendarDay(row.return_date) : undefined,
    terms: readJson(row.terms, []),
    proposedAt: row.proposed_at || undefined,
    acceptedAt: row.accepted_at || undefined,
    lines: await Promise.all(
      lines.map(async (line) => ({
        costumeId: line.costume_id
          ? await unit.external('costumes', line.costume_id, 'costumes')
          : undefined,
        costumeSqlId: line.costume_id,
        name: line.label,
        size: line.size,
        quantity: integer(Number(line.quantity)),
        unitPrice: integer(line.unit_price),
        compensationPrice: line.costume_id
          ? (compBySqlId.get(String(line.costume_id)) ?? null)
          : null,
      })),
    ),
  };
}
export async function loadRental(
  unit: SqlUnit,
  value: string,
  by?: SqlActor,
  lock = false,
): Promise<any> {
  const id = await unit.resolve('orders', value, ['rentalorders']);
  const row = await unit.one(
    `SELECT o.*,r.*,CAST(o.id AS CHAR) AS id FROM orders o JOIN rental_orders r ON r.order_id=o.id WHERE o.id=? AND o.service_type='rental'${lock ? ' FOR UPDATE' : ''}`,
    [id],
  );
  if (
    !row ||
    (by &&
      !by.roles.some((role) => role === 0 || role === 1 || role === 7) &&
      (!by.roles.includes(6) || String(row.client_id) !== by.sqlId))
  )
    throw new SqlProblem(404, 'Không tìm thấy đơn thuê.');
  const quotes = await unit.rows('SELECT * FROM quotes WHERE order_id=? ORDER BY id', [id]),
    settlements = await unit.rows('SELECT * FROM rental_settlements WHERE order_id=? ORDER BY id', [
      id,
    ]),
    changes = await unit.rows('SELECT * FROM order_changes WHERE order_id=? ORDER BY id', [id]);
  const settlementDto = async (value: any) => ({
    _sqlId: String(value.id),
    version: value.version ?? undefined,
    total: integer(value.total),
    note: value.note || '',
    proposedAt: value.proposed_at || undefined,
    acceptedAt: value.accepted_at || undefined,
    charges: (
      await unit.rows(
        'SELECT label,amount FROM rental_settlement_charges WHERE settlement_id=? ORDER BY position,id',
        [value.id],
      )
    ).map((c) => ({ ...c, amount: integer(c.amount) })),
  });
  const changeDto = async (value: any) => ({
    _sqlId: String(value.id),
    _id: await unit.external('order_changes', value.id),
    kind: value.kind,
    status: value.status,
    ...readJson<Record<string, any>>(value.proposed, {}),
    note: value.note || '',
    terms: readJson(value.terms, []),
    at: value.requested_at || undefined,
    acceptedAt: value.accepted_at || undefined,
  });
  const currentQuote = quotes.find((q) => q.is_current),
    currentSettlement = settlements.find((s) => s.is_current),
    currentChange = changes.find((c) => c.is_current);
  const requests = await paymentRequestsForOrder(unit, id);
  return {
    _sqlId: id,
    _id: await unit.external('orders', id, 'rentalorders'),
    clientSqlId: String(row.client_id),
    client: await unit.external('users', row.client_id, 'users'),
    version: row.version,
    contactName: row.contact_name,
    phone: row.phone,
    note: row.note || '',
    status: row.status,
    pricingMode: row.pricing_mode || undefined,
    autoCheckout: !!row.auto_checkout,
    policyVersion: row.policy_version || undefined,
    paymentLockedAt: row.payment_locked_at || undefined,
    reservation: row.reservation_status
      ? { status: row.reservation_status, expiresAt: row.reservation_expires_at }
      : undefined,
    reservationIssue: row.reservation_issue || undefined,
    requestedReceiveDate: row.requested_receive_date
      ? calendarDay(row.requested_receive_date)
      : undefined,
    requestedReturnDate: row.requested_return_date
      ? calendarDay(row.requested_return_date)
      : undefined,
    requestedLines: await Promise.all(
      (
        await unit.rows(
          'SELECT * FROM rental_requested_items WHERE order_id=? ORDER BY position,id',
          [id],
        )
      ).map(async (line) => ({
        costumeId: await unit.external('costumes', line.costume_id, 'costumes'),
        costumeSqlId: String(line.costume_id),
        name: line.name_snapshot,
        size: line.size,
        quantity: line.quantity,
        unitPrice: line.unit_price === null ? undefined : integer(line.unit_price),
      })),
    ),
    quote: currentQuote ? await quoteDto(unit, currentQuote) : null,
    quoteHistory: await Promise.all(
      quotes.filter((q) => !q.is_current).map((q) => quoteDto(unit, q)),
    ),
    settlement: currentSettlement ? await settlementDto(currentSettlement) : undefined,
    settlementHistory: await Promise.all(
      settlements.filter((s) => !s.is_current).map(settlementDto),
    ),
    change: currentChange ? await changeDto(currentChange) : null,
    changeHistory: await Promise.all(changes.filter((c) => !c.is_current).map(changeDto)),
    checkedOutAt: row.checked_out_at || undefined,
    returnedAt: row.returned_at || undefined,
    returns: await Promise.all(
      (await unit.rows('SELECT * FROM rental_returns WHERE order_id=? ORDER BY id', [id])).map(
        async (r) => ({
          costumeId: await unit.external('costumes', r.costume_id, 'costumes'),
          costumeSqlId: String(r.costume_id),
          size: r.size,
          good: r.good,
          damaged: r.damaged,
          lost: r.lost,
        }),
      ),
    ),
    payments: await Promise.all(
      (
        await unit.rows('SELECT * FROM payments WHERE order_id=? ORDER BY received_at,id', [id])
      ).map(async (p) => ({
        _id: await unit.external('payments', p.id),
        kind: p.kind,
        amount: integer(p.amount),
        method: p.method || undefined,
        reference: p.reference || undefined,
        at: p.received_at,
      })),
    ),
    paymentRequests: requests,
    events: (
      await unit.rows('SELECT * FROM order_events WHERE order_id=? ORDER BY occurred_at,id', [id])
    ).map((e) => ({
      _sqlId: String(e.id),
      action: e.action,
      message: e.message,
      at: e.occurred_at,
    })),
    feedback: await unit.one(
      'SELECT rating,comment,submitted_at AS at FROM feedback WHERE order_id=?',
      [id],
    ),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
const cleanLine = ({ costumeSqlId: _sql, ...line }: any) => line;
const cleanQuote = (quote: any): any =>
  quote ? { ...quote, _sqlId: undefined, lines: quote.lines.map(cleanLine) } : null;
export async function rentalDto(unit: SqlUnit, order: any, by: SqlActor) {
  const finance = by.roles.some((role) => [0, 1, 6, 7].includes(role));
  let depositPayment = order.paymentRequests.find((p: any) => p.kind === 'deposit');
  if (order.autoCheckout && order.quote) {
    const raw = await unit.one(
      "SELECT * FROM payment_requests WHERE order_id=? AND kind='deposit' ORDER BY id LIMIT 1",
      [order._sqlId],
    );
    if (raw) {
      const received = netRental(order),
        valid =
          order.status === 'awaiting_deposit' &&
          order.reservation?.status === 'held' &&
          +new Date(order.reservation.expiresAt) > Date.now();
      depositPayment = {
        ...paymentDto(
          {
            ...raw,
            amount: order.quote.deposit,
            expires_at: order.reservation?.expiresAt || raw.expires_at,
            status: ['confirmed', 'checked_out', 'returned', 'completed'].includes(order.status)
              ? 'paid'
              : valid
                ? 'pending'
                : 'void',
          },
          received,
        ),
        depositRequired: order.quote.deposit,
      };
      if (depositPayment.status === 'void') depositPayment.status = 'expired';
    }
  } else depositPayment = undefined;
  let balancePayment = order.paymentRequests.find(
    (p: any) => p.kind === 'balance' && !['void'].includes(p.status),
  );
  if (order.autoCheckout && order.quote?.depositKind === 'advance' && order.quote.acceptedAt) {
    const raw = await unit.one(
      "SELECT * FROM payment_requests WHERE order_id=? AND kind='deposit' ORDER BY id LIMIT 1",
      [order._sqlId],
    );
    if (raw) {
      const target = rentalCharge(order.quote),
        expiresAt = new Date(+calendarDay(order.quote.returnDate) + DAY),
        amount = Math.max(0, target - netRental(order)),
        review = order.reservationIssue?.startsWith('Thanh toán phần còn lại cần đối soát: '),
        eligible =
          order.status === 'confirmed' &&
          !order.checkedOutAt &&
          !['requested', 'proposed'].includes(order.change?.status) &&
          !order.reservationIssue?.startsWith('Cần xử lý giao hàng: ') &&
          !review &&
          netRental(order) >= order.quote.deposit;
      balancePayment = {
        ...paymentDto(
          {
            ...raw,
            kind: 'balance',
            reference: raw.reference.replace(/^RENT/, 'RENB'),
            amount: target,
            expires_at: expiresAt,
            status:
              order.checkedOutAt || (order.status === 'confirmed' && amount === 0)
                ? 'paid'
                : eligible
                  ? 'pending'
                  : 'unavailable',
          },
          netRental(order),
        ),
        depositRequired: target,
        ...(review ? { requiresReview: true } : {}),
      };
    }
  }
  const money = order.quote?.acceptedAt ? rentalFinancials(order) : undefined;
  return {
    _id: order._id,
    client: order.client,
    version: order.version,
    status: order.status,
    orderStage: getRentalStage(order.status),
    pricingMode: order.pricingMode,
    autoCheckout: order.autoCheckout,
    changesLocked: rentalPaid(order),
    reservation: order.reservation,
    depositPayment: finance ? depositPayment || null : undefined,
    balancePayment: finance ? balancePayment || null : undefined,
    reservationIssue: order.reservationIssue,
    contactName: order.contactName,
    phone: order.phone,
    note: order.note,
    requestedLines: order.requestedLines.map(cleanLine),
    requestedReceiveDate: order.requestedReceiveDate,
    requestedReturnDate: order.requestedReturnDate,
    quote: cleanQuote(order.quote),
    quoteHistory: order.quoteHistory.map(cleanQuote),
    ...(finance && money ? { payment: money, payments: order.payments } : {}),
    readyForHandover: !!order.quote?.acceptedAt && netRental(order) === rentalCharge(order.quote),
    checkedOutAt: order.checkedOutAt,
    returnedAt: order.returnedAt,
    returns: order.returns.map(cleanLine),
    settlement: order.settlement ? { ...order.settlement, _sqlId: undefined } : undefined,
    settlementHistory: order.settlementHistory.map((s: any) => ({ ...s, _sqlId: undefined })),
    change: order.change ? { ...order.change, _sqlId: undefined } : null,
    changeHistory: order.changeHistory.map((c: any) => ({ ...c, _sqlId: undefined })),
    events: order.events.map(({ action, at, message }: any) => ({ action, at, message })),
    feedback: order.feedback,
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
  };
}
async function saveQuote(unit: SqlUnit, orderId: string, quote: any, current: boolean) {
  const row = {
    order_id: orderId,
    version: quote.version ?? null,
    is_current: current,
    currency: 'VND',
    pricing_mode: quote.pricingMode || null,
    rental_days: quote.rentalDays ?? null,
    turnaround_days: quote.turnaroundDays ?? null,
    fee: quote.fee ?? null,
    deposit_required: quote.deposit,
    deposit_kind: quote.depositKind || null,
    deposit_percent: quote.depositPercent ?? null,
    receive_date: dayString(quote.receiveDate),
    return_date: dayString(quote.returnDate),
    terms: json(quote.terms || []),
    proposed_at: quote.proposedAt || null,
    accepted_at: quote.acceptedAt || null,
  };
  if (quote._sqlId) await unit.update('quotes', 'id', quote._sqlId, row);
  else {
    quote._sqlId = await unit.insert('quotes', row);
    for (const [position, line] of quote.lines.entries())
      await unit.insert('quote_lines', {
        quote_id: quote._sqlId,
        position,
        label: line.name,
        costume_id:
          line.costumeSqlId || (await unit.resolve('costumes', line.costumeId, ['costumes'])),
        size: line.size,
        quantity: line.quantity,
        unit_price: line.unitPrice,
      });
  }
}
export async function saveRental(unit: SqlUnit, order: any) {
  const id = order._sqlId;
  const previous =
    process.env.EMAIL_ENABLED === 'true'
      ? await unit.one('SELECT status FROM rental_orders WHERE order_id=?', [id])
      : null;
  const priorChange =
    previous && order.change?.status === 'applied' && order.change._sqlId
      ? await unit.one('SELECT status FROM order_changes WHERE id=? AND order_id=?', [
          order.change._sqlId,
          id,
        ])
      : null;
  await unit.update('orders', 'id', id, {
    version: order.version,
    contact_name: order.contactName,
    phone: order.phone,
    note: order.note,
    updated_at: new Date(),
  });
  await unit.update('rental_orders', 'order_id', id, {
    status: order.status,
    pricing_mode: order.pricingMode || null,
    auto_checkout: order.autoCheckout,
    policy_version: order.policyVersion || null,
    payment_locked_at: order.paymentLockedAt || null,
    reservation_status: order.reservation?.status || null,
    reservation_expires_at: order.reservation?.expiresAt || null,
    reservation_issue: order.reservationIssue || null,
    checked_out_at: order.checkedOutAt || null,
    returned_at: order.returnedAt || null,
  });
  await unit.execute('UPDATE quotes SET is_current=0 WHERE order_id=?', [id]);
  for (const quote of order.quoteHistory) await saveQuote(unit, id, quote, false);
  if (order.quote) await saveQuote(unit, id, order.quote, true);
  await unit.execute('UPDATE rental_settlements SET is_current=0 WHERE order_id=?', [id]);
  for (const [settlement, current] of [
    ...order.settlementHistory.map((s: any) => [s, false]),
    ...(order.settlement ? [[order.settlement, true]] : []),
  ]) {
    const row = {
      order_id: id,
      version: settlement.version ?? null,
      is_current: current,
      total: settlement.total,
      note: settlement.note || null,
      proposed_at: settlement.proposedAt || null,
      accepted_at: settlement.acceptedAt || null,
    };
    if (settlement._sqlId) await unit.update('rental_settlements', 'id', settlement._sqlId, row);
    else {
      settlement._sqlId = await unit.insert('rental_settlements', row);
      for (const [position, charge] of settlement.charges.entries())
        await unit.insert('rental_settlement_charges', {
          settlement_id: settlement._sqlId,
          position,
          label: charge.label,
          amount: charge.amount,
        });
    }
  }
  await unit.execute('UPDATE order_changes SET is_current=0 WHERE order_id=?', [id]);
  for (const [change, current] of [
    ...order.changeHistory.map((c: any) => [c, false]),
    ...(order.change ? [[order.change, true]] : []),
  ]) {
    const row = {
      order_id: id,
      kind: change.kind,
      status: change.status,
      is_current: current,
      proposed: json({
        ...(change.returnDate ? { returnDate: change.returnDate } : {}),
        ...(change.finalFee !== undefined ? { finalFee: change.finalFee } : {}),
      }),
      note: change.note || null,
      terms: json(change.terms || []),
      requested_at: change.at || null,
      accepted_at: change.acceptedAt || null,
    };
    if (change._sqlId) await unit.update('order_changes', 'id', change._sqlId, row);
    else {
      change._sqlId = await unit.insert('order_changes', row);
      change._id = change._sqlId;
    }
  }
  for (const event of order.events.filter((e: any) => !e._sqlId))
    event._sqlId = await unit.insert('order_events', {
      order_id: id,
      source: 'rental',
      action: event.action,
      message: event.message || '',
      actor_id: event.actorSqlId || null,
      occurred_at: event.at || new Date(),
    });
  if (order.feedback?.at && !order.feedback._saved) {
    await unit.execute(
      'INSERT INTO feedback (order_id,rating,comment,submitted_at,created_at,updated_at) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE rating=VALUES(rating),comment=VALUES(comment),submitted_at=VALUES(submitted_at),updated_at=VALUES(updated_at)',
      [
        id,
        order.feedback.rating,
        order.feedback.comment || '',
        order.feedback.at,
        order.feedback.at,
        order.feedback.at,
      ],
    );
    order.feedback._saved = true;
  }
  if (order.returns.length) {
    for (const value of order.returns)
      await unit.execute(
        'INSERT INTO rental_returns (order_id,costume_id,size,good,damaged,lost) VALUES (?,?,?,?,?,?) ON DUPLICATE KEY UPDATE good=VALUES(good),damaged=VALUES(damaged),lost=VALUES(lost)',
        [
          id,
          value.costumeSqlId || (await unit.resolve('costumes', value.costumeId, ['costumes'])),
          value.size,
          value.good,
          value.damaged,
          value.lost,
        ],
      );
  }
  await unit.execute(
    "UPDATE costume_reservations SET status='released',released_at=UTC_TIMESTAMP(3) WHERE order_id=? AND phase='rental'",
    [id],
  );
  const cleaning =
    order.autoCheckout &&
    ['returned', 'completed'].includes(order.status) &&
    order.returnedAt &&
    (order.quote?.turnaroundDays || 0) > 0;
  const active =
    cleaning ||
    (!order.returnedAt && ['confirmed', 'checked_out'].includes(order.status)) ||
    (order.status === 'awaiting_deposit' &&
      order.reservation?.status === 'held' &&
      +new Date(order.reservation.expiresAt) > Date.now());
  if (active && order.quote)
    for (const line of order.quote.lines)
      if (
        !cleaning ||
        (order.returns.find((r: any) => r.costumeId === line.costumeId && r.size === line.size)
          ?.good || 0) > 0
      )
        await unit.insert('costume_reservations', {
          order_id: id,
          costume_id:
            line.costumeSqlId || (await unit.resolve('costumes', line.costumeId, ['costumes'])),
          size: line.size,
          quantity: cleaning
            ? order.returns.find((r: any) => r.costumeId === line.costumeId && r.size === line.size)
                ?.good || 0
            : line.quantity,
          receive_date: dayString(cleaning ? order.returnedAt : order.quote.receiveDate),
          return_date: dayString(cleaning ? order.returnedAt : order.quote.returnDate),
          phase: 'rental',
          status: order.status === 'awaiting_deposit' ? 'held' : 'confirmed',
          expires_at: order.reservation?.expiresAt || null,
        });
  if (previous) {
    if (['cancelled', 'expired'].includes(order.status) && previous.status !== order.status)
      await enqueueOrderStateEmail(
        unit,
        id,
        'order_cancelled',
        `${order.status}:${order.version}`,
        order.reservationIssue ||
          order.change?.note ||
          (order.status === 'expired'
            ? 'Hết thời hạn đặt cọc; giữ hàng đã được giải phóng.'
            : 'Yêu cầu hủy đã được áp dụng.'),
      );
    else if (
      order.change?.status === 'applied' &&
      order.change.kind === 'extend' &&
      priorChange?.status !== 'applied'
    )
      await enqueueOrderStateEmail(
        unit,
        id,
        'order_changed',
        `change:${order.change._sqlId}`,
        order.change.note || 'Gia hạn thuê trang phục đã được đồng ý và áp dụng.',
      );
  }
}
export async function confirmRentalOrder(unit: SqlUnit, order: any) {
  if (
    !order.quote?.acceptedAt ||
    !['awaiting_deposit', 'ready_to_confirm', 'expired', 'payment_review'].includes(order.status) ||
    netRental(order) < order.quote.deposit ||
    ['requested', 'proposed'].includes(order.change?.status)
  )
    return;
  try {
    if (dayString(order.quote.receiveDate) < dayString(new Date()))
      throw new SqlProblem(409, 'Ngày nhận đã qua; cần thỏa thuận lại.');
    if (
      order.autoCheckout &&
      (!order.reservation ||
        order.reservation.status !== 'held' ||
        +new Date(order.reservation.expiresAt) <= Date.now())
    )
      validateRentalDates(order.quote);
    await ensureRentalStock(unit, order.quote, order._sqlId);
    order.status = 'confirmed';
    order.reservation = { ...order.reservation, status: 'confirmed' };
    order.reservationIssue = undefined;
  } catch (error) {
    if (!(error instanceof SqlProblem) || error.status !== 409) throw error;
    order.reservationIssue = error.message;
    rentalEvent(
      order,
      'resources.unavailable',
      'Đã nhận cọc nhưng chưa giữ được hàng. Studio cần xử lý: ' + error.message,
    );
  }
}
export async function auditRentalFulfillmentSql(unit: SqlUnit, costumeIds: string[]) {
  if (!costumeIds.length) return;
  const affected = await unit.rows(
    `SELECT DISTINCT r.order_id FROM rental_orders r JOIN quotes q ON q.order_id=r.order_id AND q.is_current=1 JOIN quote_lines l ON l.quote_id=q.id WHERE r.auto_checkout=1 AND r.status='confirmed' AND l.costume_id IN (${costumeIds.map(() => '?').join(',')}) ORDER BY r.order_id`,
    costumeIds,
  );
  for (const row of affected) {
    const order = await loadRental(unit, String(row.order_id), undefined, true);
    let issue: string | undefined;
    try {
      await ensureRentalStock(unit, order.quote, order._sqlId);
    } catch (error) {
      if (!(error instanceof SqlProblem) || error.status >= 500) throw error;
      issue = 'Cần xử lý giao hàng: ' + error.message;
    }
    if (issue && issue !== order.reservationIssue) {
      order.reservationIssue = issue;
      order.version++;
      rentalEvent(
        order,
        'fulfillment.issue',
        issue + ' Studio cần kiểm tra và hoàn tiền nếu không thể giao.',
      );
      await saveRental(unit, order);
    } else if (!issue && order.reservationIssue?.startsWith('Cần xử lý giao hàng: ')) {
      order.reservationIssue = undefined;
      order.version++;
      await saveRental(unit, order);
    }
  }
}
