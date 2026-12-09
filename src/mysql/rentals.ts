import { isOperator, saleRentalActions } from './salePolicy';
import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { readSql, transaction, SqlProblem, integer, type SqlUnit } from './database';
import { actor, handle, roles, type SqlActor } from './http';
import { sqlProtect, lockActor } from './accounts';
import { commandKey, claimCommand, digest, advanceVersion } from './commands';
import { text } from './catalog';
import { sendResponse } from '../utils/response';
import { requireClientPortal } from '../middleware/featureFlags';
import { createPaymentRequest, postPayment } from './payments';
import {
  loadRental,
  rentalDto,
  rentalEvent,
  rentalFinancials,
  rentalPaid,
  rentalCharge,
  rentalPayable,
  netRental,
  rentalPeriod,
  rentalPolicy,
  validateRentalDates,
  rentalLines,
  rentalViewStatuses,
  dayString,
  calendarDay,
  DAY,
  saveRental,
  ensureRentalStock,
  confirmRentalOrder,
  auditRentalFulfillmentSql,
} from './rentalStore';

function assert(ok: unknown, message: string, status = 409): asserts ok {
  if (!ok) throw new SqlProblem(status, message);
}
const manager = isOperator;
const complete = (order: any) => {
  if (
    order.status === 'returned' &&
    order.settlement?.acceptedAt &&
    netRental(order) === order.settlement.total
  )
    order.status = 'completed';
};
const archive = (row: any) => ({ ...structuredClone(row), _sqlId: undefined });
export async function expireRentalOrdersSql(now = new Date()) {
  return transaction(async (unit) => {
    const rows = await unit.rows(
      "SELECT order_id FROM rental_orders WHERE auto_checkout=1 AND status='awaiting_deposit' AND reservation_status='held' AND reservation_expires_at<=?",
      [now],
    );
    for (const row of rows) {
      const order = await loadRental(unit, String(row.order_id), undefined, true);
      order.status = 'expired';
      order.reservation.status = 'expired';
      order.version++;
      await unit.execute(
        "UPDATE payment_requests SET status='void' WHERE order_id=? AND status='pending'",
        [order._sqlId],
      );
      rentalEvent(order, 'expired', 'Hết thời hạn cọc; đã giải phóng giữ hàng.');
      await saveRental(unit, order);
    }
    const overdue = await unit.rows(
      "SELECT DISTINCT l.costume_id FROM rental_orders r JOIN quotes q ON q.order_id=r.order_id AND q.is_current=1 JOIN quote_lines l ON l.quote_id=q.id WHERE r.auto_checkout=1 AND r.status='checked_out' AND q.return_date<?",
      [dayString(now)],
    );
    await auditRentalFulfillmentSql(
      unit,
      overdue.map((row) => String(row.costume_id)),
    );
    return rows.length;
  }, true);
}
export async function createRentalSql(
  by: SqlActor,
  body: any,
  value: unknown,
  existingUnit?: SqlUnit,
  createdBy: SqlActor = by,
) {
  const key = commandKey(value),
    period = rentalPeriod(body.receiveDate, body.returnDate, false);
  const input = {
    contactName: text(body.contactName, 120),
    phone: text(body.phone, 20),
    note: text(body.note, 2000, false),
    receiveDate: period.receiveDate,
    returnDate: period.returnDate,
  };
  assert(/^[+\d][\d\s.-]{7,19}$/.test(input.phone), 'Số điện thoại không hợp lệ.', 400);
  assert(Array.isArray(body.lines), 'Danh sách mẫu không hợp lệ.', 400);
  const fingerprint = digest({
    ...input,
    termsAccepted: body.termsAccepted,
    policyVersion: body.policyVersion,
    lines: body.lines.map((line: any) => ({
      costumeId: line?.costumeId,
      size: line?.size,
      quantity: line?.quantity,
    })),
  });
  return transaction(
    async (unit) => {
      await lockActor(unit, by, [6]);
      const prior = await unit.one(
        "SELECT id,creation_fingerprint FROM orders WHERE client_id=? AND service_type='rental' AND creation_key=? FOR UPDATE",
        [by.sqlId, key],
      );
      if (prior) {
        assert(prior.creation_fingerprint === fingerprint, 'Khóa gửi đã dùng cho nội dung khác.');
        return {
          replay: true,
          data: await rentalDto(unit, await loadRental(unit, String(prior.id), by), by),
        };
      }
      const policy = rentalPolicy();
      assert(
        body.termsAccepted === true && body.policyVersion === policy.version,
        'Vui lòng đọc và đồng ý điều khoản thuê hiện hành.',
        400,
      );
      const waiting = await unit.one<{ count: string }>(
        "SELECT COUNT(*) AS count FROM orders o JOIN rental_orders r ON r.order_id=o.id WHERE o.client_id=? AND r.auto_checkout=1 AND r.status='awaiting_deposit' AND r.reservation_status='held' AND r.reservation_expires_at>UTC_TIMESTAMP(3)",
        [by.sqlId],
      );
      assert(
        integer(waiting!.count) < policy.maxPending,
        `Bạn đang có ${policy.maxPending} đơn chờ cọc. Hoàn tất hoặc chờ hết hạn trước khi đặt thêm.`,
      );
      validateRentalDates(period);
      const lines = await rentalLines(unit, body.lines),
        fee = integer(
          lines.reduce((sum, line) => sum + line.unitPrice * line.quantity * period.rentalDays, 0),
          'Phí thuê',
          1,
          100_000_000_000,
        ),
        deposit = Math.ceil((fee * 30) / 100),
        now = new Date(),
        expiresAt = new Date(+now + policy.holdMinutes * 60000);
      const quote = {
        version: 1,
        pricingMode: 'daily',
        turnaroundDays: policy.turnaroundDays,
        lines,
        ...period,
        fee,
        deposit,
        depositKind: 'advance',
        depositPercent: 30,
        terms: policy.terms,
        proposedAt: now,
        acceptedAt: now,
      };
      await ensureRentalStock(unit, quote);
      const id = await unit.insert('orders', {
        service_type: 'rental',
        client_id: by.sqlId,
        creation_key: key,
        creation_fingerprint: fingerprint,
        contact_name: input.contactName,
        phone: input.phone,
        note: input.note,
        version: 0,
        created_at: now,
        updated_at: now,
      });
      await unit.execute(
        "INSERT INTO rental_orders (order_id,service_type,pricing_mode,auto_checkout,policy_version,requested_receive_date,requested_return_date,reservation_status,reservation_expires_at,status) VALUES (?,'rental','daily',1,?,?,?,'held',?,'awaiting_deposit')",
        [
          id,
          policy.version,
          dayString(period.receiveDate),
          dayString(period.returnDate),
          expiresAt,
        ],
      );
      for (const [position, line] of lines.entries())
        await unit.insert('rental_requested_items', {
          order_id: id,
          costume_id: line.costumeSqlId,
          name_snapshot: line.name,
          size: line.size,
          quantity: line.quantity,
          unit_price: line.unitPrice,
          position,
        });
      const order: any = {
        _sqlId: id,
        version: 0,
        contactName: input.contactName,
        phone: input.phone,
        note: input.note,
        status: 'awaiting_deposit',
        pricingMode: 'daily',
        autoCheckout: true,
        policyVersion: policy.version,
        reservation: { status: 'held', expiresAt },
        quote,
        quoteHistory: [],
        settlementHistory: [],
        changeHistory: [],
        returns: [],
        events: [],
      };
      rentalEvent(
        order,
        'requested',
        createdBy.sqlId === by.sqlId
          ? 'Khách đồng ý giá và điều khoản thuê. Hệ thống đã giữ hàng; vui lòng đặt cọc trong hạn.'
          : 'Nhân viên tạo đơn đặt hộ và xác nhận giá, điều khoản thuê. Hệ thống đã giữ hàng; vui lòng đặt cọc trong hạn.',
        createdBy,
      );
      await saveRental(unit, order);
      await createPaymentRequest(unit, {
        orderId: id,
        kind: 'deposit',
        amount: deposit,
        expiresAt,
        reference: 'RENT' + randomBytes(8).toString('hex').toUpperCase(),
      });
      return { replay: false, data: await rentalDto(unit, await loadRental(unit, id, by), by) };
    },
    true,
    existingUnit,
  );
}
async function returnStock(unit: SqlUnit, order: any, values: unknown) {
  assert(
    Array.isArray(values) && values.length === order.quote.lines.length,
    'Cần kiểm tra từng dòng đã giao.',
    400,
  );
  const seen = new Set<string>(),
    rows = [];
  for (const value of values) {
    const id = await unit.resolve('costumes', value?.costumeId, ['costumes']),
      size = text(value?.size, 12),
      key = id + ':' + size;
    assert(!seen.has(key), 'Dòng nhận trả trùng.', 400);
    seen.add(key);
    const original = order.quote.lines.find(
      (line: any) => line.costumeSqlId === id && line.size === size,
    );
    assert(original, 'Dòng nhận trả không thuộc đơn.', 400);
    const good = integer(value.good, 'Số lượng tốt', 0, 10000),
      damaged = integer(value.damaged, 'Số lượng hỏng', 0, 10000),
      lost = integer(value.lost, 'Số lượng mất', 0, 10000);
    assert(
      good + damaged + lost === original.quantity,
      'Tổng tốt/hỏng/mất phải đúng số lượng đã giao.',
      400,
    );
    const reduced = await unit.execute(
      "UPDATE costume_inventory SET quantity=quantity-? WHERE costume_id=? AND size=? AND `condition`='good' AND quantity>=?",
      [damaged + lost, id, size, damaged + lost],
    );
    assert(reduced > 0, 'Tồn tốt không khớp; cần đối soát kho trước khi nhận trả.');
    for (const [condition, quantity] of [
      ['damaged', damaged],
      ['retired', lost],
    ] as const)
      if (quantity)
        await unit.execute(
          'INSERT INTO costume_inventory (costume_id,size,`condition`,quantity) VALUES (?,?,?,?) ON DUPLICATE KEY UPDATE quantity=quantity+VALUES(quantity)',
          [id, size, condition, quantity],
        );
    rows.push({ costumeSqlId: id, costumeId: original.costumeId, size, good, damaged, lost });
  }
  return rows;
}
export async function rentalCommandSql(value: string, by: SqlActor, body: any, keyValue: unknown) {
  const key = commandKey(keyValue),
    action = body.action;
  const allowed: Record<string, number[]> = {
    'quote.propose': [0, 1],
    reject: [0, 1],
    'quote.accept': [6],
    withdraw: [6],
    'resources.confirm': [0, 1],
    'payment.record': [0, 1],
    'fulfillment.refund': [0, 1],
    handover: [0, 1],
    return: [0, 1],
    'settlement.propose': [0, 1],
    'settlement.accept': [6],
    'change.request': [6],
    'change.propose': [0, 1],
    'change.accept': [6],
    'change.decline': [0, 1, 6],
    'feedback.submit': [6],
  };
  for (const operation of saleRentalActions) allowed[operation].push(7);
  assert(
    typeof action === 'string' &&
      Object.prototype.hasOwnProperty.call(allowed, action) &&
      by.roles.some((role) => allowed[action].includes(role)),
    'Bạn không có quyền thực hiện thao tác này.',
    403,
  );
  return transaction(async (unit) => {
    await lockActor(unit, by, allowed[action]);
    const order = await loadRental(unit, value, by, true);
    const { expectedVersion: _ignored, ...payload } = body;
    if (
      !(await claimCommand(unit, {
        scope: 'rental',
        dedupeKey: `${order._id}:${by._id}:${key}`,
        fingerprint: digest(payload),
        actorId: by.sqlId,
        orderId: order._sqlId,
        action,
      }))
    )
      return rentalDto(unit, order, by);
    await advanceVersion(unit, order._sqlId, body.expectedVersion);
    order.version++;
    if (
      order.autoCheckout &&
      [
        'change.request',
        'change.propose',
        'change.accept',
        'quote.propose',
        'quote.accept',
        'reject',
      ].includes(action)
    )
      throw new SqlProblem(
        409,
        rentalPaid(order)
          ? 'Đã ghi nhận cọc: không được hủy hoặc thay đổi mẫu, size, số lượng, ngày thuê hay gia hạn.'
          : 'Đơn thuê tự động không dùng báo giá hoặc đổi đơn. Hãy rút đơn chưa cọc và đặt lại.',
      );
    const quote = order.quote,
      now = new Date();
    if (
      order.autoCheckout &&
      order.status === 'awaiting_deposit' &&
      +new Date(order.reservation?.expiresAt) <= +now
    ) {
      order.status = 'expired';
      order.reservation.status = 'expired';
      assert(['payment.record', 'fulfillment.refund'].includes(action), 'Đơn đã hết hạn giữ hàng.');
    }
    switch (action) {
      case 'quote.propose': {
        assert(
          ['requested', 'quoting'].includes(order.status),
          'Không thể thay báo giá đã được đồng ý.',
        );
        const daily = order.pricingMode === 'daily',
          lines = await rentalLines(unit, body.lines, true, daily),
          period = rentalPeriod(body.receiveDate, body.returnDate),
          fee = integer(
            lines.reduce(
              (sum, line) => sum + line.unitPrice * line.quantity * (daily ? period.rentalDays : 1),
              0,
            ),
          ),
          deposit = integer(body.deposit);
        assert(
          Array.isArray(body.terms) && body.terms.length > 0 && body.terms.length <= 20,
          'Cần điều khoản thuê và cọc.',
          400,
        );
        if (quote) order.quoteHistory.push(quote);
        order.quote = {
          version: (quote?.version || 0) + 1,
          lines,
          ...period,
          pricingMode: daily ? 'daily' : 'period',
          fee,
          deposit,
          terms: body.terms.map((term: unknown) => text(term, 1000)),
          proposedAt: now,
        };
        order.status = 'quoting';
        break;
      }
      case 'reject':
        assert(
          ['requested', 'quoting'].includes(order.status),
          'Chỉ từ chối yêu cầu chưa đồng ý báo giá.',
        );
        order.status = 'rejected';
        rentalEvent(order, action, text(body.note, 1000), by);
        break;
      case 'quote.accept':
        assert(
          order.status === 'quoting' && quote?.version === body.quoteVersion,
          'Báo giá không còn là phiên bản hiện tại.',
        );
        assert(
          dayString(quote.receiveDate) >= dayString(now),
          'Ngày nhận trong báo giá đã qua; cần báo giá mới.',
        );
        quote.acceptedAt = now;
        order.status = quote.deposit ? 'awaiting_deposit' : 'ready_to_confirm';
        break;
      case 'withdraw':
        assert(
          order.autoCheckout
            ? !rentalPaid(order) && order.status === 'awaiting_deposit'
            : ['requested', 'quoting'].includes(order.status) && !quote?.acceptedAt,
          'Chỉ rút đơn khi chưa ghi nhận cọc/thanh toán.',
        );
        order.change = {
          kind: 'cancel',
          status: 'applied',
          finalFee: 0,
          terms: [],
          note: 'Khách rút yêu cầu trước khi đồng ý báo giá.',
          at: now,
          acceptedAt: now,
        };
        order.status = 'cancelled';
        if (order.autoCheckout) order.reservation.status = 'released';
        break;
      case 'fulfillment.refund':
        assert(
          order.autoCheckout &&
            !order.checkedOutAt &&
            ['awaiting_deposit', 'expired', 'payment_review', 'confirmed'].includes(order.status),
          'Chỉ xử lý không thể giao trước khi bàn giao.',
        );
        order.reservationIssue = text(body.note, 1000);
        order.change = {
          kind: 'cancel',
          status: 'applied',
          finalFee: 0,
          terms: [],
          note: 'Studio không thể giao hàng: ' + order.reservationIssue,
          at: now,
          acceptedAt: now,
        };
        order.status = 'cancelled';
        order.reservation.status = 'released';
        break;
      case 'resources.confirm':
        assert(
          order.status === 'ready_to_confirm' &&
            quote?.acceptedAt &&
            netRental(order) >= quote.deposit &&
            !['requested', 'proposed'].includes(order.change?.status),
          'Cần đồng ý báo giá và đủ cọc trước khi giữ hàng.',
        );
        assert(
          dayString(quote.receiveDate) >= dayString(now),
          'Ngày nhận đã qua; cần thỏa thuận lại.',
        );
        await ensureRentalStock(unit, quote, order._sqlId);
        order.status = 'confirmed';
        order.reservationIssue = undefined;
        break;
      case 'payment.record': {
        assert(
          quote?.acceptedAt &&
            !['requested', 'quoting', 'rejected', 'completed'].includes(order.status),
          'Chưa thể ghi nhận tiền.',
        );
        const kind = body.kind,
          amount = integer(body.amount, 'Số tiền', 1, 100_000_000_000),
          method = body.method,
          before = netRental(order),
          target = rentalPayable(order),
          reference = text(body.reference, 160, false);
        assert(
          ['deposit', 'balance', 'refund'].includes(kind) &&
            ['cash', 'bank_transfer', 'other'].includes(method),
          'Loại giao dịch/phương thức không hợp lệ.',
          400,
        );
        if (kind === 'refund')
          assert(
            (['cancelled', 'expired', 'payment_review'].includes(order.status) ||
              order.settlement?.acceptedAt ||
              (order.autoCheckout && !order.returnedAt && before > target)) &&
              amount <= before - target,
            'Chỉ hoàn số dư sau khi khách đồng ý đối soát/hủy.',
          );
        else {
          const balance = order.paymentRequests.find(
            (p: any) => p.kind === 'balance' && p.status === 'pending',
          );
          assert(
            !balance &&
              !order.reservationIssue?.startsWith('Thanh toán phần còn lại cần đối soát: '),
            'Khoản tiền thuê còn lại được ghi nhận qua SePay hoặc màn đối soát.',
          );
          assert(
            !order.returnedAt || order.settlement?.acceptedAt,
            'Cần khách đồng ý đối soát trước khi thu phát sinh.',
          );
          assert(amount <= target - before, 'Khoản thu vượt số còn phải thu.');
          if (kind === 'deposit')
            assert(
              order.status === 'awaiting_deposit' && amount <= quote.deposit - before,
              'Khoản cọc vượt số cọc còn thiếu.',
            );
          assert(
            !(
              order.autoCheckout &&
              method === 'bank_transfer' &&
              order.paymentRequests.some((p: any) => p.kind === 'deposit')
            ),
            'Khoản thu chuyển khoản của đơn tự động phải ghi nhận qua SePay hoặc màn đối soát giao dịch ngân hàng, tránh thu trùng.',
          );
        }
        assert(
          !reference ||
            !order.payments.some((p: any) => p.kind === kind && p.reference === reference),
          'Giao dịch này đã được ghi nhận.',
        );
        const posted = await postPayment(unit, {
          orderId: order._sqlId,
          kind,
          amount,
          method,
          reference,
          source: 'manual',
          recordedBy: by.sqlId,
          receivedAt: now,
        });
        order.payments.push({ _id: posted.id, kind, amount, method, reference, at: now });
        if (kind !== 'refund') order.paymentLockedAt = order.paymentLockedAt || now;
        if (order.status === 'awaiting_deposit' && netRental(order) >= quote.deposit)
          order.status = 'ready_to_confirm';
        complete(order);
        break;
      }
      case 'handover': {
        assert(
          order.status === 'confirmed' && !['requested', 'proposed'].includes(order.change?.status),
          'Đơn chưa sẵn sàng giao hoặc đang xử lý thay đổi.',
        );
        if (order.autoCheckout) {
          const policy = rentalPolicy(),
            shifted = new Date(+now + 7 * 3600000);
          assert(
            shifted.getUTCHours() >= policy.openHour &&
              shifted.getUTCHours() < policy.closeHour &&
              !policy.closedWeekdays.includes(shifted.getUTCDay()),
            'Chỉ giao trong khung giờ studio phục vụ.',
          );
        }
        assert(
          dayString(quote.receiveDate) <= dayString(now) &&
            dayString(quote.returnDate) >= dayString(now),
          'Chỉ giao trong kỳ thuê đã chốt.',
        );
        assert(
          netRental(order) === rentalCharge(quote),
          quote.depositKind === 'advance'
            ? 'Cần thanh toán đủ tiền thuê trước khi giao.'
            : 'Cần đủ phí thuê và cọc trước khi giao.',
        );
        await ensureRentalStock(unit, quote, order._sqlId);
        order.status = 'checked_out';
        order.checkedOutAt = now;
        break;
      }
      case 'return':
        assert(order.status === 'checked_out', 'Chỉ nhận trả hàng đã giao.');
        order.returns = await returnStock(unit, order, body.lines);
        if (order.change && ['requested', 'proposed'].includes(order.change.status)) {
          order.change.status = 'declined';
          order.changeHistory.push(archive(order.change));
        }
        order.status = 'returned';
        order.returnedAt = now;
        break;
      case 'settlement.propose': {
        assert(
          order.status === 'returned' && !order.settlement?.acceptedAt,
          'Chỉ đối soát đơn đã nhận trả và chưa chốt.',
        );
        assert(
          Array.isArray(body.charges) && body.charges.length <= 30,
          'Phụ phí không hợp lệ.',
          400,
        );
        const charges = body.charges.map((c: any) => ({
          label: text(c.label, 200),
          amount: integer(c.amount),
        }));
        if (order.settlement?.proposedAt) order.settlementHistory.push(order.settlement);
        order.settlement = {
          version: (order.settlement?.version || 0) + 1,
          charges,
          total: integer(quote.fee + charges.reduce((s: number, c: any) => s + c.amount, 0)),
          note: text(body.note, 2000),
          proposedAt: now,
        };
        break;
      }
      case 'settlement.accept':
        assert(
          order.status === 'returned' &&
            order.settlement?.proposedAt &&
            !order.settlement.acceptedAt &&
            order.settlement.version === body.settlementVersion,
          'Đề xuất đối soát đã thay đổi.',
        );
        order.settlement.acceptedAt = now;
        complete(order);
        break;
      case 'change.request': {
        assert(
          ['awaiting_deposit', 'ready_to_confirm', 'confirmed', 'checked_out'].includes(
            order.status,
          ) && !['requested', 'proposed'].includes(order.change?.status),
          'Không thể mở yêu cầu thay đổi.',
        );
        assert(
          (body.kind === 'extend' && ['confirmed', 'checked_out'].includes(order.status)) ||
            (body.kind === 'cancel' &&
              ['awaiting_deposit', 'ready_to_confirm', 'confirmed'].includes(order.status)),
          'Không hủy hàng đã giao.',
          400,
        );
        const period =
          body.kind === 'extend'
            ? rentalPeriod(
                dayString(Math.max(+quote.receiveDate, +calendarDay(now))),
                body.returnDate,
              )
            : null;
        if (period)
          assert(
            period.returnDate > quote.returnDate,
            'Ngày gia hạn phải sau ngày trả hiện tại.',
            400,
          );
        if (order.change) order.changeHistory.push(order.change);
        order.change = {
          kind: body.kind,
          status: 'requested',
          note: text(body.note, 1000),
          returnDate: period?.returnDate,
          at: now,
        };
        break;
      }
      case 'change.propose': {
        assert(
          order.change && ['requested', 'proposed'].includes(order.change.status),
          'Chưa có yêu cầu thay đổi.',
        );
        if (order.change.status === 'proposed') order.changeHistory.push(archive(order.change));
        order.change.finalFee =
          quote.pricingMode === 'daily' && order.change.kind === 'extend'
            ? integer(
                quote.lines.reduce(
                  (sum: number, line: any) => sum + line.unitPrice * line.quantity,
                  0,
                ) *
                  rentalPeriod(
                    dayString(quote.receiveDate),
                    dayString(order.change.returnDate),
                    false,
                  ).rentalDays,
              )
            : integer(body.finalFee);
        assert(
          order.change.kind === 'cancel'
            ? order.change.finalFee <= quote.fee
            : order.change.finalFee >= quote.fee,
          'Giá cuối không phù hợp loại thay đổi.',
        );
        assert(
          Array.isArray(body.terms) && body.terms.length >= 1 && body.terms.length <= 20,
          'Cần điều khoản thay đổi.',
          400,
        );
        order.change.terms = body.terms.map((term: unknown) => text(term, 1000));
        order.change.status = 'proposed';
        break;
      }
      case 'change.accept': {
        assert(
          order.change?.status === 'proposed' && String(order.change._id) === body.changeId,
          'Đề xuất thay đổi đã thay đổi.',
        );
        if (order.change.kind === 'extend') {
          const period = rentalPeriod(
              dayString(quote.receiveDate),
              dayString(order.change.returnDate),
              false,
            ),
            nextFee =
              quote.pricingMode === 'daily'
                ? integer(
                    quote.lines.reduce(
                      (s: number, line: any) => s + line.unitPrice * line.quantity,
                      0,
                    ) * period.rentalDays,
                  )
                : order.change.finalFee;
          assert(
            quote.pricingMode !== 'daily' || nextFee === order.change.finalFee,
            'Giá gia hạn đã thay đổi; cần đề xuất mới.',
          );
          assert(period.returnDate >= calendarDay(now), 'Ngày gia hạn không hợp lệ.');
          const next = {
            ...quote,
            _sqlId: undefined,
            version: quote.version + 1,
            returnDate: period.returnDate,
            fee: nextFee,
            ...(quote.pricingMode === 'daily' ? { rentalDays: period.rentalDays } : {}),
            terms: [...quote.terms, ...order.change.terms],
            acceptedAt: now,
            proposedAt: order.change.at,
          };
          await ensureRentalStock(unit, next, order._sqlId);
          order.quoteHistory.push(quote);
          order.quote = next;
        } else {
          assert(
            ['awaiting_deposit', 'ready_to_confirm', 'confirmed'].includes(order.status),
            'Không hủy hàng đã giao.',
          );
          order.status = 'cancelled';
        }
        order.change.status = 'applied';
        order.change.acceptedAt = now;
        break;
      }
      case 'change.decline':
        assert(
          order.change && ['requested', 'proposed'].includes(order.change.status),
          'Không có đề xuất đang mở.',
        );
        order.change.status = 'declined';
        break;
      case 'feedback.submit':
        assert(
          order.status === 'completed' && !order.feedback?.at,
          'Chỉ đánh giá một lần sau hoàn tất.',
        );
        order.feedback = {
          rating: integer(body.rating, 'Điểm đánh giá', 1, 5),
          comment: text(body.comment, 2000, false),
          at: now,
        };
        break;
    }
    if (order.autoCheckout || order.pricingMode === 'daily') await confirmRentalOrder(unit, order);
    rentalEvent(
      order,
      action,
      {
        'quote.propose': 'Studio gửi báo giá thuê.',
        reject: 'Studio từ chối yêu cầu.',
        'quote.accept': 'Khách đồng ý báo giá.',
        withdraw: 'Khách rút yêu cầu thuê trước khi đồng ý báo giá.',
        'resources.confirm': 'Studio xác nhận giữ hàng.',
        'payment.record': 'Đã ghi nhận giao dịch.',
        'fulfillment.refund': 'Studio xác nhận không thể giao hàng; xử lý hoàn tiền.',
        handover: 'Studio đã giao hàng.',
        return: 'Studio đã kiểm tra và nhận trả hàng.',
        'settlement.propose': 'Studio gửi đối soát phí thuê/phát sinh.',
        'settlement.accept': 'Khách đồng ý đối soát.',
        'change.request': 'Khách yêu cầu thay đổi.',
        'change.propose': 'Studio gửi đề xuất thay đổi.',
        'change.accept': 'Khách đồng ý thay đổi.',
        'change.decline': 'Đã đóng yêu cầu thay đổi.',
        'feedback.submit': 'Khách gửi đánh giá.',
      }[action] || 'Đã cập nhật đơn thuê.',
      by,
    );
    if (['cancelled', 'expired'].includes(order.status))
      await unit.execute(
        "UPDATE payment_requests SET status='void' WHERE order_id=? AND status='pending'",
        [order._sqlId],
      );
    await saveRental(unit, order);
    if (action === 'return')
      await auditRentalFulfillmentSql(
        unit,
        order.quote.lines.map((line: any) => line.costumeSqlId),
      );
    return rentalDto(unit, await loadRental(unit, order._sqlId, by), by);
  }, true);
}
export function rentalRoutes() {
  const router = Router();
  router.use(requireClientPortal, sqlProtect, roles(0, 1, 6, 7));
  router.get(
    '/',
    handle(async (req, res) => {
      const by = actor(req),
        page = integer(req.query.page ?? 1, 'Trang', 1, 100000),
        limit = integer(req.query.limit ?? 20, 'Số dòng', 1, 100),
        view = req.query.view ?? '';
      assert(
        typeof view === 'string' && (!view || !!rentalViewStatuses(view)),
        'Bộ lọc trạng thái không hợp lệ.',
        400,
      );
      await expireRentalOrdersSql();
      await readSql(async (unit) => {
        const status = view ? rentalViewStatuses(view) : undefined,
          clauses = ["o.service_type='rental'"],
          params: unknown[] = [];
        if (!manager(by)) {
          clauses.push('o.client_id=?');
          params.push(by.sqlId);
        }
        if (status) {
          clauses.push(`r.status IN (${status.map(() => '?').join(',')})`);
          params.push(...status);
        }
        const where = clauses.join(' AND '),
          count = await unit.one<{ total: string }>(
            `SELECT COUNT(*) AS total FROM orders o JOIN rental_orders r ON r.order_id=o.id WHERE ${where}`,
            params,
          ),
          rows = await unit.rows(
            `SELECT o.id FROM orders o JOIN rental_orders r ON r.order_id=o.id WHERE ${where} ORDER BY o.updated_at DESC,o.id DESC LIMIT ${limit} OFFSET ${(page - 1) * limit}`,
            params,
          ),
          data = [];
        for (const row of rows) {
          const order = await loadRental(unit, String(row.id), by),
            dto = await rentalDto(unit, order, by),
            first = (order.quote?.lines || order.requestedLines)[0],
            image = first
              ? await unit.one('SELECT image_url FROM costumes WHERE id=?', [first.costumeSqlId])
              : null;
          data.push({ ...dto, thumbnailUrl: image?.image_url || undefined });
        }
        sendResponse(res, 200, true, 'OK', data, { total: integer(count!.total), page, limit });
      });
    }),
  );
  router.post(
    '/',
    roles(6),
    handle(async (req, res) => {
      const result = await createRentalSql(actor(req), req.body, req.get('Idempotency-Key'));
      sendResponse(res, result.replay ? 200 : 201, true, 'Đã nhận yêu cầu thuê.', result.data);
    }),
  );
  router.get(
    '/:id',
    handle(async (req, res) => {
      await expireRentalOrdersSql();
      const by = actor(req);
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) =>
          rentalDto(unit, await loadRental(unit, String(req.params.id), by), by),
        ),
      );
    }),
  );
  router.post(
    '/:id/actions',
    handle(async (req, res) => {
      sendResponse(
        res,
        200,
        true,
        'Đã cập nhật đơn thuê.',
        await rentalCommandSql(
          String(req.params.id),
          actor(req),
          req.body,
          req.get('Idempotency-Key'),
        ),
      );
    }),
  );
  return router;
}
