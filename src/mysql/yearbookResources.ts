import { integer, SqlProblem, type SqlUnit } from './database';
import { text, vietnamDate } from './catalog';
import type { SqlActor } from './http';
import { defaultSuperadminUser, yearbookClass } from './yearbookRoster';
import { type YearbookRow, yearbookEvent, yearbookQuote } from './yearbookStore';
import { enqueueOrderStateEmail } from './email';

const HOUR = 3600000;
export function yearbookSchedule(input: any, future = true) {
  if (!input || typeof input !== 'object')
    throw new SqlProblem(400, 'Cần ngày, giờ và địa điểm chụp hợp lệ.');
  if (!Number.isFinite(+new Date(input.shootDate)))
    throw new SqlProblem(400, 'Ngày chụp không hợp lệ.');
  const day =
    typeof input.shootDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(input.shootDate)
      ? input.shootDate
      : vietnamDate(new Date(input.shootDate));
  const times = [input.startTime, input.endTime];
  if (times.some((value) => typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)))
    throw new SqlProblem(400, 'Giờ chụp phải theo định dạng HH:mm.');
  const start = new Date(`${day}T${input.startTime}:00+07:00`),
    end = new Date(`${day}T${input.endTime}:00+07:00`);
  if (
    !Number.isFinite(+start) ||
    !Number.isFinite(+end) ||
    end <= start ||
    (future && day < vietnamDate(new Date()))
  )
    throw new SqlProblem(400, 'Khoảng giờ hoặc ngày chụp không hợp lệ.');
  return {
    shootDate: day,
    startTime: input.startTime as string,
    endTime: input.endTime as string,
    location: text(input.location, 300),
    start,
    end,
  };
}
export async function yearbookCrewAvailable(
  unit: SqlUnit,
  users: string[],
  start: Date,
  end: Date,
  orderId: string,
) {
  if (!users.length || users.length > 10 || new Set(users).size !== users.length)
    throw new SqlProblem(400, 'Chọn từ 1 đến 10 thợ hợp lệ, không trùng nhau.');
  for (const id of users) {
    if (!(await unit.one('SELECT id FROM users WHERE id=? AND role_id=3 AND is_active=1', [id])))
      throw new SqlProblem(409, 'Một thợ không còn hoạt động.');
    const windowStart = new Date(+start - HOUR),
      windowEnd = new Date(+end + HOUR);
    const schedule = await unit.one(
      "SELECT s.id FROM schedules s JOIN schedule_crew c ON c.schedule_id=s.id WHERE c.user_id=? AND (s.order_id IS NULL OR s.order_id<>?) AND s.status IN ('pending','confirmed','completed') AND ((s.start_at<? AND s.end_at>?) OR ((s.start_at IS NULL OR s.end_at IS NULL) AND s.shoot_date BETWEEN ? AND ?)) LIMIT 1",
      [id, orderId, windowEnd, windowStart, vietnamDate(start), vietnamDate(end)],
    );
    const block = await unit.one(
      'SELECT id FROM photographer_unavailability WHERE photographer_id=? AND start_at<? AND end_at>? LIMIT 1',
      [id, end, start],
    );
    const packageHold = await unit.one(
      "SELECT id FROM order_crew WHERE user_id=? AND order_id<>? AND phase='package_hold' AND status='held' AND expires_at>UTC_TIMESTAMP(3) AND start_at<? AND end_at>? LIMIT 1",
      [id, orderId, windowEnd, windowStart],
    );
    const concept = await unit.one(
      "SELECT c.order_id FROM concept_orders c JOIN order_crew r ON r.order_id=c.order_id AND r.phase='assigned' AND r.role='photographer' WHERE r.user_id=? AND c.order_id<>? AND (c.status='confirmed' OR (c.status='awaiting_deposit' AND c.reservation_status='held' AND c.reservation_expires_at>UTC_TIMESTAMP(3))) AND c.start_at<? AND c.end_at>? LIMIT 1",
      [id, orderId, windowEnd, windowStart],
    );
    if (schedule || block || packageHold || concept)
      throw new SqlProblem(
        409,
        'Thợ đã có lịch hoặc giữ chỗ trong khung giờ này (gồm đệm 60 phút).',
      );
  }
}
export async function resolveYearbookTeam(unit: SqlUnit, input: any) {
  if (!Array.isArray(input) || !input.length || input.length > 10)
    throw new SqlProblem(400, 'Chọn từ 1 đến 10 thợ, người đầu tiên là thợ chính.');
  const ids = await Promise.all(input.map((value) => unit.resolve('users', value, ['users'])));
  if (new Set(ids).size !== ids.length)
    throw new SqlProblem(400, 'Không được phân công trùng thợ.');
  return ids;
}
export async function saveYearbookCrew(
  unit: SqlUnit,
  row: YearbookRow,
  ids: string[],
  phase = 'assigned',
  status: string | null = null,
  start?: Date,
  end?: Date,
  expires?: Date,
) {
  await unit.execute('DELETE FROM order_crew WHERE order_id=? AND phase=?', [row.id, phase]);
  for (const [index, id] of ids.entries())
    await unit.insert('order_crew', {
      order_id: row.id,
      user_id: id,
      role: phase === 'package_hold' ? 'photographer' : index === 0 ? 'lead' : 'support',
      phase,
      status,
      start_at: start || null,
      end_at: end || null,
      expires_at: expires || null,
    });
}
export async function parseYearbookCostumes(
  unit: SqlUnit,
  row: YearbookRow,
  input: any,
  shootDate: string,
) {
  if (!Array.isArray(input) || input.length > 100)
    throw new SqlProblem(400, 'Danh sách trang phục không hợp lệ.');
  const allowed = await Promise.all(
      (row.packageSnapshot.costumeIds || []).map((id: string) =>
        unit.resolve('costume_types', id, ['costumetypes']),
      ),
    ),
    seen = new Set<string>(),
    result = [];
  for (const value of input) {
    const id = await unit.resolve('costumes', value?.costumeId, ['costumes']),
      size = text(value?.size, 20),
      quantity = integer(value?.quantity, 'Số lượng', 1, 10000);
    if (
      !Number.isFinite(+new Date(value.receiveDate)) ||
      !Number.isFinite(+new Date(value.returnDate))
    )
      throw new SqlProblem(400, 'Ngày nhận/trả trang phục không hợp lệ.');
    const receive = vietnamDate(new Date(value.receiveDate)),
      returned = vietnamDate(new Date(value.returnDate)),
      key = id + ':' + size;
    if (
      seen.has(key) ||
      receive > shootDate ||
      returned < shootDate ||
      receive > returned ||
      +new Date(returned) - +new Date(receive) > 365 * 86400000
    )
      throw new SqlProblem(
        400,
        'Ngày giữ trang phục phải bao gồm ngày chụp và không trùng mẫu/size.',
      );
    seen.add(key);
    const costume = await unit.one('SELECT costume_type_id FROM costumes WHERE id=?', [id]);
    if (!costume || !allowed.includes(String(costume.costume_type_id)))
      throw new SqlProblem(400, 'Trang phục không thuộc loại đi kèm gói.');
    result.push({ costumeId: id, size, quantity, receiveDate: receive, returnDate: returned });
  }
  return result;
}
export async function yearbookCostumesAvailable(
  unit: SqlUnit,
  row: YearbookRow,
  items: Record<string, any>[],
) {
  for (const item of items) {
    const good = Number(
      (await unit.one(
        "SELECT COALESCE(SUM(quantity),0) AS quantity FROM costume_inventory WHERE costume_id=? AND size=? AND `condition`='good'",
        [item.costumeId, item.size],
      ))!.quantity,
    );
    const legacy = await unit.one(
      "SELECT s.id FROM schedules s JOIN schedule_costumes c ON c.schedule_id=s.id WHERE c.costume_id=? AND (s.order_id IS NULL OR s.order_id<>?) AND s.status IN ('pending','confirmed','completed') AND s.shoot_date BETWEEN ? AND ? AND NOT EXISTS(SELECT 1 FROM costume_reservations r WHERE r.schedule_id=s.id AND r.costume_id=c.costume_id) LIMIT 1",
      [item.costumeId, row.id, item.receiveDate, item.returnDate],
    );
    if (legacy)
      throw new SqlProblem(
        409,
        'Lịch cũ chưa đối soát size trang phục; cần xử lý trước khi giữ thêm.',
      );
    const holds = await unit.rows(
      "SELECT r.* FROM costume_reservations r WHERE r.costume_id=? AND r.size=? AND (r.order_id IS NULL OR r.order_id<>?) AND r.receive_date<=? AND r.return_date>=? AND (r.status IN ('approved','confirmed') OR (r.status IN ('temporary','held') AND r.expires_at>UTC_TIMESTAMP(3))) AND NOT(r.phase='workflow' AND EXISTS(SELECT 1 FROM costume_reservations p WHERE p.order_id=r.order_id AND p.phase='schedule' AND p.costume_id=r.costume_id AND p.size=r.size AND p.receive_date=r.receive_date AND p.return_date=r.return_date AND p.quantity=r.quantity AND p.status='confirmed'))",
      [item.costumeId, item.size, row.id, item.returnDate, item.receiveDate],
    );
    for (
      let day = +new Date(item.receiveDate);
      day <= +new Date(item.returnDate);
      day += 86400000
    ) {
      const date = new Date(day).toISOString().slice(0, 10),
        used = holds
          .filter((hold) => hold.receive_date <= date && hold.return_date >= date)
          .reduce((sum, hold) => sum + hold.quantity, 0);
      if (used + item.quantity > good)
        throw new SqlProblem(409, `Không đủ trang phục size ${item.size} trong thời gian đã chọn.`);
    }
  }
}
export async function updateYearbookSchedule(
  unit: SqlUnit,
  row: YearbookRow,
  schedule: ReturnType<typeof yearbookSchedule>,
  ids: string[],
  costumes: Record<string, any>[],
  user?: SqlActor,
) {
  await yearbookCrewAvailable(unit, ids, schedule.start, schedule.end, row.id);
  await yearbookCostumesAvailable(unit, row, costumes);
  const classId = await yearbookClass(unit, row),
    existing = await unit.one('SELECT * FROM schedules WHERE order_id=? FOR UPDATE', [row.id]);
  if (existing && !['pending', 'confirmed'].includes(existing.status))
    throw new SqlProblem(409, 'Lịch đã kết thúc hoặc hủy; không thể thay đổi tài nguyên.');
  const data = {
    class_id: classId,
    yearbook_package_id: row.package_id,
    shoot_date: schedule.shootDate,
    start_at: schedule.start,
    end_at: schedule.end,
    legacy_start_time: schedule.startTime,
    legacy_end_time: schedule.endTime,
    location: schedule.location,
    status: 'confirmed',
    updated_at: new Date(),
  };
  const superadmin = user?.sqlId ? null : await defaultSuperadminUser(unit);
  const scheduleId =
    existing?.id ||
    (await unit.insert('schedules', {
      order_id: row.id,
      ...data,
      booked_by: user?.sqlId || superadmin?.id || null,
      notes: row.note || '',
      created_at: new Date(),
    }));
  if (existing) await unit.update('schedules', 'id', scheduleId, data);
  await unit.execute('DELETE FROM schedule_crew WHERE schedule_id=?', [scheduleId]);
  for (const [index, id] of ids.entries())
    await unit.execute('INSERT INTO schedule_crew(schedule_id,user_id,role) VALUES (?,?,?)', [
      scheduleId,
      id,
      index === 0 ? 'lead' : 'support',
    ]);
  await saveYearbookCrew(unit, row, ids, 'assigned');
  await saveYearbookCrew(unit, row, ids, 'resource', 'confirmed', schedule.start, schedule.end);
  await unit.execute(
    "UPDATE order_crew SET status='confirmed' WHERE order_id=? AND phase='package_hold' AND status='held'",
    [row.id],
  );
  await unit.execute(
    "UPDATE costume_reservations SET status='transferred',released_at=UTC_TIMESTAMP(3) WHERE order_id=? AND phase='intake' AND status IN ('temporary','approved')",
    [row.id],
  );
  await unit.execute(
    "DELETE FROM costume_reservations WHERE order_id=? AND phase IN ('workflow','schedule')",
    [row.id],
  );
  await unit.execute('DELETE FROM schedule_costumes WHERE schedule_id=?', [scheduleId]);
  for (const item of costumes) {
    await unit.insert('costume_reservations', {
      order_id: row.id,
      schedule_id: scheduleId,
      costume_id: item.costumeId,
      size: item.size,
      quantity: item.quantity,
      receive_date: item.receiveDate,
      return_date: item.returnDate,
      phase: 'workflow',
      status: 'confirmed',
    });
  }
  for (const costumeId of new Set(costumes.map((item) => item.costumeId)))
    await unit.execute('INSERT INTO schedule_costumes(schedule_id,costume_id) VALUES (?,?)', [
      scheduleId,
      costumeId,
    ]);
  await unit.update('yearbook_orders', 'order_id', row.id, {
    lifecycle: 'confirmed',
    package_reservation_status: row.package_reservation_status ? 'confirmed' : null,
    member_entry_opened: false,
    member_entry_closed_at: new Date(),
  });
  row.lifecycle = 'confirmed';
  if (row.package_reservation_status) row.package_reservation_status = 'confirmed';
  await yearbookEvent(
    unit,
    row,
    'resources.confirm',
    'Studio đã chốt lịch và ekip, chuẩn bị trang phục cho buổi chụp.',
    'client',
    user,
  );
  if (!existing || existing.status === 'pending')
    await enqueueOrderStateEmail(unit, row.id, 'schedule_confirmed');
  return scheduleId;
}
export async function confirmYearbookOrder(unit: SqlUnit, orderId: string, user?: SqlActor) {
  const row = await unit.one(
    'SELECT o.*,y.* FROM orders o JOIN yearbook_orders y ON y.order_id=o.id WHERE o.id=? FOR UPDATE',
    [orderId],
  );
  if (!row) throw new SqlProblem(404, 'Không tìm thấy đơn kỉ yếu.');
  const { current: quote } = await yearbookQuote(unit, row.id);
  if (!quote?.acceptedAt) throw new SqlProblem(409, 'Chưa có báo giá được khách đồng ý.');
  const paid = Number(
    (await unit.one(
      "SELECT COALESCE(SUM(CASE WHEN kind='refund' THEN -amount ELSE amount END),0) AS net FROM payments WHERE order_id=?",
      [row.id],
    ))!.net,
  );
  if (paid < quote.depositRequired)
    throw new SqlProblem(409, 'Chưa đủ tiền cọc để chốt tài nguyên.');
  row.packageSnapshot =
    typeof row.package_snapshot === 'string'
      ? JSON.parse(row.package_snapshot)
      : row.package_snapshot;
  if (await unit.one('SELECT id FROM schedules WHERE order_id=?', [row.id])) {
    await yearbookClass(unit, row);
    return;
  }
  if (!row.agreement_snapshot) return;
  if (
    row.package_reservation_status !== 'held' ||
    !row.package_reservation_expires_at ||
    +new Date(row.package_reservation_expires_at) <= Date.now()
  )
    throw new SqlProblem(409, 'Đã hết hạn giữ lịch tạm.');
  const ids = (
    await unit.rows(
      "SELECT user_id FROM order_crew WHERE order_id=? AND phase='assigned' ORDER BY CASE role WHEN 'lead' THEN 0 ELSE 1 END,id",
      [row.id],
    )
  ).map((item) => String(item.user_id));
  await updateYearbookSchedule(unit, row, yearbookSchedule(quote.proposedSchedule), ids, [], user);
}
