import { SqlProblem, integer, json, readJson, externalAliases, type SqlUnit } from './database';
import type { SqlActor } from './http';
import { conceptRange, CONCEPT_SETTINGS } from './catalog';
import { paymentRequestsForOrder } from './payments';
import { dayString, ensureRentalStock } from './rentalStore';
import { enqueueOrderStateEmail } from './email';

export const adminConcept = (by: SqlActor) => by.roles.some((role) => role === 0 || role === 1);
export const ownerConcept = (order: any, by: SqlActor) => order.clientSqlId === by.sqlId;
export const assignedConcept = (order: any, by: SqlActor) =>
  [order.photographerSqlId, order.editorSqlId].includes(by.sqlId);
export const netConcept = (order: any) =>
  order.payments.reduce(
    (sum: number, payment: any) =>
      sum + (payment.kind === 'refund' ? -payment.amount : payment.amount),
    0,
  );
export const canRescheduleConcept = (order: any, now = Date.now()) =>
  order.status === 'confirmed' &&
  order.rescheduleCount === 0 &&
  +order.startAt - now >= 48 * 3600000;
export function cancellationConcept(order: any, now = Date.now()) {
  const cutoff = Math.min(+new Date(order.originalStartAt), +new Date(order.startAt)),
    remaining = cutoff - now;
  if (now >= +order.startAt || !['awaiting_deposit', 'confirmed'].includes(order.status))
    throw new SqlProblem(409, 'Đơn không còn được tự hủy. Liên hệ Studio.');
  const received = netConcept(order),
    kept =
      order.status === 'awaiting_deposit' || remaining >= 48 * 3600000
        ? 0
        : remaining >= 24 * 3600000
          ? Math.ceil(order.snapshot.deposit / 2)
          : order.snapshot.deposit;
  return { retained: Math.min(kept, received), refundDue: Math.max(0, received - kept) };
}
export const conceptEvent = (order: any, action: string, message: string, by?: SqlActor) =>
  order.events.push({
    action,
    message: by?.roles.includes(7) ? `Sale ${by.name || by.username}: ${message}` : message,
    at: new Date(),
    actorSqlId: by?.sqlId,
  });
export function conceptStage(status: string): string | null {
  return (
    (
      {
        confirmed: 'deposited',
        shot: 'handing_over',
        completed: 'completed',
        cancelled: 'cancelled',
        expired: 'cancelled',
      } as Record<string, string>
    )[status] || null
  );
}
export function conceptStatuses(view: unknown) {
  const stages: Record<string, string[]> = {
    deposited: ['confirmed'],
    handing_over: ['shot'],
    completed: ['completed'],
    cancelled: ['cancelled', 'expired'],
  };
  if (view === 'all') return Object.values(stages).flat();
  if (typeof view !== 'string' || !Object.prototype.hasOwnProperty.call(stages, view))
    throw new SqlProblem(400, 'Trạng thái đơn concept không hợp lệ.');
  return stages[view];
}
export async function studioAvailable(unit: SqlUnit, start: Date, end: Date, exclude?: string) {
  return !(await unit.one(
    `SELECT c.order_id FROM concept_orders c WHERE (? IS NULL OR c.order_id<>?) AND (c.status IN ('confirmed','shot','completed') OR (c.status='awaiting_deposit' AND c.reservation_status='held' AND c.reservation_expires_at>UTC_TIMESTAMP(3))) AND c.start_at<DATE_ADD(?,INTERVAL 60 MINUTE) AND c.end_at>DATE_SUB(?,INTERVAL 60 MINUTE) LIMIT 1`,
    [exclude || null, exclude || null, end, start],
  ));
}
export async function photographerFree(
  unit: SqlUnit,
  userId: string,
  start: Date,
  end: Date,
  exclude?: string,
) {
  if (
    await unit.one(
      'SELECT id FROM photographer_unavailability WHERE photographer_id=? AND start_at<? AND end_at>? LIMIT 1',
      [userId, end, start],
    )
  )
    return false;
  const bufferStart = new Date(+start - 3600000),
    bufferEnd = new Date(+end + 3600000);
  if (
    await unit.one(
      `SELECT s.id FROM schedules s JOIN schedule_crew c ON c.schedule_id=s.id WHERE c.user_id=? AND s.status IN ('pending','confirmed','completed') AND (? IS NULL OR s.order_id IS NULL OR s.order_id<>?) AND ((s.start_at<? AND s.end_at>?) OR ((s.start_at IS NULL OR s.end_at IS NULL) AND s.shoot_date BETWEEN ? AND ?)) LIMIT 1`,
      [
        userId,
        exclude || null,
        exclude || null,
        bufferEnd,
        bufferStart,
        dayString(bufferStart),
        dayString(bufferEnd),
      ],
    )
  )
    return false;
  if (
    await unit.one(
      `SELECT c.id FROM order_crew c JOIN orders o ON o.id=c.order_id LEFT JOIN concept_orders co ON co.order_id=o.id LEFT JOIN yearbook_orders yo ON yo.order_id=o.id WHERE c.user_id=? AND c.role IN ('lead','support','photographer') AND (? IS NULL OR c.order_id<>?) AND ((c.phase='package_hold' AND c.status='held' AND c.expires_at>UTC_TIMESTAMP(3)) OR (o.service_type='concept' AND (co.status IN ('confirmed','shot','completed') OR (co.status='awaiting_deposit' AND co.reservation_status='held' AND co.reservation_expires_at>UTC_TIMESTAMP(3))))) AND c.start_at<? AND c.end_at>? LIMIT 1`,
      [userId, exclude || null, exclude || null, bufferEnd, bufferStart],
    )
  )
    return false;
  return true;
}
/** Day availability is advisory; checkout still locks and rechecks resources. */
export async function availableConceptSlots(
  unit: SqlUnit,
  conceptId: string,
  pkg: { durationMinutes: number },
  day: string,
) {
  const ranges: Array<{ start: Date; end: Date }> = [];
  for (let minutes = 540; minutes + pkg.durationMinutes <= 1140; minutes += 30) {
    const at = `${day}T${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}:00+07:00`;
    try {
      const { start, end } = conceptRange(pkg, at);
      ranges.push({ start, end });
    } catch (error) {
      if (!(error instanceof SqlProblem) || error.status !== 400) throw error;
    }
  }
  if (!ranges.length) return [];
  const people = await unit.rows(
    "SELECT u.id,u.name,u.username,c.id AS content_id,c.content FROM users u JOIN photographer_profiles p ON p.photographer_id=u.id JOIN photographer_concepts a ON a.profile_id=p.id JOIN photographer_profile_contents c ON c.id=p.published_content_id AND c.profile_id=p.id WHERE u.role_id=3 AND u.is_active=1 AND p.published=1 AND c.state IN ('approved','legacy_published') AND a.concept_id=? ORDER BY u.id",
    [conceptId],
  );
  if (!people.length) return [];
  const ids = people.map((person) => String(person.id)),
    marks = ids.map(() => '?').join(','),
    first = ranges[0].start,
    last = ranges[ranges.length - 1].end,
    paddedStart = new Date(+first - 3600000),
    paddedEnd = new Date(+last + 3600000);
  const studio = await unit.rows(
    "SELECT start_at,end_at FROM concept_orders WHERE (status IN ('confirmed','shot','completed') OR (status='awaiting_deposit' AND reservation_status='held' AND reservation_expires_at>UTC_TIMESTAMP(3))) AND start_at<? AND end_at>?",
    [paddedEnd, paddedStart],
  );
  const absent = await unit.rows(
    `SELECT photographer_id AS user_id,start_at,end_at FROM photographer_unavailability WHERE photographer_id IN (${marks}) AND start_at<? AND end_at>?`,
    [...ids, last, first],
  );
  const schedules = await unit.rows(
    `SELECT c.user_id,s.start_at,s.end_at,s.shoot_date FROM schedules s JOIN schedule_crew c ON c.schedule_id=s.id WHERE c.user_id IN (${marks}) AND s.status IN ('pending','confirmed','completed') AND ((s.start_at<? AND s.end_at>?) OR ((s.start_at IS NULL OR s.end_at IS NULL) AND s.shoot_date BETWEEN ? AND ?))`,
    [...ids, paddedEnd, paddedStart, dayString(paddedStart), dayString(paddedEnd)],
  );
  const holds = await unit.rows(
    `SELECT c.user_id,c.start_at,c.end_at FROM order_crew c JOIN orders o ON o.id=c.order_id LEFT JOIN concept_orders co ON co.order_id=o.id WHERE c.user_id IN (${marks}) AND c.role IN ('lead','support','photographer') AND ((c.phase='package_hold' AND c.status='held' AND c.expires_at>UTC_TIMESTAMP(3)) OR (o.service_type='concept' AND (co.status IN ('confirmed','shot','completed') OR (co.status='awaiting_deposit' AND co.reservation_status='held' AND co.reservation_expires_at>UTC_TIMESTAMP(3))))) AND c.start_at<? AND c.end_at>?`,
    [...ids, paddedEnd, paddedStart],
  );
  const pictures = await unit.rows(
    `SELECT content_id,url,caption FROM photographer_portfolio_images WHERE content_id IN (${people.map(() => '?').join(',')}) AND concept_id=? AND permitted=1 ORDER BY position,id`,
    [...people.map((person) => person.content_id), conceptId],
  );
  const aliases = await externalAliases(unit, 'users', ids, 'users');
  const overlaps = (row: Record<string, any>, start: Date, end: Date) =>
    +new Date(row.start_at) < +end && +new Date(row.end_at) > +start;
  const profiles = people.map((person) => {
    const content = readJson<Record<string, any>>(person.content, {});
    return {
      id: String(person.id),
      public: {
        _id: aliases.get(String(person.id))!,
        name: person.name || person.username,
        title: content.title || '',
        tagline: content.tagline || '',
        portraitUrl: content.portraitUrl || '',
        coverUrl: content.coverUrl || '',
        bio: content.bio || '',
        portfolio: pictures
          .filter((picture) => String(picture.content_id) === String(person.content_id))
          .map(({ url, caption }) => ({ url, caption })),
      },
    };
  });
  const slots = [];
  for (const { start, end } of ranges) {
    const before = new Date(+start - 3600000),
      after = new Date(+end + 3600000);
    if (studio.some((row) => overlaps(row, before, after))) continue;
    const photographers = profiles
      .filter(
        (person) =>
          !absent.some((row) => String(row.user_id) === person.id && overlaps(row, start, end)) &&
          !schedules.some(
            (row) =>
              String(row.user_id) === person.id &&
              (row.start_at === null || row.end_at === null
                ? row.shoot_date >= dayString(before) && row.shoot_date <= dayString(after)
                : overlaps(row, before, after)),
          ) &&
          !holds.some((row) => String(row.user_id) === person.id && overlaps(row, before, after)),
      )
      .map((person) => person.public);
    if (photographers.length)
      slots.push({ startAt: start.toISOString(), endAt: end.toISOString(), photographers });
  }
  return slots;
}
export async function availableConceptPhotographers(
  unit: SqlUnit,
  conceptId: string,
  start: Date,
  end: Date,
  exclude?: string,
) {
  const rows = await unit.rows(
    `SELECT u.id,u.name,u.username,p.id AS profile_id,c.content FROM users u JOIN photographer_profiles p ON p.photographer_id=u.id JOIN photographer_concepts a ON a.profile_id=p.id JOIN photographer_profile_contents c ON c.id=p.published_content_id AND c.profile_id=p.id WHERE u.role_id=3 AND u.is_active=1 AND p.published=1 AND c.state IN ('approved','legacy_published') AND a.concept_id=? ORDER BY u.id`,
    [conceptId],
  );
  const result = [];
  for (const row of rows)
    if (await photographerFree(unit, String(row.id), start, end, exclude)) {
      const content = readJson<Record<string, any>>(row.content, {}),
        portfolio = await unit.rows(
          'SELECT url,caption FROM photographer_portfolio_images WHERE content_id=(SELECT published_content_id FROM photographer_profiles WHERE id=?) AND concept_id=? AND permitted=1 ORDER BY position,id',
          [row.profile_id, conceptId],
        );
      result.push({
        _id: await unit.external('users', row.id, 'users'),
        sqlId: String(row.id),
        name: row.name || row.username,
        title: content.title || '',
        tagline: content.tagline || '',
        portraitUrl: content.portraitUrl || '',
        coverUrl: content.coverUrl || '',
        bio: content.bio || '',
        portfolio,
      });
    }
  return result;
}
export async function validateConceptResources(unit: SqlUnit, order: any, existing = false) {
  const { start, end } = conceptRange(
    order.snapshot,
    new Date(order.startAt).toISOString(),
    new Date(),
    !existing,
  );
  if (!(await studioAvailable(unit, start, end, order._sqlId)))
    throw new SqlProblem(409, 'Studio vừa được đặt. Chọn khung giờ khác.');
  const photographers = await availableConceptPhotographers(
    unit,
    order.conceptSqlId,
    start,
    end,
    order._sqlId,
  );
  if (!photographers.some((p) => p.sqlId === order.photographerSqlId))
    throw new SqlProblem(409, 'Thợ không còn trống hoặc không phù hợp concept.');
  let total = 0;
  for (const row of order.costumes) {
    const costume = await unit.one(
      "SELECT c.id,c.name FROM costumes c JOIN concept_costume_types t ON t.costume_type_id=c.costume_type_id WHERE c.id=? AND c.item_kind='clothing' AND t.concept_id=?",
      [row.costumeSqlId, order.conceptSqlId],
    );
    if (!costume) throw new SqlProblem(409, 'Trang phục không thuộc gói hoặc đã ngừng sử dụng.');
    row.name = costume.name;
    total += row.quantity;
  }
  if (total > order.snapshot.costumeCount)
    throw new SqlProblem(400, 'Số bộ trang phục vượt giới hạn gói.');
  if (order.costumes.length)
    await ensureRentalStock(
      unit,
      { receiveDate: start, returnDate: end, turnaroundDays: 0, lines: order.costumes },
      order._sqlId,
    );
}
export async function loadConceptOrder(
  unit: SqlUnit,
  value: string,
  by?: SqlActor,
  lock = false,
): Promise<any> {
  const id = await unit.resolve('orders', value, ['conceptorders']);
  const row = await unit.one(
    `SELECT o.*,c.*,CAST(o.id AS CHAR) AS id FROM orders o JOIN concept_orders c ON c.order_id=o.id WHERE o.id=? AND o.service_type='concept'${lock ? ' FOR UPDATE' : ''}`,
    [id],
  );
  if (!row) throw new SqlProblem(404, 'Không tìm thấy đơn concept.');
  const crew = await unit.rows(
      "SELECT user_id,role FROM order_crew WHERE order_id=? AND phase='assigned' ORDER BY id",
      [id],
    ),
    photographer = crew.find((c) => c.role === 'photographer' || c.role === 'lead'),
    editor = crew.find((c) => c.role === 'editor');
  const snapshot = readJson<Record<string, any>>(row.snapshot, {}),
    schedule = await unit.one('SELECT id FROM schedules WHERE order_id=?', [id]);
  const result: any = {
    _sqlId: id,
    _id: await unit.external('orders', id, 'conceptorders'),
    clientSqlId: String(row.client_id),
    client: await unit.external('users', row.client_id, 'users'),
    conceptSqlId: String(row.concept_id),
    concept: await unit.external('concepts', row.concept_id, 'concepts'),
    package: typeof snapshot._id === 'string' ? snapshot._id : String(row.concept_id),
    snapshot,
    contactName: row.contact_name,
    phone: row.phone,
    people: row.people,
    brief: row.brief || '',
    references: readJson(row.reference_links, []),
    photographerSqlId: photographer ? String(photographer.user_id) : undefined,
    editorSqlId: editor ? String(editor.user_id) : undefined,
    photographer: photographer
      ? await unit.external('users', photographer.user_id, 'users')
      : undefined,
    editor: editor ? await unit.external('users', editor.user_id, 'users') : undefined,
    startAt: row.start_at,
    endAt: row.end_at,
    originalStartAt: row.original_start_at,
    status: row.status,
    reservation: { status: row.reservation_status, expiresAt: row.reservation_expires_at },
    wardrobe: row.wardrobe_status,
    shotAt: row.shot_at || undefined,
    rescheduleCount: row.reschedule_count,
    refundDue: integer(row.refund_due),
    retained: integer(row.retained),
    version: row.version,
    scheduleSqlId: schedule ? String(schedule.id) : undefined,
    schedule: schedule ? await unit.external('schedules', schedule.id, 'schedules') : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (
    by &&
    !adminConcept(by) &&
    !by.roles.includes(7) &&
    !ownerConcept(result, by) &&
    !(by.roles.includes(3) && assignedConcept(result, by))
  )
    throw new SqlProblem(404, 'Không tìm thấy đơn concept.');
  result.wardrobeMeasurements = (
    await unit.rows(
      'SELECT size,height_cm,weight_kg FROM concept_participants WHERE order_id=? ORDER BY position,id',
      [id],
    )
  ).map((p) => ({ size: p.size, heightCm: Number(p.height_cm), weightKg: Number(p.weight_kg) }));
  result.costumes = await Promise.all(
    (
      await unit.rows(
        "SELECT costume_id,size,MAX(quantity) AS quantity,MAX(name_snapshot) AS name FROM costume_reservations WHERE order_id=? AND phase IN ('concept','schedule') GROUP BY costume_id,size",
        [id],
      )
    ).map(async (c) => ({
      costumeSqlId: String(c.costume_id),
      costumeId: await unit.external('costumes', c.costume_id, 'costumes'),
      name: c.name,
      size: c.size,
      quantity: integer(c.quantity),
    })),
  );
  result.paymentRequests = await paymentRequestsForOrder(unit, id);
  result.payments = await Promise.all(
    (await unit.rows('SELECT * FROM payments WHERE order_id=? ORDER BY received_at,id', [id])).map(
      async (p) => ({
        _id: await unit.external('payments', p.id),
        kind: p.kind,
        amount: integer(p.amount),
        reference: p.reference || undefined,
        receipt: p.provider_receipt_id
          ? await unit.external('sepay_receipts', p.provider_receipt_id, 'sepayreceipts')
          : undefined,
        actor: p.recorded_by ? await unit.external('users', p.recorded_by, 'users') : undefined,
        at: p.received_at,
      }),
    ),
  );
  result.events = await Promise.all(
    (
      await unit.rows('SELECT * FROM order_events WHERE order_id=? ORDER BY occurred_at,id', [id])
    ).map(async (e) => ({
      _sqlId: String(e.id),
      action: e.action,
      message: e.message,
      at: e.occurred_at,
      actor: e.actor_id ? await unit.external('users', e.actor_id, 'users') : undefined,
    })),
  );
  return result;
}
export async function conceptOrderDto(unit: SqlUnit, order: any, by: SqlActor) {
  const monetary = ownerConcept(order, by) || adminConcept(by) || by.roles.includes(7),
    status =
      order.status === 'awaiting_deposit' && +new Date(order.reservation.expiresAt) <= Date.now()
        ? 'expired'
        : order.status;
  const result: any = {
    _id: order._id,
    client: order.client,
    concept: order.concept,
    package: order.package,
    snapshot: monetary
      ? order.snapshot
      : {
          name: order.snapshot.name,
          conceptName: order.snapshot.conceptName,
          durationMinutes: order.snapshot.durationMinutes,
          retouchQuota: order.snapshot.retouchQuota,
          decor: order.snapshot.decor,
        },
    contactName: order.contactName,
    phone: order.phone,
    people: order.people,
    brief: order.brief,
    references: order.references,
    photographer: order.photographer,
    editor: order.editor,
    startAt: order.startAt,
    endAt: order.endAt,
    originalStartAt: order.originalStartAt,
    status,
    reservation: order.reservation,
    costumes: order.costumes.map(({ costumeSqlId: _id, ...value }: any) => value),
    wardrobeMeasurements: order.wardrobeMeasurements,
    wardrobe: order.wardrobe,
    schedule: order.schedule,
    shotAt: order.shotAt,
    rescheduleCount: order.rescheduleCount,
    paymentRequests: monetary
      ? order.paymentRequests.map((payment: any) => ({
          ...payment,
          demoSimulation: payment.demoSimulation && (ownerConcept(order, by) || adminConcept(by)),
        }))
      : [],
    ...(monetary
      ? {
          payments: order.payments,
          refundDue: order.refundDue,
          retained: order.retained,
          netReceived: netConcept(order),
        }
      : {}),
    version: order.version,
    events: order.events.map(({ _sqlId: _id, ...value }: any) => value),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    orderStage: conceptStage(status),
    canManage: adminConcept(by) || by.roles.includes(7),
    canEdit: adminConcept(by) || assignedConcept(order, by),
    canAccount: adminConcept(by),
    isOwner: ownerConcept(order, by),
    canReschedule: ownerConcept(order, by) && canRescheduleConcept(order),
    canCancel:
      ownerConcept(order, by) &&
      ['awaiting_deposit', 'confirmed'].includes(status) &&
      +order.startAt > Date.now(),
  };
  if (!monetary)
    for (const [property, id] of [
      ['photographerName', order.photographerSqlId],
      ['editorName', order.editorSqlId],
    ])
      if (id) {
        const user = await unit.one('SELECT name,username FROM users WHERE id=?', [id]);
        if (user) result[property] = user.name || user.username;
      }
  return result;
}
export async function saveConceptOrder(unit: SqlUnit, order: any) {
  const previous =
    process.env.EMAIL_ENABLED === 'true'
      ? await unit.one('SELECT status,start_at,end_at FROM concept_orders WHERE order_id=?', [
          order._sqlId,
        ])
      : null;
  const cancellationReason = order.events.find(
    (event: any) => !event._sqlId && event.action === 'exception-cancel',
  )?.message;
  await unit.update('orders', 'id', order._sqlId, {
    version: order.version,
    updated_at: new Date(),
  });
  await unit.update('concept_orders', 'order_id', order._sqlId, {
    status: order.status,
    start_at: order.startAt,
    end_at: order.endAt,
    reservation_status: order.reservation.status,
    reservation_expires_at: order.reservation.expiresAt,
    wardrobe_status: order.wardrobe,
    shot_at: order.shotAt || null,
    reschedule_count: order.rescheduleCount,
    refund_due: order.refundDue,
    retained: order.retained,
  });
  if (order.editorSqlId) {
    await unit.execute(
      "DELETE FROM order_crew WHERE order_id=? AND phase='assigned' AND role='editor' AND user_id<>?",
      [order._sqlId, order.editorSqlId],
    );
    await unit.execute(
      "INSERT INTO order_crew (order_id,user_id,role,phase) VALUES (?,?,'editor','assigned') ON DUPLICATE KEY UPDATE user_id=VALUES(user_id)",
      [order._sqlId, order.editorSqlId],
    );
  }
  if (order.scheduleSqlId)
    await unit.update('schedules', 'id', order.scheduleSqlId, {
      shoot_date: dayString(order.startAt),
      start_at: order.startAt,
      end_at: order.endAt,
      legacy_start_time: new Date(+order.startAt + 7 * 3600000).toISOString().slice(11, 16),
      legacy_end_time: new Date(+order.endAt + 7 * 3600000).toISOString().slice(11, 16),
      status:
        order.status === 'cancelled'
          ? 'cancelled'
          : ['shot', 'completed'].includes(order.status)
            ? 'completed'
            : 'confirmed',
      updated_at: new Date(),
    });
  await unit.execute(
    "UPDATE order_crew SET start_at=?,end_at=? WHERE order_id=? AND role='photographer'",
    [order.startAt, order.endAt, order._sqlId],
  );
  await unit.execute(
    "UPDATE costume_reservations SET receive_date=?,return_date=?,status=?,expires_at=?,schedule_id=COALESCE(?,schedule_id) WHERE order_id=? AND phase IN ('concept','schedule')",
    [
      dayString(order.startAt),
      dayString(order.endAt),
      ['cancelled', 'expired'].includes(order.status)
        ? 'released'
        : order.scheduleSqlId
          ? 'confirmed'
          : 'held',
      order.reservation.expiresAt,
      order.scheduleSqlId || null,
      order._sqlId,
    ],
  );
  for (const event of order.events.filter((e: any) => !e._sqlId))
    event._sqlId = await unit.insert('order_events', {
      order_id: order._sqlId,
      source: 'concept',
      action: event.action,
      message: event.message || '',
      actor_id: event.actorSqlId || null,
      occurred_at: event.at || new Date(),
    });
  if (previous) {
    if (previous.status === 'awaiting_deposit' && order.status === 'confirmed')
      await enqueueOrderStateEmail(unit, order._sqlId, 'schedule_confirmed');
    if (['cancelled', 'expired'].includes(order.status) && previous.status !== order.status)
      await enqueueOrderStateEmail(
        unit,
        order._sqlId,
        'order_cancelled',
        `${order.status}:${order.version}`,
        cancellationReason ||
          (order.status === 'expired'
            ? 'Hết thời hạn đặt cọc; giữ chỗ đã được giải phóng.'
            : 'Yêu cầu hủy đã được áp dụng.'),
      );
    else if (
      +new Date(previous.start_at) !== +order.startAt ||
      +new Date(previous.end_at) !== +order.endAt
    )
      await enqueueOrderStateEmail(
        unit,
        order._sqlId,
        'order_changed',
        `reschedule:${order.rescheduleCount}`,
        'Lịch chụp mới đã có hiệu lực.',
      );
  }
}
export async function confirmConceptOrder(unit: SqlUnit, order: any) {
  if (order.scheduleSqlId || order.status !== 'awaiting_deposit') return;
  await validateConceptResources(unit, order, true);
  const now = new Date();
  order.scheduleSqlId = await unit.insert('schedules', {
    order_id: order._sqlId,
    class_id: null,
    yearbook_package_id: null,
    shoot_date: dayString(order.startAt),
    start_at: order.startAt,
    end_at: order.endAt,
    legacy_start_time: new Date(+order.startAt + 7 * 3600000).toISOString().slice(11, 16),
    legacy_end_time: new Date(+order.endAt + 7 * 3600000).toISOString().slice(11, 16),
    location: 'Studio',
    concept_title: `${order.snapshot.conceptName} · ${order.contactName}`,
    status: 'confirmed',
    created_at: now,
    updated_at: now,
  });
  await unit.execute("INSERT INTO schedule_crew (schedule_id,user_id,role) VALUES (?,?,'lead')", [
    order.scheduleSqlId,
    order.photographerSqlId,
  ]);
  for (const costumeId of [...new Set<string>(order.costumes.map((c: any) => c.costumeSqlId))])
    await unit.execute('INSERT INTO schedule_costumes (schedule_id,costume_id) VALUES (?,?)', [
      order.scheduleSqlId,
      costumeId,
    ]);
  order.status = 'confirmed';
  order.reservation.status = 'transferred';
}
