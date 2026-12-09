import { isOperator } from './salePolicy';
import { Router } from 'express';
import { enqueueServiceEmail } from './email';
import {
  readSql,
  transaction,
  integer,
  json,
  readJson,
  entityId,
  externalAliases,
  SqlProblem,
  type SqlUnit,
} from './database';
import { sqlProtect, lockActor } from './accounts';
import { actor, handle, roles, type SqlActor } from './http';
import { sendResponse } from '../utils/response';
import { requireClientPortal } from '../middleware/featureFlags';
import { text, vietnamDate, packageDto } from './catalog';
import { digest, commandKey, claimCommand, advanceVersion } from './commands';
import {
  loadYearbook,
  yearbookAccess,
  yearbookDto,
  yearbookQuote,
  yearbookPayments,
  yearbookChanges,
  yearbookRoster,
  yearbookEvent,
  isYearbookAdmin,
  yearbookStageSql,
  allowedYearbookCostumes,
  type YearbookRow,
} from './yearbookStore';
import {
  normalizeYearbookMember,
  replaceYearbookRoster,
  canCollectYearbookMembers,
  submitYearbookMember,
} from './yearbookRoster';
import { runYearbookAction, expireYearbookBookings } from './yearbookActions';
import { parseYearbookCostumes, yearbookCostumesAvailable } from './yearbookResources';

export { confirmYearbookOrder } from './yearbookResources';
export { expireYearbookBookings } from './yearbookActions';
function requireState(ok: unknown, message: string, status = 409): asserts ok {
  if (!ok) throw new SqlProblem(status, message);
}
export function readAgreement(
  input: any,
  pkg: Record<string, any>,
  members: number,
  start: Date,
  end: Date,
) {
  if (input === undefined) return null;
  requireState(
    input && typeof input === 'object' && !Array.isArray(input) && input.accepted === true,
    'Vui lòng đồng ý thông tin gói và tiền cọc.',
    400,
  );
  requireState(
    input.pricePerMember === pkg.pricePerMember &&
      input.depositPercent === pkg.depositPercent &&
      input.holdHours === pkg.depositHoldHours &&
      input.detailsVersion === pkg.detailsVersion &&
      (!pkg.updatedAt || input.updatedAt === new Date(pkg.updatedAt).toISOString()),
    'Thông tin gói đã thay đổi. Tải lại, kiểm tra giá và xác nhận lại.',
  );
  requireState(
    vietnamDate(start) === vietnamDate(end) &&
      !start.getUTCSeconds() &&
      !end.getUTCSeconds() &&
      !start.getUTCMilliseconds() &&
      !end.getUTCMilliseconds(),
    'Đơn theo gói cần cùng một ngày và giờ chính xác đến phút.',
    400,
  );
  const total = integer(pkg.pricePerMember * members, 'Tổng tiền gói', 1, 1000000000000),
    depositPercent = integer(pkg.depositPercent, 'Tỷ lệ cọc', 1, 100),
    holdHours = integer(pkg.depositHoldHours, 'Thời hạn giữ', 1, 168),
    details = pkg.details || {};
  return {
    version: 1,
    total,
    depositRequired: Math.ceil((total * depositPercent) / 100),
    depositPercent,
    holdHours,
    detailsVersion: pkg.detailsVersion,
    acceptedAt: new Date(),
    terms: [
      `Giá gói ${pkg.pricePerMember.toLocaleString('vi-VN')} đ/người × ${members} thành viên.`,
      `Đặt cọc ${depositPercent}%; giữ lịch ${holdHours} giờ sau khi studio duyệt, tối đa đến giờ chụp.`,
      'Hết hạn chưa đủ cọc: tự hủy, giải phóng lịch và hoàn lại số tiền đã ghi nhận theo đối soát.',
      ...[
        'deliverables',
        'shootScope',
        'pricingConditions',
        'depositPolicy',
        'cancellationPolicy',
        'priceNotes',
      ].flatMap((key) =>
        typeof details[key] === 'string' && details[key].trim() ? [details[key].trim()] : [],
      ),
    ],
    editingTerms: [
      pkg.editingScope === 'partial' ? 'Hậu kỳ ảnh chọn lọc' : 'Hậu kỳ toàn bộ ảnh đạt chất lượng',
    ],
  };
}
async function bookingRecordDto(unit: SqlUnit, row: YearbookRow, user: SqlActor) {
  const dto = await yearbookDto(unit, row, user),
    access = await yearbookAccess(unit, row, user),
    holds = await unit.rows(
      "SELECT * FROM costume_reservations WHERE order_id=? AND phase='intake' ORDER BY id",
      [row.id],
    );
  return {
    ...dto.booking,
    client: await unit.external('users', row.client_id, 'users'),
    package: await unit.external('yearbook_packages', row.package_id, 'packages'),
    packageSnapshot: row.packageSnapshot,
    students: row.intakeStudents,
    reviewNote: row.review_note || '',
    assignedPhotographer: dto.workflow.assignedPhotographer,
    assignedSupportPhotographers: dto.workflow.assignedSupportPhotographers,
    events: (
      await unit.rows(
        "SELECT * FROM order_events WHERE order_id=? AND source='booking' AND audience=? ORDER BY occurred_at,id",
        [row.id, access.admin ? 'admin' : 'client'],
      )
    ).map((event) => ({
      _id: String(event.id),
      audience: event.audience,
      message: event.message,
      at: event.occurred_at,
    })),
    costumeSelections: await Promise.all(
      holds.map(async (hold) => ({
        costumeId: await unit.external('costumes', hold.costume_id, 'costumes'),
        name: hold.name_snapshot || '',
        typeId: hold.type_id_snapshot || undefined,
        typeName: hold.type_name_snapshot || '',
        size: hold.size,
        quantity: hold.quantity,
      })),
    ),
    costumeHold: holds[0]
      ? {
          status:
            holds[0].status === 'temporary' && +new Date(holds[0].expires_at) <= Date.now()
              ? 'expired'
              : holds[0].status,
          receiveDate: holds[0].receive_date,
          returnDate: holds[0].return_date,
          expiresAt: holds[0].expires_at,
          releasedAt: holds[0].released_at,
          releaseReason: holds[0].release_reason,
        }
      : null,
  };
}
export async function yearbookFeed(
  unit: SqlUnit,
  user: SqlActor,
  options: {
    page?: unknown;
    limit?: unknown;
    stage?: unknown;
    view?: unknown;
    status?: unknown;
    photographerOnly?: boolean;
  } = {},
) {
  const page = integer(options.page ?? 1, 'Trang', 1, 100000),
    limit = integer(options.limit ?? 20, 'Số bản ghi', 1, 100),
    where = ["o.service_type='yearbook'"],
    values: unknown[] = [];
  if (user.roles.includes(6)) {
    where.push('o.client_id=?');
    values.push(user.sqlId);
  } else if (!isOperator(user) || options.photographerOnly) {
    where.push(
      "EXISTS(SELECT 1 FROM order_crew crew WHERE crew.order_id=o.id AND crew.user_id=? AND crew.phase IN ('assigned','resource'))",
    );
    values.push(user.sqlId);
  }
  if (options.status !== undefined) {
    requireState(
      ['pending', 'approved', 'rejected', 'cancelled'].includes(String(options.status)),
      'Trạng thái lọc không hợp lệ.',
      400,
    );
    where.push('y.intake_status=?');
    values.push(options.status);
  }
  if (options.stage !== undefined && options.stage !== '') {
    requireState(
      [
        'pending',
        'awaiting_confirmation',
        'confirmed',
        'active',
        'editing',
        'delivered',
        'completed',
        'cancelled',
        'rejected',
      ].includes(String(options.stage)),
      'Giai đoạn đơn không hợp lệ.',
      400,
    );
    where.push(yearbookStageSql() + '=?');
    values.push(options.stage);
  }
  const view = options.view ?? '';
  requireState(
    ['', 'active', 'completed', 'cancelled', 'rejected'].includes(String(view)),
    'Bộ lọc đơn không hợp lệ.',
    400,
  );
  if (view === 'completed') where.push("y.lifecycle='completed'");
  if (view === 'cancelled') where.push("(y.intake_status='cancelled' OR y.lifecycle='cancelled')");
  if (view === 'rejected') where.push("y.intake_status='rejected'");
  if (view === 'active')
    where.push(
      "y.intake_status NOT IN ('cancelled','rejected') AND COALESCE(y.lifecycle,'intake') NOT IN ('cancelled','completed')",
    );
  const from =
    'FROM orders o JOIN yearbook_orders y ON y.order_id=o.id LEFT JOIN schedules s ON s.order_id=o.id LEFT JOIN quotes q ON q.order_id=o.id AND q.is_current=1 JOIN yearbook_packages pkg ON pkg.id=y.package_id LEFT JOIN order_changes change_row ON change_row.order_id=o.id AND change_row.is_current=1 WHERE ' +
    where.join(' AND ');
  const total = Number((await unit.one('SELECT COUNT(*) AS total ' + from, values))!.total);
  const rows = await unit.rows(
    `SELECT o.*,y.*,s.shoot_date,s.start_at AS confirmed_start,s.end_at AS confirmed_end,s.legacy_start_time,s.legacy_end_time,q.proposed_schedule,pkg.details,${yearbookStageSql()} AS stage,
    COALESCE((SELECT SUM(CASE WHEN p.kind='refund' THEN -p.amount ELSE p.amount END) FROM payments p WHERE p.order_id=o.id),0) AS net_received,
    CASE WHEN y.package_reservation_status='expired' THEN 0 WHEN change_row.status='applied' AND change_row.final_payable IS NOT NULL THEN change_row.final_payable ELSE COALESCE((SELECT SUM(l.quantity*l.unit_price) FROM quote_lines l WHERE l.quote_id=q.id),0) END AS payable
    ${from} ORDER BY o.updated_at DESC,o.id DESC LIMIT ? OFFSET ?`,
    [...values, limit, (page - 1) * limit],
  );
  const crew = rows.length
    ? await unit.rows(
        `SELECT c.order_id,c.role,u.id,u.name,u.username FROM order_crew c JOIN users u ON u.id=c.user_id WHERE c.order_id IN (${rows.map(() => '?').join(',')}) AND c.phase='assigned' ORDER BY c.id`,
        rows.map((row) => row.id),
      )
    : [];
  const orderIds = await externalAliases(
    unit,
    'orders',
    rows.map((row) => String(row.id)),
    'bookings',
  );
  const userIds = await externalAliases(
    unit,
    'users',
    [...rows.map((row) => String(row.client_id)), ...crew.map((person) => String(person.id))],
    'users',
  );
  const data = rows.map((row) => {
    const snapshot = readJson<Record<string, any>>(row.package_snapshot, {}),
      details = readJson<Record<string, any>>(row.details, {}),
      proposed = readJson<Record<string, any>>(row.proposed_schedule, {}),
      team = crew.filter((person) => String(person.order_id) === String(row.id));
    const person = (value: any) =>
      value
        ? {
            _id: userIds.get(String(value.id))!,
            name: value.name || value.username,
            username: value.username,
          }
        : null;
    const lead = team.find((value) => value.role === 'lead'),
      image = details.gallery?.[0]?.id,
      net = integer(row.net_received),
      payable = integer(row.payable);
    return {
      _id: orderIds.get(String(row.id))!,
      bookingId: orderIds.get(String(row.id))!,
      service: 'yearbook',
      type: 'yearbook',
      clientId: userIds.get(String(row.client_id))!,
      contactName: row.contact_name,
      phone: row.phone,
      packageName: snapshot.name || '',
      className: row.class_name,
      school: row.school,
      startAt: row.requested_start_at,
      endAt: row.requested_end_at,
      shootDate: row.shoot_date || proposed.shootDate || row.requested_start_at,
      startTime: row.confirmed_start
        ? new Date(+new Date(row.confirmed_start) + 25200000).toISOString().slice(11, 16)
        : row.legacy_start_time || proposed.startTime,
      updatedAt: row.workflow_updated_at || row.updated_at,
      createdAt: row.created_at,
      bookingStatus: row.intake_status,
      status: row.intake_status,
      lifecycle: row.lifecycle || 'intake',
      orderStage: row.stage,
      shootWindow:
        row.confirmed_start && row.confirmed_end
          ? {
              startAt: new Date(row.confirmed_start).toISOString(),
              endAt: new Date(row.confirmed_end).toISOString(),
            }
          : null,
      progressStatus: row.progress_status,
      version: row.version,
      assignedPhotographer: person(lead),
      assignedSupportPhotographers: team.filter((value) => value.role === 'support').map(person),
      packageReservation: row.package_reservation_status
        ? { status: row.package_reservation_status, expiresAt: row.package_reservation_expires_at }
        : null,
      thumbnailUrl: image ? '/api/media/packages/' + encodeURIComponent(image) : undefined,
      ...(isOperator(user) || String(row.client_id) === user.sqlId
        ? {
            payment: {
              netReceived: net,
              totalDue: Math.max(0, payable - net),
              refundDue: Math.max(0, net - payable),
            },
          }
        : {}),
    };
  });
  return { data, pagination: { total, page, limit } };
}
export async function createYearbook(
  unit: SqlUnit,
  user: SqlActor,
  input: any,
  key?: string,
  createdBy: SqlActor = user,
) {
  const packageValue = entityId(input.packageId),
    members = integer(input.members, 'Sĩ số', 1, 1000),
    contactName = text(input.contactName, 100),
    phone = text(input.phone, 25),
    location = text(input.location, 300),
    note = text(input.note || '', 2000, false),
    className = text(input.className || '', 120, false),
    school = text(input.school || '', 160, false);
  requireState(
    /^(?:0|\+84)[1-9]\d{8}$/.test(phone.replace(/[ ().-]/g, '')),
    'Nhập số điện thoại hợp lệ, ví dụ 0901234567.',
    400,
  );
  const start = new Date(input.startAt),
    end = new Date(input.endAt);
  requireState(
    Number.isFinite(+start) &&
      Number.isFinite(+end) &&
      +start > Date.now() &&
      end > start &&
      +end - +start <= 7 * 86400000,
    'Kiểm tra khoảng thời gian mong muốn, tối đa 7 ngày.',
    400,
  );
  const intake = input.students || [];
  requireState(
    Array.isArray(intake) && intake.length <= members,
    'Danh sách học sinh không được vượt quá sĩ số.',
    400,
  );
  const students = intake.map((item: any) => {
    const member = normalizeYearbookMember(item);
    if (member.contact)
      requireState(
        /^(?:0|\+84)[1-9]\d{8}$/.test(member.contact.replace(/[ ().-]/g, '')),
        'Số điện thoại học sinh không hợp lệ.',
        400,
      );
    return {
      name: member.name,
      contact: member.contact,
      height: member.height_cm ?? undefined,
      weight: member.weight_kg ?? undefined,
      pantsSize: member.pants_size,
      shirtSize: member.shirt_size,
      ...(member.notes ? { notes: member.notes } : {}),
    };
  });
  const selections = input.costumeSelections ?? [];
  requireState(
    Array.isArray(selections) && selections.length <= 100,
    'Tối đa 100 dòng trang phục.',
    400,
  );
  const normalizedSelections = selections
    .map((item: any) => ({
      costumeId: entityId(item?.costumeId),
      size: text(item?.size, 12),
      quantity: integer(item?.quantity, 'Số lượng', 1, 1000),
    }))
    .sort(
      (a: any, b: any) => a.costumeId.localeCompare(b.costumeId) || a.size.localeCompare(b.size),
    );
  requireState(
    new Set(normalizedSelections.map((item: any) => item.costumeId + ':' + item.size)).size ===
      normalizedSelections.length,
    'Mỗi mẫu/size chỉ được chọn một lần.',
    400,
  );
  requireState(
    input.packageAgreement === undefined || !selections.length,
    'Đơn theo gói đã bao gồm trang phục; studio chuẩn bị sau khi chốt lịch.',
    400,
  );
  const fingerprint = digest([
    packageValue,
    members,
    contactName,
    phone,
    start.toISOString(),
    end.toISOString(),
    location,
    note,
    ...(selections.length ? [normalizedSelections] : []),
    ...(input.packageAgreement !== undefined ? [input.packageAgreement] : []),
    ...(students.length ? [students] : []),
  ]);
  if (key) {
    const prior = await unit.one(
      "SELECT id,creation_fingerprint FROM orders WHERE service_type='yearbook' AND client_id=? AND creation_key=?",
      [user.sqlId, key],
    );
    if (prior) {
      requireState(
        prior.creation_fingerprint === fingerprint,
        'Mã gửi yêu cầu đã được dùng cho nội dung khác.',
      );
      return { id: await unit.external('orders', prior.id, 'bookings'), created: false };
    }
  }
  const packageId = await unit.resolve('yearbook_packages', packageValue, ['packages']),
    pkg = await unit.one('SELECT * FROM yearbook_packages WHERE id=?', [packageId]);
  requireState(pkg, 'Gói dịch vụ không còn tồn tại.', 404);
  const packageView = await packageDto(unit, pkg!),
    agreement = readAgreement(input.packageAgreement, packageView, members, start, end),
    snapshot = {
      name: pkg!.name,
      pricePerMember: integer(pkg!.price_per_member),
      duration: pkg!.duration || undefined,
      costumeIds: packageView.costumes.map((item) => item._id),
      crewRatio: pkg!.crew_ratio || undefined,
      editingScope: pkg!.editing_scope || undefined,
      deliveryDays: pkg!.delivery_days || undefined,
      studentsPerCrew: pkg!.students_per_crew || undefined,
      description: pkg!.description || '',
      printGift: packageView.printGift ?? { enabled: false },
    };
  const id = await unit.insert('orders', {
    service_type: 'yearbook',
    client_id: user.sqlId,
    creation_key: key || null,
    creation_fingerprint: fingerprint,
    contact_name: contactName,
    phone,
    note,
    version: 0,
    created_at: new Date(),
    updated_at: new Date(),
  });
  await unit.execute(
    'INSERT INTO yearbook_orders(order_id,package_id,package_snapshot,agreement_snapshot,intake_students_snapshot,members_count,class_name,school,requested_start_at,requested_end_at,location,intake_status) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
    [
      id,
      packageId,
      json(snapshot),
      json(agreement),
      json(students),
      members,
      className,
      school,
      start,
      end,
      location,
      'pending',
    ],
  );
  const row = await loadYearbook(unit, id);
  if (selections.length) {
    const counts = new Map<string, number>(),
      items = await parseYearbookCostumes(
        unit,
        row,
        normalizedSelections.map((item: any) => ({ ...item, receiveDate: start, returnDate: end })),
        vietnamDate(start),
      );
    await yearbookCostumesAvailable(unit, row, items);
    for (const item of items) {
      const costume = await unit.one(
        'SELECT c.name,c.costume_type_id,t.name AS type_name,c.item_kind FROM costumes c JOIN costume_types t ON t.id=c.costume_type_id WHERE c.id=?',
        [item.costumeId],
      );
      requireState(costume?.item_kind === 'clothing', 'Trang phục gói phải là quần áo.', 400);
      counts.set(
        costume!.costume_type_id,
        (counts.get(costume!.costume_type_id) || 0) + item.quantity,
      );
      requireState(
        counts.get(costume!.costume_type_id)! <= members,
        'Số lượng mỗi loại trang phục không được vượt quá sĩ số.',
        400,
      );
      await unit.insert('costume_reservations', {
        order_id: id,
        costume_id: item.costumeId,
        size: item.size,
        quantity: item.quantity,
        receive_date: item.receiveDate,
        return_date: item.returnDate,
        phase: 'intake',
        status: 'temporary',
        expires_at: new Date(Date.now() + 15 * 60000),
        name_snapshot: costume!.name,
        type_id_snapshot: await unit.external(
          'costume_types',
          costume!.costume_type_id,
          'costumetypes',
        ),
        type_name_snapshot: costume!.type_name,
      });
    }
  }
  await yearbookEvent(
    unit,
    row,
    'booking.create',
    'Đã nhận yêu cầu chụp kỉ yếu. Studio sẽ kiểm tra và phản hồi; thời gian này chưa được giữ chỗ.',
    'client',
    createdBy,
    'booking',
  );
  await yearbookEvent(
    unit,
    row,
    'booking.create',
    createdBy.sqlId === user.sqlId
      ? `${contactName} gửi yêu cầu ${snapshot.name}. Cần kiểm tra và phản hồi.`
      : `${createdBy.name || createdBy.username} tạo yêu cầu ${snapshot.name} cho ${contactName}. Cần kiểm tra và phản hồi.`,
    'admin',
    createdBy,
    'booking',
  );
  return { id, created: true };
}

export function yearbookRoutes() {
  const bookings = Router(),
    workflows = Router(),
    memberIntake = Router();
  bookings.use(requireClientPortal, sqlProtect);
  workflows.use(sqlProtect);
  const listWorkflow = handle(async (req, res) => {
    await expireYearbookBookings();
    const result = await readSql((unit) => yearbookFeed(unit, actor(req), req.query));
    sendResponse(res, 200, true, 'OK', result.data, result.pagination);
  });
  workflows.get('/', roles(0, 1, 3, 6, 7), listWorkflow);
  bookings.get('/workflow', roles(0, 1, 3, 6, 7), listWorkflow);
  bookings.get(
    '/notifications',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      const user = actor(req),
        admin = isOperator(user),
        rows = await readSql(async (unit) => {
          const events = await unit.rows(
            `SELECT e.*,o.client_id FROM order_events e JOIN orders o ON o.id=e.order_id WHERE o.service_type='yearbook' AND e.audience=?${admin ? '' : ' AND o.client_id=?'} ORDER BY e.occurred_at DESC,e.id DESC LIMIT 100`,
            [admin ? 'admin' : 'client', ...(admin ? [] : [user.sqlId])],
          );
          return Promise.all(
            events.map(async (event) => ({
              _id: String(event.id),
              bookingId: await unit.external('orders', event.order_id, 'bookings'),
              message: event.message,
              at: event.occurred_at,
              unread: +new Date(event.occurred_at) > +(user.notificationReadAt || 0),
            })),
          );
        });
      sendResponse(res, 200, true, 'OK', rows);
    }),
  );
  bookings.post(
    '/notifications/read',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      const at = new Date(req.body.at);
      requireState(
        typeof req.body.at === 'string' && Number.isFinite(+at) && +at <= Date.now(),
        'Thời điểm không hợp lệ.',
        400,
      );
      await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1, 6]);
        await unit.execute(
          'UPDATE users SET notification_read_at=GREATEST(COALESCE(notification_read_at,?),?) WHERE id=?',
          [at, at, actor(req).sqlId],
        );
      });
      sendResponse(res, 200, true, 'Đã đánh dấu đã đọc');
    }),
  );
  bookings.get(
    '/',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      await expireYearbookBookings();
      const user = actor(req),
        result = await readSql(async (unit) => {
          const feed = await yearbookFeed(unit, user, {
            page: req.query.page,
            limit: req.query.limit,
            status: req.query.status,
          });
          const rows = await Promise.all(
            feed.data.map((entry) =>
              loadYearbook(unit, entry._id).then((row) => bookingRecordDto(unit, row, user)),
            ),
          );
          return { ...feed, data: rows };
        });
      sendResponse(res, 200, true, 'OK', result.data, result.pagination);
    }),
  );
  bookings.post(
    '/',
    roles(6),
    handle(async (req, res) => {
      const raw = req.get('Idempotency-Key'),
        key = raw === undefined ? undefined : commandKey(raw);
      const result = await transaction(
        async (unit) => createYearbook(unit, await lockActor(unit, actor(req), [6]), req.body, key),
        true,
      );
      sendResponse(
        res,
        result.created ? 201 : 200,
        true,
        result.created ? 'Đã gửi yêu cầu' : 'Yêu cầu đã được ghi nhận trước đó',
        { _id: result.id },
      );
    }),
  );
  const getWorkflow = handle(async (req, res) => {
    await expireYearbookBookings();
    sendResponse(
      res,
      200,
      true,
      'OK',
      await readSql(async (unit) =>
        yearbookDto(unit, await loadYearbook(unit, req.params.id), actor(req)),
      ),
    );
  });
  bookings.get('/workflow/:id', roles(0, 1, 3, 6, 7), getWorkflow);
  bookings.get('/:id/workflow', roles(0, 1, 3, 6, 7), getWorkflow);
  bookings.post(
    '/:id/workflow/actions',
    roles(0, 1, 3, 6, 7),
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'Đã cập nhật workflow.',
        await runYearbookAction(
          req.params.id,
          actor(req),
          req.body,
          req.get('Idempotency-Key') || '',
        ),
      ),
    ),
  );
  bookings.post(
    '/:id/workflow/members',
    roles(6, 7),
    handle(async (req, res) => {
      const raw = req.get('Idempotency-Key'),
        key = raw ? commandKey(raw) : undefined;
      const id = await transaction(async (unit) => {
        const user = await lockActor(unit, actor(req), [6, 7]),
          row = await loadYearbook(unit, req.params.id, true);
        requireState(
          row.client_id === user.sqlId || user.roles.includes(7),
          'Chỉ người đặt hoặc Sale được sửa danh sách học sinh.',
          403,
        );
        requireState(row.workflow_created_at, 'Chưa có workflow.', 404);
        if (
          key &&
          !(await claimCommand(unit, {
            scope: 'workflow',
            dedupeKey: `${await unit.external('orders', row.id, 'bookings')}:${user._id}:${key}`,
            fingerprint: digest(req.body.members),
            orderId: row.id,
            actorId: user.sqlId,
            action: 'members.replace',
          }))
        )
          return row.id;
        requireState(
          row.version === req.body.expectedVersion,
          'Dữ liệu đã thay đổi. Tải lại trước khi sửa.',
        );
        const quote = await yearbookQuote(unit, row.id),
          schedule = await unit.one('SELECT id FROM schedules WHERE order_id=?', [row.id]);
        requireState(
          row.intake_status === 'approved' &&
            !row.member_entry_opened &&
            canCollectYearbookMembers(row, quote.current, schedule),
          'Đóng liên kết nhập học sinh trước khi chỉnh sửa; danh sách chỉ sửa ở giai đoạn cho phép.',
        );
        await replaceYearbookRoster(unit, row, req.body.members, user.sqlId);
        await advanceVersion(unit, row.id, req.body.expectedVersion);
        await yearbookEvent(
          unit,
          row,
          'members.replace',
          'Người đại diện đã cập nhật danh sách học sinh.',
          'client',
          user,
        );
        return row.id;
      }, true);
      sendResponse(
        res,
        200,
        true,
        'Đã cập nhật danh sách học sinh.',
        await readSql(async (unit) => yearbookDto(unit, await loadYearbook(unit, id), actor(req))),
      );
    }),
  );
  bookings.patch(
    '/:id/review',
    roles(0, 1, 7),
    handle(async (req, res) => {
      const status = req.body.status,
        note = text(req.body.note, 2000);
      requireState(['approved', 'rejected'].includes(status), 'Chọn quyết định duyệt hợp lệ.', 400);
      const source = await readSql((unit) => loadYearbook(unit, req.params.id));
      if (status === 'approved' && source.agreement) {
        await runYearbookAction(
          req.params.id,
          actor(req),
          { action: 'package.approve', expectedVersion: source.version, note },
          `package-approve-${req.params.id}`,
        );
        sendResponse(res, 200, true, 'Đã duyệt gói và giữ lịch tạm, chờ đặt cọc.', {
          _id: req.params.id,
        });
        return;
      }
      await transaction(async (unit) => {
        const user = await lockActor(unit, actor(req), [0, 1, 7]),
          row = await loadYearbook(unit, req.params.id, true);
        requireState(
          row.intake_status === 'pending' && +new Date(row.requested_start_at) > Date.now(),
          'Yêu cầu đã xử lý hoặc thời gian mong muốn đã qua.',
        );
        await unit.update('yearbook_orders', 'order_id', row.id, {
          intake_status: status,
          review_note: note,
          reviewed_by: user.sqlId,
          reviewed_at: new Date(),
        });
        await unit.execute(
          "UPDATE costume_reservations SET status=?,expires_at=NULL,released_at=? WHERE order_id=? AND phase='intake' AND status IN ('temporary','approved')",
          [
            status === 'approved' ? 'approved' : 'released',
            status === 'approved' ? null : new Date(),
            row.id,
          ],
        );
        await yearbookEvent(
          unit,
          row,
          'booking.review',
          `${status === 'approved' ? 'Studio đã duyệt yêu cầu; lịch chính thức sẽ được liên hệ xác nhận.' : 'Studio đã từ chối yêu cầu.'} ${note}`,
          'client',
          user,
          'booking',
        );
        await yearbookEvent(unit, row, 'booking.review', note, 'admin', user, 'booking');
        if (status === 'approved') await enqueueServiceEmail(unit, row.id, 'service_approved');
      }, true);
      sendResponse(res, 200, true, 'Đã phản hồi yêu cầu', { _id: req.params.id });
    }),
  );
  bookings.patch(
    '/:id/costume-hold/release',
    roles(0, 1),
    handle(async (req, res) => {
      const note = text(req.body.note, 2000);
      const row = await transaction(async (unit) => {
        const user = await lockActor(unit, actor(req), [0, 1]),
          row = await loadYearbook(unit, req.params.id, true);
        const affected = await unit.execute(
          "UPDATE costume_reservations SET status='released',released_at=UTC_TIMESTAMP(3),release_reason=? WHERE order_id=? AND phase='intake' AND status IN ('temporary','approved')",
          [note, row.id],
        );
        requireState(affected, 'Không có giữ trang phục hiện hành để bỏ giữ.');
        await yearbookEvent(unit, row, 'costume.release', note, 'client', user, 'booking');
        return row;
      }, true);
      const dto = await readSql((unit) => bookingRecordDto(unit, row, actor(req)));
      sendResponse(res, 200, true, 'Đã bỏ giữ trang phục', {
        costumeSelections: dto.costumeSelections,
        costumeHold: dto.costumeHold,
      });
    }),
  );
  bookings.get(
    '/:id',
    roles(0, 1, 6, 7),
    handle(async (req, res) => {
      const result = await readSql(async (unit) => {
        const row = await loadYearbook(unit, req.params.id);
        await yearbookAccess(unit, row, actor(req));
        return bookingRecordDto(unit, row, actor(req));
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  memberIntake.use(sqlProtect);
  const findIntake = async (unit: SqlUnit, token: string, lock = false) => {
    requireState(
      token.length >= 32 && token.length <= 128,
      'Liên kết nhập học sinh không khả dụng.',
      404,
    );
    const found = await unit.one(
      'SELECT order_id FROM yearbook_orders WHERE member_entry_token_hash=? AND member_entry_opened=1',
      [digest(token)],
    );
    requireState(found, 'Liên kết nhập học sinh không khả dụng.', 404);
    const row = await loadYearbook(unit, String(found!.order_id), lock),
      quote = await yearbookQuote(unit, row.id),
      schedule = await unit.one('SELECT id FROM schedules WHERE order_id=?', [row.id]);
    requireState(
      row.member_entry_opened &&
        row.intake_status === 'approved' &&
        canCollectYearbookMembers(row, quote.current, schedule),
      'Liên kết nhập học sinh không khả dụng.',
      404,
    );
    return row;
  };
  memberIntake.get(
    '/:token',
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => {
          const row = await findIntake(unit, req.params.token);
          return {
            bookingTitle: row.class_name || row.contact_name,
            packageName: row.packageSnapshot.name,
            requestedMembers: row.members_count,
            allowedCostumes: await allowedYearbookCostumes(unit, row),
          };
        }),
      ),
    ),
  );
  memberIntake.post(
    '/:token',
    handle(async (req, res) => {
      await transaction(async (unit) => {
        const user = await lockActor(unit, actor(req)),
          row = await findIntake(unit, req.params.token, true);
        if (await submitYearbookMember(unit, row, req.body)) {
          await advanceVersion(unit, row.id, row.version);
          await unit.update('yearbook_orders', 'order_id', row.id, {
            workflow_updated_at: new Date(),
          });
          await yearbookEvent(
            unit,
            row,
            'member.submit',
            'Một học sinh đã gửi thông tin.',
            'client',
            user,
          );
        }
      }, true);
      sendResponse(res, 201, true, 'Đã nhận thông tin học sinh', { accepted: true });
    }),
  );
  return { bookings, workflows, memberIntake };
}
