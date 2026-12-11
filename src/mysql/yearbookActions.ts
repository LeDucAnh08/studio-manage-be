import { isOperator, saleYearbookActions } from './salePolicy';
import { randomBytes } from 'node:crypto';
import {
  readSql,
  transaction,
  integer,
  json,
  readJson,
  SqlProblem,
  type SqlUnit,
} from './database';
import { lockActor } from './accounts';
import type { SqlActor } from './http';
import { claimCommand, commandKey, digest, advanceVersion } from './commands';
import { text, vietnamDate } from './catalog';
import { postPayment, createPaymentRequest } from './payments';
import {
  loadYearbook,
  yearbookAccess,
  yearbookDto,
  yearbookQuote,
  saveYearbookQuote,
  yearbookPayments,
  yearbookChanges,
  yearbookRoster,
  yearbookEvent,
  isYearbookAdmin,
  type YearbookRow,
} from './yearbookStore';
import { initializeYearbookWorkflow, canCollectYearbookMembers } from './yearbookRoster';
import {
  yearbookSchedule,
  resolveYearbookTeam,
  yearbookCrewAvailable,
  saveYearbookCrew,
  updateYearbookSchedule,
  parseYearbookCostumes,
  confirmYearbookOrder,
} from './yearbookResources';
import { preflightDriveDelivery, publishDriveDelivery } from './albums';
import { preflightDeliveryPhotos, publishLocalDelivery } from './deliveries';
import { enqueueServiceEmail, enqueueOrderStateEmail } from './email';

function requireState(ok: unknown, message: string, status = 409): asserts ok {
  if (!ok) throw new SqlProblem(status, message);
}
const ownerActions = [
  'quote.accept',
  'revision.request',
  'delivery.accept',
  'feedback.submit',
  'change.request',
  'change.accept',
  'change.decline',
  'change.withdraw',
  'member-link.open',
  'member-link.close',
];
const photographerActions = ['progress.update', 'delivery.revision.start'];
function quoteInput(value: any) {
  requireState(
    value && Array.isArray(value.lines) && value.lines.length >= 1 && value.lines.length <= 30,
    'Báo giá cần từ 1 đến 30 dòng.',
    400,
  );
  const lines = value.lines.map((line: any) => ({
    label: text(line?.label, 160),
    quantity: integer(line?.quantity, 'Số lượng', 1, 10000),
    unitPrice: integer(line?.unitPrice, 'Đơn giá', 0, 1000000000000),
  }));
  const total = integer(
      lines.reduce((sum: number, line: any) => sum + line.quantity * line.unitPrice, 0),
      'Tổng báo giá',
      1,
      1000000000000,
    ),
    depositRequired = integer(value.depositRequired, 'Tiền cọc', 1, total),
    schedule = yearbookSchedule(value.proposedSchedule),
    targetDays = integer(value.delivery?.targetDays, 'Hạn bàn giao', 1, 365);
  const terms = (input: any) => {
    requireState(
      Array.isArray(input) && input.length <= 30,
      'Điều khoản báo giá không hợp lệ.',
      400,
    );
    return input.map((line: any) => text(line, 1000));
  };
  return {
    lines,
    depositRequired,
    proposedSchedule: {
      shootDate: schedule.shootDate,
      startTime: schedule.startTime,
      endTime: schedule.endTime,
      location: schedule.location,
    },
    delivery: {
      targetDays,
      targetDate: new Date(
        +new Date(schedule.shootDate + 'T00:00:00+07:00') + targetDays * 86400000,
      ),
    },
    terms: terms(value.terms),
    editingTerms: terms(value.editingTerms),
  };
}
async function requestedTeam(unit: SqlUnit, row: YearbookRow, body: any, schedule: any) {
  if (Array.isArray(body.photographerIds)) return resolveYearbookTeam(unit, body.photographerIds);
  if (body.photographerId) return resolveYearbookTeam(unit, [body.photographerId]);
  if (schedule?.photographerIds) return resolveYearbookTeam(unit, schedule.photographerIds);
  if (schedule?.leadPhotographer)
    return resolveYearbookTeam(unit, [
      schedule.leadPhotographer,
      ...(schedule.supportPhotographers || []),
    ]);
  return (
    await unit.rows(
      "SELECT user_id FROM order_crew WHERE order_id=? AND phase='assigned' ORDER BY CASE role WHEN 'lead' THEN 0 ELSE 1 END,id",
      [row.id],
    )
  ).map((item) => String(item.user_id));
}
async function confirmResources(unit: SqlUnit, row: YearbookRow, body: any, user: SqlActor) {
  const { current: quote } = await yearbookQuote(unit, row.id),
    money = await yearbookPayments(unit, row.id);
  requireState(
    quote?.acceptedAt &&
      money.netReceived >= quote.depositRequired &&
      !(await unit.one('SELECT id FROM schedules WHERE order_id=?', [row.id])) &&
      ['awaiting_deposit', 'ready_to_confirm'].includes(row.lifecycle),
    'Cần báo giá được đồng ý và đủ tiền cọc trước khi chốt lịch.',
  );
  if (!row.agreement)
    requireState(
      (await yearbookRoster(unit, row)).length === row.members_count,
      'Danh sách học sinh chưa đủ sĩ số dự kiến.',
    );
  const schedule = yearbookSchedule(body.schedule || quote.proposedSchedule),
    agreed = yearbookSchedule(quote.proposedSchedule);
  requireState(
    +schedule.start === +agreed.start &&
      +schedule.end === +agreed.end &&
      schedule.location === agreed.location,
    'Lịch khác báo giá đã đồng ý; cần thực hiện yêu cầu thay đổi.',
  );
  const ids = await requestedTeam(unit, row, body, body.schedule),
    assigned = await unit.one(
      "SELECT user_id FROM order_crew WHERE order_id=? AND phase='assigned' AND role='lead'",
      [row.id],
    );
  requireState(
    !assigned || String(assigned.user_id) === ids[0],
    'Thợ phụ trách phải là thợ chính; cập nhật phân công trước.',
  );
  await updateYearbookSchedule(
    unit,
    row,
    schedule,
    ids,
    await parseYearbookCostumes(unit, row, body.costumes || [], schedule.shootDate),
    user,
  );
}
export async function recordYearbookPayment(
  unit: SqlUnit,
  row: YearbookRow,
  body: any,
  user: SqlActor,
) {
  const { current: quote } = await yearbookQuote(unit, row.id),
    changes = await yearbookChanges(unit, row.id),
    money = await yearbookPayments(unit, row.id),
    schedule = await unit.one('SELECT id FROM schedules WHERE order_id=?', [row.id]);
  const cancellation =
      row.package_reservation_status === 'expired' ||
      (row.lifecycle === 'cancelled' &&
        changes.current?.kind === 'cancel' &&
        changes.current.status === 'applied'),
    finalized =
      row.package_reservation_status === 'expired' || changes.current?.status === 'applied';
  requireState(
    quote?.acceptedAt &&
      (cancellation ||
        [
          'awaiting_deposit',
          'ready_to_confirm',
          'confirmed',
          'shooting',
          'editing',
          'delivered',
          'revision_requested',
          'accepted',
        ].includes(row.lifecycle)),
    'Cần báo giá được khách đồng ý trước khi ghi nhận tiền.',
  );
  const kind = body.kind,
    amount = integer(body.amount, 'Số tiền', 1, 100000000000),
    receivedAt = body.receivedAt ? new Date(body.receivedAt) : new Date();
  requireState(
    ['deposit', 'balance', 'refund'].includes(kind) &&
      ['cash', 'bank_transfer', 'other'].includes(body.method) &&
      Number.isFinite(+receivedAt) &&
      +receivedAt <= Date.now() + 300000,
    'Thông tin thanh toán không hợp lệ.',
    400,
  );
  requireState(
    kind === 'refund' ||
      row.package_reservation_status !== 'held' ||
      +new Date(row.package_reservation_expires_at) > Date.now(),
    'Đã hết hạn giữ lịch.',
  );
  const request = await unit.one(
    "SELECT id FROM payment_requests WHERE order_id=? AND kind='deposit' LIMIT 1",
    [row.id],
  );
  if (kind === 'deposit')
    requireState(
      !(body.method === 'bank_transfer' && request),
      'Tiền cọc chuyển khoản có QR được SePay tự đối soát để tránh ghi nhận trùng.',
    );
  const payable =
    row.package_reservation_status === 'expired'
      ? 0
      : changes.current?.status === 'applied'
        ? changes.current.finalPayable
        : quote.total;
  if (kind === 'deposit')
    requireState(
      row.lifecycle === 'awaiting_deposit' &&
        money.netReceived < quote.depositRequired &&
        amount <= quote.depositRequired - money.netReceived,
      'Chỉ ghi nhận khoản cọc còn thiếu.',
    );
  if (kind === 'balance')
    requireState(
      (cancellation || (money.netReceived >= quote.depositRequired && schedule)) &&
        amount <= Math.max(0, payable - money.netReceived),
      'Khoản thanh toán vượt phần còn phải thu.',
    );
  if (kind === 'refund')
    requireState(
      finalized && amount <= Math.max(0, money.netReceived - payable),
      'Chỉ hoàn sau thay đổi/hủy được khách đồng ý và không vượt số tiền phải hoàn.',
    );
  await postPayment(unit, {
    orderId: row.id,
    kind,
    amount,
    method: body.method,
    reference: body.reference ? text(body.reference, 120) : undefined,
    source: 'manual',
    recordedBy: user.sqlId,
    receivedAt,
  });
  const after = await yearbookPayments(unit, row.id);
  if (!cancellation && after.netReceived >= quote.depositRequired && !schedule) {
    await unit.update('yearbook_orders', 'order_id', row.id, { lifecycle: 'ready_to_confirm' });
    row.lifecycle = 'ready_to_confirm';
  }
  if (
    row.agreement &&
    row.package_reservation_status === 'held' &&
    after.netReceived >= quote.depositRequired
  )
    await confirmYearbookOrder(unit, row.id, user);
  if (!cancellation && schedule && after.netReceived === quote.total && row.accepted_at)
    await unit.update('yearbook_orders', 'order_id', row.id, { lifecycle: 'completed' });
}
async function publishYearbookDelivery(unit: SqlUnit, row: YearbookRow, body: any, user: SqlActor) {
  const version = (row.delivery_version || 0) + 1,
    local = body.deliveryPhotoIds || [],
    drive = body.driveAlbum === true;
  requireState(
    !(drive && (body.deliveryPhotoIds !== undefined || body.deliveryUrl !== undefined)),
    'Chọn một nguồn ảnh bàn giao.',
    400,
  );
  requireState(
    Array.isArray(local) && local.length <= 1000 && new Set(local).size === local.length,
    'Danh sách ảnh bàn giao không hợp lệ.',
    400,
  );
  let deliveryUrl: string | null = null;
  if (body.deliveryUrl) {
    deliveryUrl = text(body.deliveryUrl, 2000);
    try {
      requireState(
        ['http:', 'https:'].includes(new URL(deliveryUrl).protocol),
        'Đường dẫn bàn giao không hợp lệ.',
        400,
      );
    } catch {
      throw new SqlProblem(400, 'Đường dẫn bàn giao không hợp lệ.');
    }
  }
  requireState(
    drive || local.length || deliveryUrl,
    'Tải ảnh hậu kỳ hoặc nhập đường dẫn trước khi gửi bản bàn giao.',
    400,
  );
  if (drive) await publishDriveDelivery(unit, row.id, body.albumVersion, version, user.sqlId);
  else if (local.length) await publishLocalDelivery(unit, row.id, version, local, user.sqlId);
  else
    await unit.insert('deliveries', {
      order_id: row.id,
      version,
      delivery_url: deliveryUrl,
      source: null,
      delivered_by: user.sqlId,
      delivered_at: new Date(),
    });
  if (deliveryUrl)
    await unit.execute('UPDATE deliveries SET delivery_url=? WHERE order_id=? AND version=?', [
      deliveryUrl,
      row.id,
      version,
    ]);
  await unit.execute(
    "UPDATE revision_requests SET resolved_at=UTC_TIMESTAMP(3),status='resolved' WHERE order_id=? AND kind='yearbook' AND resolved_at IS NULL",
    [row.id],
  );
  await unit.update('yearbook_orders', 'order_id', row.id, {
    delivery_version: version,
    delivery_url: deliveryUrl,
    delivered_at: new Date(),
    accepted_at: null,
    accepted_delivery_version: null,
  });
  await enqueueServiceEmail(unit, row.id, 'photos_delivered', version);
}
export async function runYearbookAction(
  orderValue: string,
  currentUser: SqlActor,
  body: any,
  keyValue: string,
) {
  const key = commandKey(keyValue),
    action = text(body?.action, 100),
    fingerprint = digest({ ...body, expectedVersion: undefined });
  let token: string | undefined;
  if (action === 'progress.update' && body.status === 'delivered') {
    const preflight = await readSql(async (unit) => {
      const row = await loadYearbook(unit, orderValue),
        access = await yearbookAccess(unit, row, currentUser);
      requireState(access.admin || access.assigned, 'Chỉ ekip được bàn giao ảnh.', 403);
      const prior = await unit.one(
        'SELECT fingerprint FROM command_receipts WHERE scope=? AND dedupe_key=?',
        [
          'workflow',
          `${await unit.external('orders', row.id, 'bookings')}:${currentUser._id}:${key}`,
        ],
      );
      if (prior) requireState(prior.fingerprint === fingerprint, 'Khóa đã dùng cho nội dung khác.');
      return { orderId: row.id, replay: !!prior };
    });
    if (!preflight.replay) {
      if (body.driveAlbum === true)
        await preflightDriveDelivery(preflight.orderId, body.albumVersion);
      if (body.deliveryPhotoIds !== undefined)
        await preflightDeliveryPhotos(preflight.orderId, body.deliveryPhotoIds);
    }
  }
  const orderId = await transaction(async (unit) => {
    const user = await lockActor(unit, currentUser),
      row = await loadYearbook(unit, orderValue, true),
      access = await yearbookAccess(unit, row, user);
    requireState(
      access.admin ||
        (user.roles.includes(7) && (saleYearbookActions as readonly string[]).includes(action)) ||
        (access.owner && ownerActions.includes(action)) ||
        (access.assigned && photographerActions.includes(action)),
      'Bạn không có quyền thực hiện thao tác này.',
      403,
    );
    const priorKey = `${await unit.external('orders', row.id, 'bookings')}:${user._id}:${key}`;
    if (
      !(await claimCommand(unit, {
        scope: 'workflow',
        dedupeKey: priorKey,
        fingerprint,
        orderId: row.id,
        actorId: user.sqlId,
        action,
      }))
    )
      return row.id;
    requireState(
      row.intake_status !== 'cancelled' ||
        (action === 'payment.record' &&
          body.kind === 'refund' &&
          row.package_reservation_status === 'expired'),
      row.cancellation_reason || 'Yêu cầu đã hủy.',
    );
    requireState(
      Number.isSafeInteger(body.expectedVersion) && body.expectedVersion === row.version,
      'Dữ liệu đã thay đổi. Tải lại trước khi thực hiện.',
    );
    await initializeYearbookWorkflow(unit, row);
    const operator = () =>
        requireState(isOperator(user), 'Chỉ nhân sự điều phối được thao tác.', 403),
      admin = () =>
        requireState(access.admin, 'Chỉ quản trị viên được thực hiện thao tác này.', 403),
      owner = () => requireState(access.owner, 'Chỉ người đặt được thực hiện thao tác này.', 403);
    const { current: quote } = await yearbookQuote(unit, row.id),
      changes = await yearbookChanges(unit, row.id),
      money = await yearbookPayments(unit, row.id),
      schedule = await unit.one('SELECT * FROM schedules WHERE order_id=?', [row.id]);
    switch (action) {
      case 'package.approve': {
        operator();
        requireState(
          row.agreement &&
            row.intake_status === 'pending' &&
            +new Date(row.requested_start_at) > Date.now(),
          'Yêu cầu đã được xử lý hoặc thời gian chụp đã qua.',
        );
        const team = await requestedTeam(unit, row, body, null),
          minimum = row.packageSnapshot.studentsPerCrew
            ? Math.ceil(row.members_count / row.packageSnapshot.studentsPerCrew)
            : 1;
        requireState(
          team.length >= minimum,
          `Cần phân công ít nhất ${minimum} thợ trước khi duyệt giữ lịch.`,
        );
        await yearbookCrewAvailable(
          unit,
          team,
          row.requested_start_at,
          row.requested_end_at,
          row.id,
        );
        const start = new Date(row.requested_start_at),
          end = new Date(row.requested_end_at),
          day = vietnamDate(start),
          days = row.packageSnapshot.deliveryDays || 14;
        await saveYearbookQuote(
          unit,
          row,
          {
            lines: [
              {
                label: `Gói ${row.packageSnapshot.name}`,
                quantity: row.members_count,
                unitPrice: row.packageSnapshot.pricePerMember,
              },
            ],
            depositRequired: row.agreement.depositRequired,
            proposedSchedule: {
              shootDate: day,
              startTime: new Date(+start + 25200000).toISOString().slice(11, 16),
              endTime: new Date(+end + 25200000).toISOString().slice(11, 16),
              location: row.location,
            },
            delivery: {
              targetDays: days,
              targetDate: new Date(+new Date(day + 'T00:00:00+07:00') + days * 86400000),
            },
            terms: row.agreement.terms,
            editingTerms: row.agreement.editingTerms,
          },
          user,
          true,
        );
        const expires = new Date(Math.min(Date.now() + row.agreement.holdHours * 3600000, +start));
        await saveYearbookCrew(unit, row, team, 'package_hold', 'held', start, end, expires);
        await unit.update('yearbook_orders', 'order_id', row.id, {
          intake_status: 'approved',
          lifecycle: 'awaiting_deposit',
          reviewed_by: user.sqlId,
          reviewed_at: new Date(),
          review_note: text(
            body.note || 'Studio đã duyệt và giữ lịch tạm theo gói đã xác nhận.',
            2000,
          ),
          package_reservation_status: 'held',
          package_reservation_expires_at: expires,
        });
        if (process.env.SEPAY_ENABLED === 'true' && row.agreement.depositRequired > 0)
          await createPaymentRequest(unit, {
            orderId: row.id,
            kind: 'deposit',
            amount: row.agreement.depositRequired,
            expiresAt: expires,
            reference: 'YUME' + randomBytes(8).toString('hex').toUpperCase(),
          });
        await enqueueServiceEmail(unit, row.id, 'service_approved');
        break;
      }
      case 'photographer.assign': {
        operator();
        requireState(
          row.intake_status !== 'rejected' &&
            ['intake', 'quoting', 'awaiting_deposit', 'ready_to_confirm', 'confirmed'].includes(
              row.lifecycle,
            ) &&
            !['requested', 'proposed', 'accepted'].includes(changes.current?.status),
          'Chỉ đổi ekip trước khi chụp và khi không có yêu cầu thay đổi đang xử lý.',
        );
        const team = await requestedTeam(unit, row, body, null),
          range = schedule
            ? { start: new Date(schedule.start_at), end: new Date(schedule.end_at) }
            : quote
              ? yearbookSchedule(quote.proposedSchedule)
              : { start: new Date(row.requested_start_at), end: new Date(row.requested_end_at) };
        if (row.package_reservation_status)
          requireState(
            team.length >=
              (row.packageSnapshot.studentsPerCrew
                ? Math.ceil(row.members_count / row.packageSnapshot.studentsPerCrew)
                : 1),
            'Ekip mới chưa đủ số thợ theo gói.',
          );
        await yearbookCrewAvailable(unit, team, range.start, range.end, row.id);
        await saveYearbookCrew(unit, row, team);
        if (row.package_reservation_status === 'held')
          await saveYearbookCrew(
            unit,
            row,
            team,
            'package_hold',
            'held',
            range.start,
            range.end,
            new Date(row.package_reservation_expires_at),
          );
        if (schedule) {
          requireState(
            ['pending', 'confirmed'].includes(schedule.status),
            'Lịch đã kết thúc hoặc hủy.',
          );
          const previousCrew = await unit.rows(
            "SELECT user_id,role FROM schedule_crew WHERE schedule_id=? ORDER BY CASE role WHEN 'lead' THEN 0 ELSE 1 END,user_id",
            [schedule.id],
          );
          await unit.execute('DELETE FROM schedule_crew WHERE schedule_id=?', [schedule.id]);
          for (const [index, id] of team.entries())
            await unit.execute(
              'INSERT INTO schedule_crew(schedule_id,user_id,role) VALUES (?,?,?)',
              [schedule.id, id, index === 0 ? 'lead' : 'support'],
            );
          await saveYearbookCrew(unit, row, team, 'resource', 'confirmed', range.start, range.end);
          if (
            schedule.status === 'confirmed' &&
            JSON.stringify(
              previousCrew.map((person) => `${person.role}:${person.user_id}`).sort(),
            ) !==
              JSON.stringify(
                team.map((id, index) => `${index === 0 ? 'lead' : 'support'}:${id}`).sort(),
              )
          )
            await enqueueOrderStateEmail(
              unit,
              row.id,
              'order_changed',
              `crew:${row.version + 1}`,
              'Studio đã cập nhật ekip phụ trách lịch chụp.',
            );
        }
        break;
      }
      case 'quote.propose':
        operator();
        requireState(
          row.intake_status === 'approved' &&
            !row.agreement &&
            !money.entries.length &&
            !quote?.acceptedAt,
          'Chỉ báo giá lại đơn tư vấn chưa được chấp nhận và chưa ghi nhận tiền.',
        );
        await saveYearbookQuote(unit, row, quoteInput(body.quote), user);
        await unit.update('yearbook_orders', 'order_id', row.id, {
          lifecycle: 'quoting',
          progress_status: 'not_started',
          accepted_at: null,
        });
        break;
      case 'quote.accept':
        owner();
        requireState(
          row.intake_status === 'approved' && quote && !quote.acceptedAt,
          'Không có báo giá hiện hành để đồng ý.',
        );
        await unit.update('quotes', 'id', quote.id, {
          accepted_by: user.sqlId,
          accepted_at: new Date(),
        });
        await unit.update('yearbook_orders', 'order_id', row.id, { lifecycle: 'awaiting_deposit' });
        break;
      case 'payment.record':
        admin();
        await recordYearbookPayment(unit, row, body, user);
        break;
      case 'resources.confirm':
        operator();
        await confirmResources(unit, row, body, user);
        break;
      case 'resources.costumes': {
        operator();
        requireState(
          row.agreement && row.lifecycle === 'confirmed' && schedule,
          'Chỉ chuẩn bị trang phục cho lịch gói đã chốt trước khi chụp.',
        );
        const proposed = yearbookSchedule(quote!.proposedSchedule),
          ids = (
            await unit.rows(
              "SELECT user_id FROM schedule_crew WHERE schedule_id=? ORDER BY CASE role WHEN 'lead' THEN 0 ELSE 1 END",
              [schedule.id],
            )
          ).map((entry) => String(entry.user_id));
        await updateYearbookSchedule(
          unit,
          row,
          proposed,
          ids,
          await parseYearbookCostumes(unit, row, body.costumes, proposed.shootDate),
          user,
        );
        break;
      }
      case 'progress.update': {
        const allowed: Record<string, string[]> = {
          confirmed: ['shooting'],
          shooting: ['editing'],
          editing: ['delivered'],
          revision_requested: ['editing'],
        };
        requireState(
          schedule && allowed[row.lifecycle]?.includes(body.status),
          'Tiến độ không theo đúng trạng thái hiện hành.',
        );
        if (body.status === 'shooting') {
          if (row.agreement)
            requireState(
              (await yearbookRoster(unit, row)).length === row.members_count,
              'Cần đủ danh sách học sinh trước khi bắt đầu chụp.',
            );
          const ids = (
            await unit.rows('SELECT user_id FROM schedule_crew WHERE schedule_id=?', [schedule.id])
          ).map((item) => String(item.user_id));
          await yearbookCrewAvailable(
            unit,
            ids,
            new Date(schedule.start_at),
            new Date(schedule.end_at),
            row.id,
          );
        }
        if (body.status === 'delivered') await publishYearbookDelivery(unit, row, body, user);
        await unit.update('yearbook_orders', 'order_id', row.id, {
          progress_status: body.status,
          lifecycle: body.status,
        });
        break;
      }
      case 'delivery.revision.start':
      case 'revision.request': {
        if (action === 'revision.request') owner();
        const note = text(body.note, 2000);
        requireState(
          row.lifecycle === 'delivered' &&
            row.progress_status === 'delivered' &&
            body.deliveryVersion === row.delivery_version,
          'Chỉ yêu cầu chỉnh sửa bản bàn giao hiện tại đang chờ nghiệm thu.',
        );
        await unit.insert('revision_requests', {
          order_id: row.id,
          kind: 'yearbook',
          delivery_version: row.delivery_version,
          note,
          requested_by: user.sqlId,
          requested_at: new Date(),
        });
        await unit.update('yearbook_orders', 'order_id', row.id, {
          lifecycle: 'revision_requested',
          accepted_at: null,
          accepted_delivery_version: null,
        });
        break;
      }
      case 'delivery.accept':
        owner();
        requireState(
          row.lifecycle === 'delivered' &&
            row.progress_status === 'delivered' &&
            body.deliveryVersion === row.delivery_version,
          'Bản bàn giao không còn hiện hành.',
        );
        await unit.update('yearbook_orders', 'order_id', row.id, {
          accepted_at: new Date(),
          accepted_delivery_version: row.delivery_version,
          lifecycle: money.netReceived === (quote?.total || 0) ? 'completed' : 'accepted',
        });
        await unit.execute(
          'UPDATE deliveries SET accepted_at=UTC_TIMESTAMP(3) WHERE order_id=? AND version=?',
          [row.id, row.delivery_version],
        );
        break;
      case 'feedback.submit':
        owner();
        requireState(
          row.lifecycle === 'completed' &&
            !(await unit.one('SELECT id FROM feedback WHERE order_id=?', [row.id])),
          'Chỉ gửi đánh giá một lần sau khi đơn hoàn tất.',
        );
        await unit.insert('feedback', {
          order_id: row.id,
          class_id: row.class_id || null,
          phone: row.phone,
          rating: integer(body.rating, 'Đánh giá', 1, 5),
          comment: text(body.comment || '', 2000, false),
          is_read: false,
          submitted_at: new Date(),
          created_at: new Date(),
          updated_at: new Date(),
        });
        break;
      case 'change.request': {
        owner();
        const kind = body.kind,
          stages =
            kind === 'change'
              ? ['awaiting_deposit', 'ready_to_confirm', 'confirmed']
              : [
                  'awaiting_deposit',
                  'ready_to_confirm',
                  'confirmed',
                  'shooting',
                  'editing',
                  'delivered',
                  'revision_requested',
                  'accepted',
                ];
        requireState(
          quote?.acceptedAt &&
            ['change', 'cancel'].includes(kind) &&
            stages.includes(row.lifecycle) &&
            !['requested', 'proposed'].includes(changes.current?.status),
          'Yêu cầu thay đổi hoặc hủy không phù hợp trạng thái hiện tại.',
        );
        requireState(
          !body.proposed || (typeof body.proposed === 'object' && !Array.isArray(body.proposed)),
          'Thông tin đề xuất không hợp lệ.',
          400,
        );
        await unit.execute(
          'UPDATE order_changes SET is_current=0 WHERE order_id=? AND is_current=1',
          [row.id],
        );
        await unit.insert('order_changes', {
          order_id: row.id,
          kind,
          status: 'requested',
          is_current: true,
          requested: json(body.proposed || {}),
          note: text(body.note || '', 2000, false),
          requested_by: user.sqlId,
          previous_lifecycle: row.lifecycle,
          requested_at: new Date(),
        });
        await unit.update('yearbook_orders', 'order_id', row.id, { lifecycle: 'change_pending' });
        break;
      }
      case 'change.propose': {
        operator();
        const change = changes.current;
        requireState(
          change && change._id === String(body.requestId) && change.status === 'requested',
          'Yêu cầu thay đổi không còn hiện hành.',
        );
        requireState(
          body.proposed && typeof body.proposed === 'object' && !Array.isArray(body.proposed),
          'Cần nội dung đề xuất hợp lệ.',
          400,
        );
        const finalPayable = integer(
          body.finalPayable ?? body.proposed.finalPayable,
          'Giá trị sau thay đổi',
          0,
          1000000000000,
        );
        requireState(
          change.kind !== 'cancel' || finalPayable <= quote!.total,
          'Giá trị hủy không được vượt giá trị hợp đồng.',
          400,
        );
        const proposed = { ...body.proposed, finalPayable };
        if (change.kind === 'change') {
          const parsed = yearbookSchedule(proposed.schedule);
          proposed.schedule = {
            shootDate: parsed.shootDate,
            startTime: parsed.startTime,
            endTime: parsed.endTime,
            location: parsed.location,
          };
        }
        requireState(
          Array.isArray(body.terms) && body.terms.length <= 30,
          'Điều khoản đề xuất không hợp lệ.',
          400,
        );
        await unit.update('order_changes', 'id', change.id, {
          proposed: json(proposed),
          final_payable: finalPayable,
          refund_due: Math.max(0, money.netReceived - finalPayable),
          price_delta: finalPayable - quote!.total,
          terms: json(body.terms.map((term: any) => text(term, 1000))),
          proposed_by: user.sqlId,
          proposed_at: new Date(),
          status: 'proposed',
        });
        break;
      }
      case 'change.accept': {
        owner();
        const change = changes.current;
        requireState(
          change && change._id === String(body.requestId) && change.status === 'proposed',
          'Không có đề xuất hiện hành để đồng ý.',
        );
        if (change.kind === 'cancel') {
          await unit.execute(
            "UPDATE schedules SET status='cancelled',updated_at=UTC_TIMESTAMP(3) WHERE order_id=?",
            [row.id],
          );
          await unit.execute(
            "UPDATE costume_reservations SET status='released',released_at=UTC_TIMESTAMP(3) WHERE order_id=? AND status IN ('temporary','held','approved','confirmed')",
            [row.id],
          );
          await unit.execute(
            "UPDATE order_crew SET status='released' WHERE order_id=? AND phase='package_hold' AND status='held'",
            [row.id],
          );
          await unit.update('yearbook_orders', 'order_id', row.id, {
            lifecycle: 'cancelled',
            member_entry_opened: false,
            package_reservation_status:
              row.package_reservation_status === 'held'
                ? 'released'
                : row.package_reservation_status,
          });
        } else {
          const proposed = change.proposed,
            next = {
              ...quote,
              lines: [
                {
                  label: `Thay đổi đã chấp nhận ${change._id.slice(-6)}`,
                  quantity: 1,
                  unitPrice: change.finalPayable,
                },
              ],
              depositRequired: Math.min(quote!.depositRequired, change.finalPayable),
              terms: [...new Set([...quote!.terms, ...change.terms])],
              proposedSchedule: proposed.schedule || quote!.proposedSchedule,
            };
          if (proposed.schedule && schedule) {
            const parsed = yearbookSchedule(proposed.schedule),
              ids = await requestedTeam(unit, row, proposed, proposed.schedule),
              items =
                proposed.costumes === undefined
                  ? (
                      await unit.rows(
                        "SELECT * FROM costume_reservations WHERE order_id=? AND phase='workflow' AND status IN ('confirmed','approved')",
                        [row.id],
                      )
                    ).map((item) => ({
                      costumeId: item.costume_id,
                      size: item.size,
                      quantity: item.quantity,
                      receiveDate: item.receive_date,
                      returnDate: item.return_date,
                    }))
                  : await parseYearbookCostumes(unit, row, proposed.costumes, parsed.shootDate);
            await updateYearbookSchedule(unit, row, parsed, ids, items, user);
          }
          if (proposed.schedule && row.package_reservation_status === 'held') {
            const range = yearbookSchedule(proposed.schedule),
              ids = await requestedTeam(unit, row, {}, null);
            await yearbookCrewAvailable(unit, ids, range.start, range.end, row.id);
            const expiry = new Date(
              Math.min(+new Date(row.package_reservation_expires_at), +range.start),
            );
            requireState(+expiry > Date.now(), 'Đã hết hạn giữ lịch tạm.');
            await saveYearbookCrew(
              unit,
              row,
              ids,
              'package_hold',
              'held',
              range.start,
              range.end,
              expiry,
            );
            await unit.update('yearbook_orders', 'order_id', row.id, {
              package_reservation_expires_at: expiry,
            });
          }
          await saveYearbookQuote(unit, row, next, user, true);
          await unit.update('yearbook_orders', 'order_id', row.id, {
            lifecycle: change.previousLifecycle || 'confirmed',
          });
          if (
            row.package_reservation_status === 'held' &&
            money.netReceived >= next.depositRequired
          )
            await confirmYearbookOrder(unit, row.id, user);
        }
        await unit.update('order_changes', 'id', change.id, {
          status: 'applied',
          accepted_by: user.sqlId,
          accepted_at: new Date(),
        });
        await enqueueOrderStateEmail(
          unit,
          row.id,
          change.kind === 'cancel' ? 'order_cancelled' : 'order_changed',
          `change:${change.id}`,
          change.note || 'Thay đổi đã được hai bên đồng ý và áp dụng.',
        );
        break;
      }
      case 'change.decline':
      case 'change.withdraw': {
        if (action === 'change.withdraw') owner();
        const change = changes.current;
        requireState(
          change &&
            change._id === String(body.requestId) &&
            ['requested', 'proposed'].includes(change.status),
          'Yêu cầu thay đổi không còn chờ xử lý.',
        );
        requireState(
          access.operator || action === 'change.withdraw' || change.status === 'proposed',
          'Studio cần gửi đề xuất trước khi khách từ chối.',
        );
        await unit.update('order_changes', 'id', change.id, { status: 'declined' });
        await unit.update('yearbook_orders', 'order_id', row.id, {
          lifecycle: change.previousLifecycle || 'confirmed',
        });
        break;
      }
      case 'member-link.open':
        requireState(
          canCollectYearbookMembers(row, quote, schedule),
          'Chỉ mở nhập học sinh ở giai đoạn cho phép.',
        );
        token = randomBytes(32).toString('base64url');
        await unit.update('yearbook_orders', 'order_id', row.id, {
          member_entry_opened: true,
          member_entry_token_hash: digest(token),
          member_entry_opened_at: new Date(),
          member_entry_closed_at: null,
        });
        break;
      case 'member-link.close':
        requireState(row.member_entry_opened, 'Liên kết nhập học sinh đã đóng.');
        await unit.update('yearbook_orders', 'order_id', row.id, {
          member_entry_opened: false,
          member_entry_closed_at: new Date(),
        });
        break;
      default:
        throw new SqlProblem(400, 'Thao tác workflow không được hỗ trợ.');
    }
    await yearbookEvent(
      unit,
      row,
      action,
      (
        {
          'photographer.assign': 'Studio đã cập nhật ekip phụ trách.',
          'package.approve': 'Studio đã duyệt gói và giữ lịch tạm; vui lòng đặt đủ cọc đúng hạn.',
          'quote.propose': 'Studio đã gửi báo giá và lịch dự kiến.',
          'quote.accept': 'Khách hàng đã đồng ý báo giá.',
          'payment.record': 'Đã ghi nhận khoản thanh toán.',
          'progress.update': `Đã cập nhật tiến độ: ${body.status}.`,
          'delivery.accept': 'Khách hàng đã nghiệm thu bản bàn giao.',
          'member-link.open': 'Đã mở liên kết nhập thông tin học sinh.',
          'member-link.close': 'Đã đóng liên kết nhập thông tin học sinh.',
        } as Record<string, string>
      )[action] || 'Đã cập nhật yêu cầu dịch vụ.',
      access.operator ? 'client' : 'admin',
      user,
    );
    await advanceVersion(unit, row.id, body.expectedVersion);
    await unit.update('yearbook_orders', 'order_id', row.id, { workflow_updated_at: new Date() });
    return row.id;
  }, true);
  const dto = await readSql(async (unit) =>
    yearbookDto(unit, await loadYearbook(unit, orderId), currentUser),
  );
  if (token)
    dto.workflow.memberEntry = {
      opened: true,
      url: `/api/public/member-intake/${encodeURIComponent(token)}`,
      token,
      expiresAt: null,
    } as any;
  return dto;
}

export async function expireYearbookBookings(now = new Date()) {
  const cutoff = new Date(vietnamDate(now) + 'T00:00:00+07:00');
  const ids = await readSql((unit) =>
    unit.rows(
      "SELECT order_id FROM yearbook_orders WHERE (intake_status='pending' AND requested_start_at<?) OR (package_reservation_status='held' AND package_reservation_expires_at<=?)",
      [cutoff, now],
    ),
  );
  let count = 0;
  for (const candidate of ids) {
    const changed = await transaction(async (unit) => {
      const row = await loadYearbook(unit, String(candidate.order_id), true),
        quote = await yearbookQuote(unit, row.id),
        money = await yearbookPayments(unit, row.id),
        schedule = await unit.one('SELECT id FROM schedules WHERE order_id=?', [row.id]);
      if (schedule) return false;
      const held =
        row.package_reservation_status === 'held' &&
        +new Date(row.package_reservation_expires_at) <= +now &&
        row.agreement &&
        row.intake_status === 'approved' &&
        money.netReceived < (quote.current?.depositRequired ?? Infinity);
      const pending =
        row.intake_status === 'pending' &&
        +new Date(row.requested_start_at) < +cutoff &&
        (!row.lifecycle || row.lifecycle === 'intake') &&
        !quote.current &&
        !money.entries.length;
      if (!held && !pending) return false;
      const reason = held
        ? 'Tự động hủy vì hết hạn giữ lịch mà chưa ghi nhận đủ tiền cọc. Số tiền đã ghi nhận sẽ được đối soát hoàn lại.'
        : 'Tự động hủy vì đã quá ngày chụp dự kiến mà yêu cầu chưa được duyệt.';
      await unit.update('yearbook_orders', 'order_id', row.id, {
        intake_status: 'cancelled',
        lifecycle: row.workflow_created_at ? 'cancelled' : null,
        cancelled_at: now,
        cancellation_reason: reason,
        member_entry_opened: false,
        member_entry_closed_at: now,
        package_reservation_status: held ? 'expired' : row.package_reservation_status,
        workflow_updated_at: row.workflow_created_at ? now : null,
      });
      await unit.execute(
        "UPDATE costume_reservations SET status='released',released_at=?,release_reason=? WHERE order_id=? AND status IN ('temporary','held','approved')",
        [now, reason, row.id],
      );
      await unit.execute(
        "UPDATE order_crew SET status='expired' WHERE order_id=? AND phase='package_hold' AND status='held'",
        [row.id],
      );
      for (const audience of ['client', 'admin'])
        await yearbookEvent(
          unit,
          row,
          held ? 'package.expire' : 'booking.expire',
          reason,
          audience,
          undefined,
          'booking',
        );
      if (row.workflow_created_at)
        await yearbookEvent(unit, row, held ? 'package.expire' : 'booking.expire', reason);
      await advanceVersion(unit, row.id, row.version);
      await enqueueOrderStateEmail(
        unit,
        row.id,
        'order_cancelled',
        `expiry:${row.version + 1}`,
        reason,
      );
      return true;
    }, true);
    if (changed) count++;
  }
  return count;
}
