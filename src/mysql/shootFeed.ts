import { Router } from 'express';
import { readSql, readJson, integer, SqlProblem, externalAliases, type SqlUnit } from './database';
import { sqlProtect } from './accounts';
import { actor, roles, handle, type SqlActor } from './http';
import { yearbookStageSql } from './yearbookStore';
import { sendResponse } from '../utils/response';

export const conceptShootStageSql = `CASE WHEN c.status IN ('cancelled','expired') THEN 'cancelled' WHEN c.status='completed' THEN 'completed' WHEN c.status='shot' THEN 'editing' WHEN c.status='confirmed' THEN CASE WHEN UTC_TIMESTAMP(3)<c.start_at THEN 'confirmed' WHEN UTC_TIMESTAMP(3)<c.end_at THEN 'active' ELSE 'editing' END ELSE 'awaiting_confirmation' END`;
export const shootStageSql = `CASE WHEN o.service_type='yearbook' THEN ${yearbookStageSql()} ELSE ${conceptShootStageSql} END`;
const stages = [
  'pending',
  'awaiting_confirmation',
  'confirmed',
  'active',
  'editing',
  'delivered',
  'completed',
  'cancelled',
  'rejected',
];
export async function shootRows(
  unit: SqlUnit,
  user: SqlActor,
  service = '',
  personal = false,
  stage = '',
  page = 1,
  limit = 20,
  range?: { start: Date; end: Date },
) {
  if (!['', 'concept', 'yearbook'].includes(service) || (stage && !stages.includes(stage)))
    throw new SqlProblem(400, 'Bộ lọc đơn chụp không hợp lệ.');
  const where = ["o.service_type IN ('yearbook','concept')"],
    values: unknown[] = [];
  if (service) {
    where.push('o.service_type=?');
    values.push(service);
  }
  if (personal || !user.roles.some((role) => role === 0 || role === 1 || role === 7)) {
    where.push(
      "EXISTS(SELECT 1 FROM order_crew crew WHERE crew.order_id=o.id AND crew.user_id=? AND crew.phase IN ('assigned','resource'))",
    );
    values.push(user.sqlId);
  }
  if (stage) {
    where.push('(' + shootStageSql + ')=?');
    values.push(stage);
  }
  const completed =
    "(SELECT MAX(e.occurred_at) FROM order_events e WHERE e.order_id=o.id AND ((o.service_type='yearbook' AND e.action='workflow.completed') OR (o.service_type='concept' AND e.action='album.accept')))";
  if (range) {
    where.push(
      `((COALESCE(c.start_at, s.start_at, y.requested_start_at)>=? AND COALESCE(c.start_at,s.start_at,y.requested_start_at)<?) OR (${completed}>=? AND ${completed}<?))`,
    );
    values.push(range.start, range.end, range.start, range.end);
  }
  const from = `FROM orders o LEFT JOIN yearbook_orders y ON y.order_id=o.id LEFT JOIN concept_orders c ON c.order_id=o.id LEFT JOIN schedules s ON s.order_id=o.id LEFT JOIN albums a ON a.order_id=o.id LEFT JOIN quotes q ON q.order_id=o.id AND q.is_current=1 WHERE ${where.join(' AND ')}`;
  const total = Number((await unit.one('SELECT COUNT(*) AS count ' + from, values))!.count);
  const rows = await unit.rows(
    `SELECT o.id,o.service_type,o.version,o.contact_name,o.phone,o.updated_at,o.created_at,y.class_name,y.school,y.package_snapshot,y.intake_status,y.lifecycle,y.progress_status,y.package_reservation_status,y.package_reservation_expires_at,c.status AS concept_status,c.snapshot,c.refund_due,c.start_at AS concept_start,c.end_at AS concept_end,COALESCE(c.start_at,s.start_at,y.requested_start_at) AS shoot_date,s.start_at,s.end_at,s.status AS schedule_status,s.location,s.legacy_start_time,s.legacy_end_time,q.delivery_terms,a.status AS album_status,y.accepted_at,${completed} AS completed_at,${shootStageSql} AS stage,
    CASE WHEN y.package_reservation_status='expired' THEN 0 ELSE COALESCE((SELECT CASE WHEN change_row.status='applied' THEN change_row.final_payable ELSE NULL END FROM order_changes change_row WHERE change_row.order_id=o.id AND change_row.is_current=1 LIMIT 1),(SELECT SUM(l.quantity*l.unit_price) FROM quote_lines l WHERE l.quote_id=q.id),0) END AS payable,
    (SELECT crew.role FROM order_crew crew WHERE crew.order_id=o.id AND crew.user_id=? AND crew.phase='assigned' ORDER BY crew.id LIMIT 1) AS own_role,
    COALESCE((SELECT SUM(CASE WHEN p.kind='refund' THEN -p.amount ELSE p.amount END) FROM payments p WHERE p.order_id=o.id),0) AS net_received
    ${from} ORDER BY o.updated_at DESC,o.service_type,o.id DESC${range ? '' : ' LIMIT ? OFFSET ?'}`,
    [user.sqlId, ...values, ...(range ? [] : [limit, (page - 1) * limit])],
  );
  const people = rows.length
    ? await unit.rows(
        `SELECT c.order_id,c.role,c.phase,u.id,u.name,u.username FROM order_crew c JOIN users u ON u.id=c.user_id WHERE c.order_id IN (${rows.map(() => '?').join(',')}) AND c.phase='assigned' ORDER BY c.id`,
        rows.map((row) => row.id),
      )
    : [];
  const orderIds = await externalAliases(
    unit,
    'orders',
    rows.map((row) => String(row.id)),
  );
  const userIds = await externalAliases(
    unit,
    'users',
    people.map((row) => String(row.id)),
    'users',
  );
  const data = [];
  for (const row of rows) {
    const concept = row.service_type === 'concept',
      snapshot = readJson<Record<string, any>>(concept ? row.snapshot : row.package_snapshot, {}),
      id = orderIds.get(String(row.id))!;
    const own = concept
      ? row.own_role === 'photographer'
        ? 'lead'
        : 'editor'
      : row.own_role === 'lead'
        ? 'lead'
        : 'support';
    const crew = people.filter((person) => String(person.order_id) === String(row.id)),
      person = async (value: any) =>
        value
          ? {
              _id: userIds.get(String(value.id))!,
              name: value.name || value.username,
              username: value.username,
            }
          : null;
    const start = concept ? row.concept_start : row.start_at,
      end = concept ? row.concept_end : row.end_at,
      clock = (date: any, fallback?: string) =>
        date ? new Date(+new Date(date) + 25200000).toISOString().slice(11, 16) : fallback;
    const lead = crew.find((value) => ['lead', 'photographer'].includes(value.role));
    data.push({
      _id: id,
      bookingId: id,
      service: row.service_type,
      type: row.service_type,
      title: concept ? snapshot.conceptName : row.class_name || snapshot.name,
      packageName: snapshot.name,
      className: concept ? row.contact_name : row.class_name,
      school: row.school,
      contactName: row.contact_name,
      phone: row.phone,
      progressStatus: row.progress_status,
      packageReservation: row.package_reservation_status
        ? { status: row.package_reservation_status, expiresAt: row.package_reservation_expires_at }
        : null,
      conceptName: snapshot.conceptName,
      version: row.version,
      stage: row.stage,
      orderStage: row.stage,
      role: own,
      bookingStatus: concept
        ? ['cancelled', 'expired'].includes(row.concept_status)
          ? 'cancelled'
          : 'approved'
        : row.intake_status,
      lifecycle: concept ? row.concept_status : row.lifecycle,
      shootDate: row.shoot_date,
      startTime: clock(start, row.legacy_start_time),
      endTime: clock(end, row.legacy_end_time),
      shootWindow: start && end ? { startAt: start, endAt: end } : null,
      updatedAt: row.updated_at,
      createdAt: row.created_at,
      assignedPhotographer: await person(lead),
      assignedSupportPhotographers: await Promise.all(
        crew.filter((value) => value !== lead).map(person),
      ),
      actualShoot: concept
        ? row.own_role === 'photographer' &&
          ['confirmed', 'shot', 'completed'].includes(row.concept_status)
        : ['confirmed', 'completed'].includes(row.schedule_status),
      location: concept ? 'Studio' : row.location,
      deadline: concept
        ? null
        : readJson<Record<string, any>>(row.delivery_terms, {}).targetDate || null,
      completedAt: row.completed_at,
      acceptedAt: row.accepted_at,
      albumStatus: row.album_status,
      ...(!personal && user.roles.some((role) => role === 0 || role === 1 || role === 7)
        ? {
            conceptNetReceived: concept ? integer(row.net_received) : undefined,
            refundDue: concept ? integer(row.refund_due) : undefined,
            ...(!concept
              ? {
                  payment: {
                    netReceived: integer(row.net_received),
                    totalDue: Math.max(0, integer(row.payable) - integer(row.net_received)),
                    refundDue: Math.max(0, integer(row.net_received) - integer(row.payable)),
                  },
                }
              : {}),
          }
        : {}),
    });
  }
  return { data, pagination: { page, limit, total } };
}
export function shootFeedRoutes() {
  const router = Router();
  for (const [path, personal] of [
    ['/shoot-orders', false],
    ['/photographer-orders', true],
  ] as const)
    router.get(
      path,
      sqlProtect,
      roles(0, 1, 3, 7),
      handle(async (req, res) => {
        const user = actor(req);
        if (personal && !user.roles.includes(3))
          throw new SqlProblem(403, 'Chỉ thợ chụp xem đơn cá nhân.');
        const page = integer(req.query.page ?? 1, 'Trang', 1, 100000),
          limit = integer(req.query.limit ?? 20, 'Số bản ghi', 1, 50);
        const result = await readSql((unit) =>
          shootRows(
            unit,
            user,
            String(req.query.service || ''),
            personal,
            String(req.query.stage || ''),
            page,
            limit,
          ),
        );
        sendResponse(res, 200, true, 'OK', result.data, result.pagination);
      }),
    );
  return router;
}
