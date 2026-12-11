import { integer, json, readJson, externalAliases, SqlProblem, type SqlUnit } from './database';
import { isOperator } from './salePolicy';
import type { SqlActor } from './http';
import { vietnamDate } from './catalog';
import { paymentRequestsForOrder } from './payments';

export type YearbookRow = Record<string, any>;
export const isYearbookAdmin = (user: SqlActor) =>
  user.roles.some((role) => role === 0 || role === 1);
export async function loadYearbook(
  unit: SqlUnit,
  value: unknown,
  lock = false,
): Promise<YearbookRow> {
  const id = await unit.resolve('orders', value, ['bookings', 'bookingworkflows']);
  const row = await unit.one(
    `SELECT o.*,y.* FROM orders o JOIN yearbook_orders y ON y.order_id=o.id WHERE o.id=? AND o.service_type='yearbook'${lock ? ' FOR UPDATE' : ''}`,
    [id],
  );
  if (!row) throw new SqlProblem(404, 'Không tìm thấy booking');
  row.packageSnapshot = readJson(row.package_snapshot, {});
  row.agreement = readJson(row.agreement_snapshot, null);
  row.intakeStudents = readJson(row.intake_students_snapshot, []);
  return row;
}
export async function yearbookAccess(unit: SqlUnit, row: YearbookRow, user: SqlActor) {
  const admin = isYearbookAdmin(user),
    owner = String(row.client_id) === user.sqlId;
  const assigned =
    user.roles.includes(3) &&
    !!(await unit.one(
      "SELECT id FROM order_crew WHERE order_id=? AND user_id=? AND phase IN ('assigned','resource') LIMIT 1",
      [row.id, user.sqlId],
    ));
  if (!isOperator(user) && !owner && !assigned) throw new SqlProblem(404, 'Không tìm thấy booking');
  return { admin, owner, assigned, operator: isOperator(user) };
}
export async function yearbookEvent(
  unit: SqlUnit,
  row: YearbookRow,
  action: string,
  message: string,
  audience = 'client',
  user?: SqlActor,
  source = 'workflow',
) {
  await unit.insert('order_events', {
    order_id: row.id,
    source,
    action,
    message: user?.roles.includes(7) ? `Sale ${user.name || user.username}: ${message}` : message,
    audience,
    actor_id: user?.sqlId || null,
    occurred_at: new Date(),
  });
}
export async function yearbookQuote(unit: SqlUnit, orderId: string) {
  const rows = await unit.rows(
    'SELECT * FROM quotes WHERE order_id=? ORDER BY is_current DESC,version DESC,id DESC',
    [orderId],
  );
  const result: YearbookRow[] = [];
  for (const row of rows) {
    const lines = (
      await unit.rows(
        'SELECT label,quantity,unit_price FROM quote_lines WHERE quote_id=? ORDER BY position,id',
        [row.id],
      )
    ).map((line) => ({
      label: line.label,
      quantity: Number(line.quantity),
      unitPrice: integer(line.unit_price),
    }));
    result.push({
      ...row,
      _id: String(row.id),
      currency: row.currency,
      lines,
      total: lines.reduce((sum, line) => sum + line.quantity * line.unitPrice, 0),
      depositRequired: integer(row.deposit_required),
      proposedSchedule: readJson(row.proposed_schedule, null),
      delivery: readJson(row.delivery_terms, {}),
      editingTerms: readJson(row.editing_terms, []),
      terms: readJson(row.terms, []),
      paymentInstructions: readJson(row.payment_instructions, {}),
      proposedAt: row.proposed_at,
      acceptedAt: row.accepted_at,
    });
  }
  return {
    current: result.find((row) => !!row.is_current) || null,
    history: result.filter((row) => !row.is_current),
  };
}
export async function saveYearbookQuote(
  unit: SqlUnit,
  row: YearbookRow,
  quote: Record<string, any>,
  user: SqlActor,
  accepted = false,
) {
  const previous = await unit.one(
    'SELECT COALESCE(MAX(version),0) AS version FROM quotes WHERE order_id=?',
    [row.id],
  );
  await unit.execute('UPDATE quotes SET is_current=0 WHERE order_id=? AND is_current=1', [row.id]);
  const id = await unit.insert('quotes', {
    order_id: row.id,
    version: Number(previous!.version) + 1,
    is_current: true,
    currency: 'VND',
    deposit_required: quote.depositRequired,
    proposed_schedule: json(quote.proposedSchedule),
    delivery_terms: json(quote.delivery || {}),
    editing_terms: json(quote.editingTerms || []),
    terms: json(quote.terms || []),
    payment_instructions: json(quote.paymentInstructions || paymentInstructions()),
    proposed_by: user.sqlId,
    proposed_at: new Date(),
    accepted_by: accepted ? row.client_id : null,
    accepted_at: accepted ? new Date(row.agreement?.acceptedAt || Date.now()) : null,
  });
  for (const [position, line] of quote.lines.entries())
    await unit.insert('quote_lines', {
      quote_id: id,
      position,
      label: line.label,
      quantity: line.quantity,
      unit_price: line.unitPrice,
    });
  return id;
}
export function paymentInstructions() {
  return {
    bankName: process.env.PAYMENT_BANK_NAME?.trim() || '',
    accountName: process.env.PAYMENT_ACCOUNT_NAME?.trim() || '',
    accountNumber: process.env.PAYMENT_ACCOUNT_NUMBER?.trim() || '',
    transferTemplate: process.env.PAYMENT_TRANSFER_TEMPLATE?.trim() || 'YUME {bookingId}',
  };
}
export async function yearbookPayments(unit: SqlUnit, id: string) {
  const rows = await unit.rows('SELECT * FROM payments WHERE order_id=? ORDER BY received_at,id', [
    id,
  ]);
  const entries = await Promise.all(
    rows.map(async (row) => ({
      _id: await unit.external('payments', row.id, 'bookingworkflows'),
      kind: row.kind,
      amount: integer(row.amount),
      method: row.method || undefined,
      reference: row.reference || undefined,
      source: row.source || undefined,
      receivedAt: row.received_at,
    })),
  );
  const totalReceived = entries.reduce(
      (sum, row) => sum + (row.kind !== 'refund' ? row.amount : 0),
      0,
    ),
    totalRefunded = entries.reduce((sum, row) => sum + (row.kind === 'refund' ? row.amount : 0), 0);
  return { entries, totalReceived, totalRefunded, netReceived: totalReceived - totalRefunded };
}
export async function yearbookChanges(unit: SqlUnit, id: string) {
  const rows = await unit.rows(
    'SELECT * FROM order_changes WHERE order_id=? ORDER BY is_current DESC,id DESC',
    [id],
  );
  const result: YearbookRow[] = await Promise.all(
    rows.map(async (row) => ({
      ...row,
      _id: await unit.external('order_changes', row.id, 'bookingworkflows'),
      requested: readJson(row.requested, {}),
      proposed: readJson(row.proposed, {}),
      terms: readJson(row.terms, []),
      previousLifecycle: row.previous_lifecycle,
      finalPayable: row.final_payable === null ? undefined : integer(row.final_payable),
      refundDue: row.refund_due === null ? undefined : integer(row.refund_due),
      priceDelta: row.price_delta === null ? undefined : Number(row.price_delta),
      at: row.requested_at,
    })),
  );
  return {
    current: result.find((row) => !!row.is_current) || null,
    history: result.filter((row) => !row.is_current),
  };
}
export async function yearbookRoster(unit: SqlUnit, row: YearbookRow) {
  if (!row.workflow_created_at)
    return row.intakeStudents.map((member: any, position: number) => ({
      ...member,
      _id: String(member._id || `intake-${position}`),
      contact: member.contact ?? member.phone ?? '',
      costumeSizes: [],
    }));
  const members = await unit.rows(
    'SELECT * FROM studentYearbook WHERE order_id=? ORDER BY position,id',
    [row.id],
  );
  const ids = members.map((member) => String(member.id));
  const workflowIds = await externalAliases(unit, 'studentYearbook', ids, 'bookingworkflows');
  const studentIds = await externalAliases(unit, 'studentYearbook', ids, 'students');
  return Promise.all(
    members.map(async (member) => ({
      _id: workflowIds.get(String(member.id))!,
      sqlId: member.id,
      studentId: member.class_id ? studentIds.get(String(member.id))! : null,
      name: member.name,
      gender: member.gender || undefined,
      contact: member.contact || '',
      height: member.height_cm === null ? undefined : Number(member.height_cm),
      weight: member.weight_kg === null ? undefined : Number(member.weight_kg),
      pantsSize: member.pants_size || '',
      shirtSize: member.shirt_size || '',
      notes: member.notes || '',
      requestId: member.request_id || undefined,
      requestFingerprint: member.request_fingerprint || undefined,
      costumeSizes: [],
    })),
  );
}
export async function allowedYearbookCostumes(unit: SqlUnit, row: YearbookRow) {
  const ids: string[] = [];
  for (const value of row.packageSnapshot.costumeIds || [])
    ids.push(await unit.resolve('costume_types', String(value), ['costumetypes']));
  if (!ids.length) return [];
  const rows = await unit.rows(
    `SELECT c.id,c.name FROM costumes c WHERE costume_type_id IN (${ids.map(() => '?').join(',')}) ORDER BY c.name,c.id`,
    ids,
  );
  if (!rows.length) return [];
  const costumeIds = await externalAliases(
    unit,
    'costumes',
    rows.map((costume) => String(costume.id)),
    'costumes',
  );
  const sizes = await unit.rows<{ costume_id: string; size: string }>(
    `SELECT DISTINCT costume_id,size FROM costume_inventory WHERE costume_id IN (${rows.map(() => '?').join(',')}) AND \`condition\`='good' AND quantity>0 ORDER BY size`,
    rows.map((costume) => costume.id),
  );
  return rows.map((costume) => ({
    costumeId: costumeIds.get(String(costume.id))!,
    name: costume.name,
    sizes: sizes
      .filter((value) => String(value.costume_id) === String(costume.id))
      .map((value) => value.size),
  }));
}
export function yearbookStage(
  row: YearbookRow,
  schedule: YearbookRow | null,
  change: YearbookRow | null = null,
  now = Date.now(),
) {
  if (row.intake_status === 'rejected') return 'rejected';
  if (row.intake_status === 'cancelled' || row.lifecycle === 'cancelled') return 'cancelled';
  if (row.intake_status === 'pending') return 'pending';
  const lifecycle =
    row.lifecycle === 'change_pending'
      ? change?.previousLifecycle || (schedule ? 'confirmed' : 'intake')
      : row.lifecycle || 'intake';
  if (['confirmed', 'shooting', 'editing', 'revision_requested'].includes(lifecycle)) {
    if (
      schedule?.start_at &&
      schedule?.end_at &&
      +new Date(schedule.end_at) > +new Date(schedule.start_at)
    )
      return now < +new Date(schedule.start_at)
        ? 'confirmed'
        : now < +new Date(schedule.end_at)
          ? 'active'
          : 'editing';
    return ['editing', 'revision_requested'].includes(lifecycle) ? 'editing' : 'confirmed';
  }
  return (
    (
      {
        intake: 'awaiting_confirmation',
        quoting: 'awaiting_confirmation',
        awaiting_deposit: 'awaiting_confirmation',
        ready_to_confirm: 'awaiting_confirmation',
        delivered: 'delivered',
        accepted: 'delivered',
        completed: 'completed',
      } as Record<string, string>
    )[lifecycle] || 'awaiting_confirmation'
  );
}
export function yearbookStageSql(y = 'y', s = 's') {
  const lifecycle = `(CASE WHEN ${y}.lifecycle='change_pending' THEN COALESCE((SELECT c.previous_lifecycle FROM order_changes c WHERE c.order_id=${y}.order_id AND c.is_current=1 LIMIT 1),CASE WHEN ${s}.id IS NOT NULL THEN 'confirmed' ELSE 'intake' END) ELSE COALESCE(${y}.lifecycle,'intake') END)`;
  return `CASE WHEN ${y}.intake_status='rejected' THEN 'rejected' WHEN ${y}.intake_status='cancelled' OR ${y}.lifecycle='cancelled' THEN 'cancelled' WHEN ${y}.intake_status='pending' THEN 'pending' WHEN ${lifecycle} IN ('delivered','accepted') THEN 'delivered' WHEN ${lifecycle}='completed' THEN 'completed' WHEN ${lifecycle} IN ('confirmed','shooting','editing','revision_requested') THEN CASE WHEN ${s}.start_at IS NOT NULL AND ${s}.end_at>${s}.start_at THEN CASE WHEN UTC_TIMESTAMP(3)<${s}.start_at THEN 'confirmed' WHEN UTC_TIMESTAMP(3)<${s}.end_at THEN 'active' ELSE 'editing' END WHEN ${lifecycle} IN ('editing','revision_requested') THEN 'editing' ELSE 'confirmed' END ELSE 'awaiting_confirmation' END`;
}
async function photoList(unit: SqlUnit, deliveryId: string, orderId: string) {
  const rows = await unit.rows(
    'SELECT i.*,u.name,u.width,u.height,u.original_photo_id,a.drive_metadata,a.version AS photo_version FROM delivery_items i LEFT JOIN uploaded_delivery_files u ON u.id=i.uploaded_file_id LEFT JOIN album_photos a ON a.id=i.album_photo_id WHERE i.delivery_id=? ORDER BY i.position,i.id',
    [deliveryId],
  );
  return Promise.all(
    rows.map(async (item) => {
      if (item.uploaded_file_id)
        return {
          id: await unit.external('uploaded_delivery_files', item.uploaded_file_id),
          source: 'local',
          name: item.name,
          width: item.width,
          height: item.height,
          ...(item.original_photo_id
            ? { originalPhotoId: await unit.external('album_photos', item.original_photo_id) }
            : {}),
        };
      const drive = readJson<Record<string, any>>(item.drive_metadata, {});
      return {
        id: await unit.external('album_photos', item.album_photo_id),
        source: 'drive',
        name: drive.name || '',
        width: drive.width,
        height: drive.height,
        version: item.photo_version,
        photoUrl: `/api/bookings/${await unit.external('orders', orderId, 'bookings')}/album/photos/${await unit.external('album_photos', item.album_photo_id)}`,
      };
    }),
  );
}
export async function yearbookDto(unit: SqlUnit, row: YearbookRow, user: SqlActor) {
  const access = await yearbookAccess(unit, row, user),
    monetary = access.operator || access.owner;
  const [
    { current: quote, history: quoteHistory },
    payments,
    changes,
    members,
    schedule,
    events,
    crew,
    deliveries,
    revisions,
    feedback,
  ] = await Promise.all([
    yearbookQuote(unit, row.id),
    yearbookPayments(unit, row.id),
    yearbookChanges(unit, row.id),
    yearbookRoster(unit, row),
    unit.one('SELECT * FROM schedules WHERE order_id=?', [row.id]),
    unit.rows('SELECT * FROM order_events WHERE order_id=? ORDER BY occurred_at,id', [row.id]),
    unit.rows(
      "SELECT c.*,u.name,u.username FROM order_crew c JOIN users u ON u.id=c.user_id WHERE c.order_id=? ORDER BY CASE c.phase WHEN 'resource' THEN 0 WHEN 'assigned' THEN 1 ELSE 2 END,c.id",
      [row.id],
    ),
    unit.rows('SELECT * FROM deliveries WHERE order_id=? ORDER BY version', [row.id]),
    unit.rows("SELECT * FROM revision_requests WHERE order_id=? AND kind='yearbook' ORDER BY id", [
      row.id,
    ]),
    unit.one('SELECT * FROM feedback WHERE order_id=?', [row.id]),
  ]);
  const crewIds = await externalAliases(
    unit,
    'users',
    crew.map((entry) => String(entry.user_id)),
    'users',
  );
  const person = async (entry: YearbookRow) => ({
    _id: crewIds.get(String(entry.user_id))!,
    name: entry.name || undefined,
    username: entry.username,
  });
  const assigned = crew.filter((entry) => entry.phase === 'assigned'),
    resourceCrew = crew.filter((entry) => entry.phase === 'resource'),
    team = resourceCrew.length ? resourceCrew : assigned;
  const lead = team.find((entry) => entry.role === 'lead') || team[0];
  const support = team.filter((entry) => entry !== lead);
  const costumes = await unit.rows(
    "SELECT * FROM costume_reservations WHERE order_id=? AND phase='workflow' AND status NOT IN ('released','expired') ORDER BY id",
    [row.id],
  );
  const costumeDto = await Promise.all(
    costumes.map(async (item) => ({
      costumeId: await unit.external('costumes', item.costume_id, 'costumes'),
      size: item.size,
      quantity: item.quantity,
      receiveDate: item.receive_date,
      returnDate: item.return_date,
    })),
  );
  const deliveryHistory = await Promise.all(
    deliveries.map(async (delivery) => ({
      version: delivery.version,
      deliveryUrl: delivery.delivery_url || undefined,
      photos: await photoList(unit, delivery.id, row.id),
      deliveredAt: delivery.delivered_at,
    })),
  );
  const latest = deliveryHistory.find((delivery) => delivery.version === row.delivery_version);
  const requests = monetary ? await paymentRequestsForOrder(unit, row.id) : [];
  const payable =
    row.package_reservation_status === 'expired'
      ? 0
      : changes.current?.status === 'applied' && changes.current.finalPayable !== undefined
        ? changes.current.finalPayable
        : quote?.total || 0;
  const publicId = await unit.external('orders', row.id, 'bookings');
  const instruction = paymentInstructions();
  return {
    booking: {
      _id: publicId,
      status: row.intake_status,
      createdAt: row.created_at,
      reviewedAt: row.reviewed_at,
      cancelledAt: row.cancelled_at,
      cancellationReason: row.cancellation_reason || undefined,
      packageName: row.packageSnapshot.name || '',
      packageId: monetary
        ? await unit.external('yearbook_packages', row.package_id, 'packages')
        : undefined,
      pricePerMember: row.packageSnapshot.pricePerMember,
      packageAgreement: monetary ? row.agreement : undefined,
      members: row.members_count,
      className: row.class_name || '',
      school: row.school || '',
      contactName: row.contact_name,
      phone: row.phone,
      startAt: row.requested_start_at,
      endAt: row.requested_end_at,
      location: row.location,
      note: row.note || '',
      costumeSelections: [],
      costumeHold: null,
    },
    workflow: {
      bookingId: publicId,
      orderStage: yearbookStage(row, schedule, changes.current),
      shootWindow:
        schedule?.start_at && schedule?.end_at
          ? {
              startAt: new Date(schedule.start_at).toISOString(),
              endAt: new Date(schedule.end_at).toISOString(),
            }
          : null,
      packageReservation: row.package_reservation_status
        ? {
            status: row.package_reservation_status,
            expiresAt: row.package_reservation_expires_at,
            photographers: await Promise.all(
              crew.filter((entry) => entry.phase === 'package_hold').map(person),
            ),
          }
        : null,
      version: row.version,
      lifecycle: row.intake_status === 'cancelled' ? 'cancelled' : row.lifecycle || 'intake',
      assignedPhotographer: lead ? await person(lead) : null,
      assignedSupportPhotographers: await Promise.all(support.map(person)),
      proposedSchedule: quote?.proposedSchedule || null,
      quote: monetary ? quote : null,
      quoteHistory: monetary ? quoteHistory : [],
      payments: monetary
        ? {
            ...payments,
            requiredDeposit: quote?.depositRequired || 0,
            totalDue: Math.max(0, payable - payments.netReceived),
            refundDue: Math.max(0, payments.netReceived - payable),
          }
        : null,
      depositPayment: requests.find((request: any) => request.kind === 'deposit') || null,
      resources: row.workflow_created_at
        ? {
            scheduleId: schedule
              ? await unit.external('schedules', schedule.id, 'schedules')
              : null,
            scheduleDetails: schedule
              ? {
                  _id: await unit.external('schedules', schedule.id, 'schedules'),
                  shootDate: schedule.shoot_date,
                  startTime: schedule.start_at
                    ? new Date(+new Date(schedule.start_at) + 25200000).toISOString().slice(11, 16)
                    : schedule.legacy_start_time,
                  endTime: schedule.end_at
                    ? new Date(+new Date(schedule.end_at) + 25200000).toISOString().slice(11, 16)
                    : schedule.legacy_end_time,
                  location: schedule.location,
                }
              : null,
            photographers: await Promise.all(
              resourceCrew.map((entry) => crewIds.get(String(entry.user_id))!),
            ),
            costumes: costumeDto,
          }
        : null,
      members: members.map(
        ({ sqlId: _sql, requestFingerprint: _fingerprint, ...member }: any) => member,
      ),
      allowedCostumes: monetary ? await allowedYearbookCostumes(unit, row) : [],
      progress: row.workflow_created_at
        ? {
            status: row.progress_status || 'not_started',
            deliveryVersion: row.delivery_version || 0,
            deliveryUrl: row.delivery_url || undefined,
            photos: latest?.photos || [],
            deliveredAt: row.delivered_at,
            acceptedAt: row.accepted_at,
            acceptedDeliveryVersion: row.accepted_delivery_version,
            revisionRequests: await Promise.all(
              revisions.map(async (revision) => ({
                _id: await unit.external('revision_requests', revision.id, 'bookingworkflows'),
                note: revision.note,
                deliveryVersion: revision.delivery_version,
                at: revision.requested_at,
                resolvedAt: revision.resolved_at,
              })),
            ),
          }
        : null,
      deliveryHistory,
      changeRequest: monetary ? changes.current : null,
      changeHistory: monetary ? changes.history : [],
      feedback:
        monetary && feedback
          ? { rating: feedback.rating, comment: feedback.comment, at: feedback.submitted_at }
          : null,
      paymentInstructions: monetary ? instruction : null,
      paymentReady:
        monetary &&
        !!(instruction.bankName && instruction.accountName && instruction.accountNumber),
      events: events
        .filter(
          (event) =>
            access.operator ||
            (access.owner
              ? event.audience === 'client'
              : event.audience === 'photographer' ||
                ['photographer.assign', 'booking.expire'].includes(event.action)),
        )
        .map((event) => ({ action: event.action, message: event.message, at: event.occurred_at })),
      memberEntry: monetary ? { opened: !!row.member_entry_opened } : null,
      createdAt: row.workflow_created_at,
      updatedAt: row.workflow_updated_at,
    },
  };
}
