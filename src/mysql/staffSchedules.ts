import { Router } from 'express';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import PDFDocument from 'pdfkit';
import { sqlProtect, lockActor } from './accounts';
import { actor, roles, handle, type SqlActor } from './http';
import { integer, json, readJson, SqlProblem, readSql, transaction, type SqlUnit } from './database';
import { text, vietnamDate, costumeDto, packageDto } from './catalog';
import { staffPage, staffDate, classRow, classDto, staffPerson } from './staffData';
import { yearbookQuote } from './yearbookStore';
import { selectAcceptedContractQuote, acceptedContractTerms } from '../utils/workflowContract';
import { createFolderAndLog, deleteFolderAndRow } from '../services/googleSheetService';
import { sendResponse } from '../utils/response';

const HOUR = 3600000,
  DAY = 86400000;
function day(value: unknown) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const parsed = staffDate(value + 'T00:00:00Z');
    if (parsed.toISOString().slice(0, 10) !== value)
      throw new SqlProblem(400, 'Ngày không hợp lệ.');
    return value;
  }
  return vietnamDate(staffDate(value));
}
const identity = (value: any) => (value && typeof value === 'object' ? value._id : value);
const clock = (value: Date | string | null, legacy?: string) =>
  value ? new Date(+new Date(value) + 7 * HOUR).toISOString().slice(11, 16) : legacy || undefined;
export async function scheduleDto(unit: SqlUnit, row: Record<string, any>) {
  const [cls, pkg, crew, costumes, reservations, order] = await Promise.all([
    row.class_id ? unit.one('SELECT * FROM classYearbook WHERE id=?', [row.class_id]) : null,
    row.yearbook_package_id
      ? unit.one('SELECT * FROM yearbook_packages WHERE id=?', [row.yearbook_package_id])
      : null,
    unit.rows(
      "SELECT * FROM schedule_crew WHERE schedule_id=? ORDER BY CASE role WHEN 'lead' THEN 0 ELSE 1 END,user_id",
      [row.id],
    ),
    unit.rows(
      'SELECT c.* FROM costumes c JOIN schedule_costumes s ON s.costume_id=c.id WHERE s.schedule_id=? ORDER BY c.id',
      [row.id],
    ),
    unit.rows(
      "SELECT * FROM costume_reservations WHERE schedule_id=? AND status NOT IN ('released','expired','transferred') ORDER BY id",
      [row.id],
    ),
    row.order_id ? unit.one('SELECT service_type FROM orders WHERE id=?', [row.order_id]) : null,
  ]);
  const lead = crew.find((entry) => entry.role === 'lead');
  return {
    _id: await unit.external('schedules', row.id, 'schedules'),
    customer: cls ? await classDto(unit, cls) : null,
    package: pkg ? await packageDto(unit, pkg) : null,
    costumes: await Promise.all(costumes.map((item) => costumeDto(unit, item))),
    shootDate: new Date(row.shoot_date + 'T00:00:00+07:00'),
    startTime: clock(row.start_at, row.legacy_start_time),
    endTime: clock(row.end_at, row.legacy_end_time),
    location: row.location || '',
    leadPhotographer: lead ? await staffPerson(unit, lead.user_id) : null,
    supportPhotographers: await Promise.all(
      crew
        .filter((entry) => entry.role === 'support')
        .map((item) => staffPerson(unit, item.user_id)),
    ),
    bookedBy: await staffPerson(unit, row.booked_by),
    status: row.status,
    notes: row.notes || '',
    contractUrl: row.contract_url,
    driveFolderUrl: row.drive_folder_url,
    driveFolderId: row.drive_folder_id,
    conceptTitle: row.concept_title,
    conceptOrder:
      order?.service_type === 'concept'
        ? await unit.external('orders', row.order_id, 'conceptorders')
        : undefined,
    workflowBooking:
      order?.service_type === 'yearbook'
        ? await unit.external('orders', row.order_id, 'bookings')
        : undefined,
    ...(order
      ? {
          [order.service_type === 'concept' ? 'conceptOrder' : 'workflowBooking']:
            await unit.external(
              'orders',
              row.order_id,
              order.service_type === 'concept' ? 'conceptorders' : 'bookings',
            ),
        }
      : {}),
    costumeReservations: await Promise.all(
      reservations.map(async (item) => ({
        costume: await unit.external('costumes', item.costume_id, 'costumes'),
        size: item.size,
        quantity: item.quantity,
        receiveDate: new Date(item.receive_date + 'T00:00:00+07:00'),
        returnDate: new Date(item.return_date + 'T00:00:00+07:00'),
      })),
    ),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
async function scheduleRow(unit: SqlUnit, value: unknown, user: SqlActor, lock = false) {
  const id = await unit.resolve('schedules', value, ['schedules']),
    row = await unit.one(`SELECT * FROM schedules WHERE id=?${lock ? ' FOR UPDATE' : ''}`, [id]);
  if (
    !row ||
    (user.roles.includes(3) &&
      !(await unit.one('SELECT schedule_id FROM schedule_crew WHERE schedule_id=? AND user_id=?', [
        id,
        user.sqlId,
      ])))
  )
    throw new SqlProblem(404, 'Không tìm thấy lịch chụp.');
  return row;
}
async function crewAvailable(
  unit: SqlUnit,
  ids: string[],
  start: Date,
  end: Date,
  exclude: string,
) {
  const paddedStart = new Date(+start - HOUR),
    paddedEnd = new Date(+end + HOUR);
  for (const id of ids) {
    if (!(await unit.one('SELECT id FROM users WHERE id=? AND role_id=3 AND is_active=1', [id])))
      throw new SqlProblem(409, 'Thợ chụp không còn hoạt động.');
    const conflict = await unit.one(
      "SELECT s.id FROM schedules s JOIN schedule_crew c ON c.schedule_id=s.id WHERE s.id<>? AND c.user_id=? AND s.status IN ('pending','confirmed','completed') AND ((s.start_at<? AND s.end_at>?) OR ((s.start_at IS NULL OR s.end_at IS NULL) AND s.shoot_date=?)) LIMIT 1",
      [exclude, id, paddedEnd, paddedStart, vietnamDate(start)],
    );
    const absent = await unit.one(
      'SELECT id FROM photographer_unavailability WHERE photographer_id=? AND start_at<? AND end_at>? LIMIT 1',
      [id, end, start],
    );
    const held = await unit.one(
      "SELECT id FROM order_crew WHERE user_id=? AND phase='package_hold' AND status='held' AND expires_at>UTC_TIMESTAMP(3) AND start_at<? AND end_at>? LIMIT 1",
      [id, paddedEnd, paddedStart],
    );
    const concept = await unit.one(
      "SELECT c.order_id FROM concept_orders c JOIN order_crew r ON r.order_id=c.order_id AND r.phase='assigned' AND r.role='photographer' WHERE r.user_id=? AND (c.status='confirmed' OR (c.status='awaiting_deposit' AND c.reservation_status='held' AND c.reservation_expires_at>UTC_TIMESTAMP(3))) AND c.start_at<? AND c.end_at>? LIMIT 1",
      [id, paddedEnd, paddedStart],
    );
    if (conflict || absent || held || concept)
      throw new SqlProblem(
        409,
        'Thợ đã có lịch hoặc giữ chỗ trong khung giờ này (gồm đệm 60 phút).',
      );
  }
}
export async function parseSchedule(unit: SqlUnit, body: any, existing?: Record<string, any>) {
  const shoot = day(body.shootDate),
    startTime = text(body.startTime || '', 20, false),
    endTime = text(body.endTime || '', 20, false),
    validClock = (value: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
  const start = validClock(startTime) ? new Date(shoot + 'T' + startTime + ':00+07:00') : null,
    end = validClock(endTime) ? new Date(shoot + 'T' + endTime + ':00+07:00') : null;
  const lead = body.leadPhotographer
      ? await unit.resolve('users', identity(body.leadPhotographer), ['users'])
      : null,
    support = await Promise.all(
      (Array.isArray(body.supportPhotographers) ? body.supportPhotographers : []).map(
        (value: any) => unit.resolve('users', identity(value), ['users']),
      ),
    ),
    crew = lead ? [lead, ...support] : support;
  if (crew.length > 10 || new Set(crew).size !== crew.length)
    throw new SqlProblem(400, 'Danh sách thợ bị trùng hoặc vượt giới hạn.');
  if (
    (crew.length && (!start || !end || +end <= +start)) ||
    ((start || end) && (!start || !end || +end <= +start))
  )
    throw new SqlProblem(409, 'Lịch có thợ chụp cần khung giờ hợp lệ để kiểm tra xung đột.');
  const status = body.status || 'pending';
  if (!['pending', 'confirmed', 'completed', 'cancelled'].includes(status))
    throw new SqlProblem(400, 'Trạng thái lịch không hợp lệ.');
  const cls = await classRow(unit, identity(body.customer)),
    packageId = body.package
      ? await unit.resolve('yearbook_packages', identity(body.package), ['packages'])
      : null;
  if (packageId && !(await unit.one('SELECT id FROM yearbook_packages WHERE id=?', [packageId])))
    throw new SqlProblem(400, 'Không tìm thấy gói.');
  const bookedBy = body.bookedBy
    ? await unit.resolve('users', identity(body.bookedBy), ['users'])
    : null;
  if (
    bookedBy &&
    String(existing?.booked_by) !== bookedBy &&
    !(await unit.one('SELECT id FROM users WHERE id=? AND role_id IN (0,1,7) AND is_active=1', [
      bookedBy,
    ]))
  )
    throw new SqlProblem(400, 'Người phụ trách phải là nhân sự điều phối đang hoạt động.');
  const costumeIds = await Promise.all(
    (Array.isArray(body.costumes) ? body.costumes : []).map((value: any) =>
      unit.resolve('costumes', identity(value), ['costumes']),
    ),
  );
  if (new Set(costumeIds).size !== costumeIds.length)
    throw new SqlProblem(400, 'Danh sách trang phục bị trùng.');
  const explicit = Array.isArray(body.costumeReservations) ? body.costumeReservations : [],
    entries: Array<Record<string, any>> = [];
  for (const id of costumeIds) {
    const costume = await unit.one('SELECT id FROM costumes WHERE id=?', [id]);
    if (!costume) throw new SqlProblem(409, 'Trang phục không còn tồn tại.');
  }
  if (explicit.length) {
    const seen = new Set<string>();
    for (const input of explicit) {
      const id = await unit.resolve('costumes', identity(input.costume), ['costumes']),
        size = text(input.size, 20),
        receive = day(input.receiveDate),
        returned = day(input.returnDate),
        key = id + ':' + size;
      if (
        !costumeIds.includes(id) ||
        seen.has(key) ||
        receive > shoot ||
        returned < shoot ||
        receive > returned ||
        +new Date(returned) - +new Date(receive) > 365 * DAY
      )
        throw new SqlProblem(400, 'Khoảng ngày và kích cỡ giữ trang phục không hợp lệ.');
      seen.add(key);
      entries.push({
        costume_id: id,
        size,
        quantity: integer(input.quantity, 'Số lượng', 1, 100000),
        receive_date: receive,
        return_date: returned,
      });
    }
    if (costumeIds.some((id) => !entries.some((item) => item.costume_id === id)))
      throw new SqlProblem(400, 'Cần khai báo kích cỡ cho toàn bộ trang phục đã chọn.');
  } else
    for (const id of costumeIds) {
      const sizes = await unit.rows(
        "SELECT size,SUM(quantity) AS quantity FROM costume_inventory WHERE costume_id=? AND `condition`='good' GROUP BY size HAVING SUM(quantity)>0",
        [id],
      );
      for (const size of sizes)
        entries.push({
          costume_id: id,
          size: size.size,
          quantity: Number(size.quantity),
          receive_date: shoot,
          return_date: shoot,
        });
    }
  return {
    row: {
      class_id: cls.id,
      yearbook_package_id: packageId,
      shoot_date: shoot,
      start_at: start,
      end_at: end,
      legacy_start_time: startTime || null,
      legacy_end_time: endTime || null,
      location: text(body.location || '', 5000, false),
      booked_by: bookedBy,
      status,
      notes: text(body.notes || '', 10000, false),
      contract_url: text(body.contractUrl || '', 2000, false),
      drive_folder_url: text(body.driveFolderUrl || '', 2000, false),
      drive_folder_id: text(body.driveFolderId || '', 255, false),
      updated_at: new Date(),
    },
    crew,
    lead,
    entries,
    costumeIds,
  };
}
async function stockAvailable(unit: SqlUnit, entries: Array<Record<string, any>>, exclude: string) {
  for (const item of entries) {
    const stock = await unit.one(
        "SELECT COALESCE(SUM(quantity),0) AS good FROM costume_inventory WHERE costume_id=? AND size=? AND `condition`='good'",
        [item.costume_id, item.size],
      ),
      good = Number(stock!.good);
    for (let at = +new Date(item.receive_date); at <= +new Date(item.return_date); at += DAY) {
      const current = new Date(at).toISOString().slice(0, 10),
        used = await unit.one(
          "SELECT COALESCE(SUM(r.quantity),0) AS used FROM costume_reservations r LEFT JOIN schedules s ON s.id=r.schedule_id LEFT JOIN rental_orders rent ON rent.order_id=r.order_id WHERE r.costume_id=? AND r.size=? AND (r.schedule_id IS NULL OR r.schedule_id<>?) AND r.status IN ('temporary','held','approved','confirmed') AND (r.expires_at IS NULL OR r.expires_at>UTC_TIMESTAMP(3)) AND (s.id IS NULL OR s.status<>'cancelled') AND r.receive_date<=? AND (r.return_date>=? OR (r.phase='rental' AND rent.status='handed_over'))",
          [item.costume_id, item.size, exclude, current, current],
        );
      const unknown = await unit.one(
        "SELECT s.id FROM schedules s JOIN schedule_costumes c ON c.schedule_id=s.id WHERE c.costume_id=? AND s.id<>? AND s.status<>'cancelled' AND s.shoot_date=? AND NOT EXISTS(SELECT 1 FROM costume_reservations r WHERE r.schedule_id=s.id AND r.costume_id=c.costume_id AND r.status NOT IN ('released','expired','transferred')) LIMIT 1",
        [item.costume_id, exclude, current],
      );
      if (unknown || Number(used!.used) + item.quantity > good)
        throw new SqlProblem(409, `Không đủ số lượng trang phục còn trống cỡ ${item.size}.`);
    }
  }
}
export async function saveSchedule(
  unit: SqlUnit,
  payload: Awaited<ReturnType<typeof parseSchedule>>,
  id?: string,
) {
  const exclude = id || '0';
  if (payload.row.status !== 'cancelled') {
    if (payload.crew.length && ['pending', 'confirmed'].includes(payload.row.status))
      await crewAvailable(unit, payload.crew, payload.row.start_at!, payload.row.end_at!, exclude);
    await stockAvailable(unit, payload.entries, exclude);
  }
  if (id) await unit.update('schedules', 'id', id, payload.row);
  else id = await unit.insert('schedules', { ...payload.row, created_at: new Date() });
  await unit.execute('DELETE FROM schedule_crew WHERE schedule_id=?', [id]);
  await unit.execute("DELETE FROM costume_reservations WHERE schedule_id=? AND phase='schedule'", [
    id,
  ]);
  await unit.execute('DELETE FROM schedule_costumes WHERE schedule_id=?', [id]);
  for (const userId of payload.crew)
    await unit.execute('INSERT INTO schedule_crew(schedule_id,user_id,role) VALUES(?,?,?)', [
      id,
      userId,
      userId === payload.lead ? 'lead' : 'support',
    ]);
  for (const costumeId of payload.costumeIds)
    await unit.execute('INSERT INTO schedule_costumes(schedule_id,costume_id) VALUES(?,?)', [
      id,
      costumeId,
    ]);
  if (payload.row.status !== 'cancelled')
    for (const item of payload.entries)
      await unit.insert('costume_reservations', {
        ...item,
        schedule_id: id,
        phase: 'schedule',
        status: 'confirmed',
      });
  return id;
}
export function scheduleRoutes() {
  const schedules = Router();
  schedules.use(sqlProtect);
  const calendar = (mine: boolean) =>
    handle(async (req, res) => {
      const from = day(req.query.from),
        to = day(req.query.to),
        count = (+new Date(to) - +new Date(from)) / DAY + 1;
      if (count < 1 || count > 42)
        throw new SqlProblem(400, 'Lịch cá nhân chỉ tải tối đa 42 ngày mỗi lần.');
      const data = await readSql(async (unit) => {
        const photographerId = mine
          ? actor(req).sqlId
          : await unit.resolve('users', req.params.photographerId, ['users']);
        if (!(await unit.one('SELECT id FROM users WHERE id=? AND role_id=3', [photographerId])))
          throw new SqlProblem(404, 'Không tìm thấy thợ chụp.');
        const rows = await unit.rows(
          'SELECT s.*,c.role FROM schedules s JOIN schedule_crew c ON c.schedule_id=s.id WHERE c.user_id=? AND s.shoot_date>=? AND s.shoot_date<=? ORDER BY s.shoot_date,s.start_at,s.id',
          [photographerId, from, to],
        );
        return Promise.all(
          rows.map(async (row) => {
            const dto = await scheduleDto(unit, row);
            return {
              _id: dto._id,
              shootDate: dto.shootDate,
              startTime: dto.startTime,
              endTime: dto.endTime,
              location: dto.location,
              status: dto.status,
              notes: dto.notes,
              service: dto.conceptOrder ? 'concept' : 'yearbook',
              title: dto.conceptOrder
                ? dto.conceptTitle || 'Chụp concept'
                : dto.customer?.className || dto.package?.name || 'Chụp kỉ yếu',
              role: row.role,
              ...(!mine
                ? { workflowBooking: dto.workflowBooking, conceptOrder: dto.conceptOrder }
                : {}),
            };
          }),
        );
      });
      sendResponse(res, 200, true, 'OK', data);
    });
  schedules.get('/mine/calendar', roles(3), calendar(true));
  schedules.get('/photographer/:photographerId/calendar', roles(0, 1, 7), calendar(false));
  schedules.get(
    '/',
    roles(0, 1, 3, 7),
    handle(async (req, res) => {
      const paging = staffPage(req),
        result = await readSql(async (unit) => {
          const where = ['1=1'],
            args: any[] = [];
          if (req.query.customer) {
            where.push('s.class_id=?');
            args.push((await classRow(unit, req.query.customer)).id);
          }
          if (req.query.status) {
            where.push('s.status=?');
            args.push(text(req.query.status, 20));
          }
          const photographer = actor(req).roles.includes(3)
            ? actor(req).sqlId
            : req.query.photographer
              ? await unit.resolve('users', req.query.photographer, ['users'])
              : null;
          if (photographer) {
            where.push(
              'EXISTS(SELECT 1 FROM schedule_crew c WHERE c.schedule_id=s.id AND c.user_id=?)',
            );
            args.push(photographer);
          }
          if (req.query.dateFrom) {
            where.push('s.shoot_date>=?');
            args.push(day(req.query.dateFrom));
          }
          if (req.query.dateTo) {
            where.push('s.shoot_date<=?');
            args.push(day(req.query.dateTo));
          }
          const filter = where.join(' AND '),
            total = await unit.one(
              `SELECT COUNT(*) AS total FROM schedules s WHERE ${filter}`,
              args,
            ),
            rows = await unit.rows(
              `SELECT s.* FROM schedules s WHERE ${filter} ORDER BY s.shoot_date DESC,s.id DESC LIMIT ? OFFSET ?`,
              [...args, paging.limit, paging.offset],
            );
          return {
            data: await Promise.all(rows.map((row) => scheduleDto(unit, row))),
            total: Number(total!.total),
          };
        });
      sendResponse(res, 200, true, 'OK', result.data, {
        total: result.total,
        page: paging.page,
        limit: paging.limit,
      });
    }),
  );
  schedules.get(
    '/customer/:customer',
    roles(0, 1, 3, 7),
    handle(async (req, res) => {
      const result = await readSql(async (unit) => {
        const cls = await classRow(unit, req.params.customer),
          user = actor(req),
          rows = await unit.rows(
            `SELECT s.* FROM schedules s WHERE class_id=?${user.roles.includes(3) ? ' AND EXISTS(SELECT 1 FROM schedule_crew c WHERE c.schedule_id=s.id AND c.user_id=?)' : ''} ORDER BY shoot_date DESC,id DESC LIMIT 1`,
            user.roles.includes(3) ? [cls.id, user.sqlId] : [cls.id],
          );
        return rows[0] ? scheduleDto(unit, rows[0]) : null;
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  schedules.get(
    '/:id/contract',
    roles(0, 1, 7),
    handle(async (req, res) => {
      const result = await readSql(async (unit) => {
        const row = await scheduleRow(unit, req.params.id, actor(req)),
          dto = await scheduleDto(unit, row);
        let quote = null;
        if (dto.conceptOrder) throw new SqlProblem(409, 'Quản lý lịch này qua hồ sơ concept.');
        if (
          req.method !== 'GET' &&
          actor(req).roles.includes(7) &&
          (!row.order_id ||
            Object.keys(req.body).some((key) => !['notes', 'bookedBy'].includes(key)))
        )
          throw new SqlProblem(
            403,
            'Sale chỉ cập nhật ghi chú và người phụ trách; đổi lịch qua hồ sơ đơn.',
          );
        if (row.order_id) {
          const quotes = await yearbookQuote(unit, row.order_id),
            version =
              req.query.quoteVersion === undefined
                ? undefined
                : integer(req.query.quoteVersion, 'Phiên bản báo giá', 1);
          quote = selectAcceptedContractQuote(quotes.current, quotes.history, version);
          if (!quote)
            throw new SqlProblem(409, 'Chưa có báo giá đã được khách chấp nhận cho phiên bản này.');
        }
        return { dto, quote };
      });
      const { dto, quote } = result,
        doc = new PDFDocument({ size: 'A4', margin: 50 });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="hop-dong-${dto._id}.pdf"`);
      doc.pipe(res);
      doc
        .registerFont(
          'Regular',
          path.resolve(__dirname, '../../src/assets/fonts/Roboto-Regular.ttf'),
        )
        .registerFont('Bold', path.resolve(__dirname, '../../src/assets/fonts/Roboto-Bold.ttf'));
      doc.font('Bold').fontSize(18).text('YUME STUDIO', { align: 'center' }).moveDown();
      doc.fontSize(16).text('HỢP ĐỒNG CHỤP ẢNH KỶ YẾU', { align: 'center' }).moveDown();
      doc.font('Regular').fontSize(11);
      for (const line of [
        `Số hợp đồng: HD-${dto._id.slice(-6).toUpperCase()}`,
        `Đại diện lớp: ${dto.customer?.contactName || ''}`,
        `Lớp / Trường: ${dto.customer?.className || ''} – ${dto.customer?.school || ''}`,
        `Số điện thoại: ${dto.customer?.contactPhone || ''}`,
        `Ngày chụp: ${new Date(quote?.proposedSchedule.shootDate || dto.shootDate).toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}`,
        `Khung giờ: ${quote?.proposedSchedule.startTime || dto.startTime || ''} – ${quote?.proposedSchedule.endTime || dto.endTime || ''}`,
        `Địa điểm: ${quote?.proposedSchedule.location || dto.location}`,
        `Thợ leader: ${dto.leadPhotographer?.name || dto.leadPhotographer?.username || '—'}`,
        `Thợ support: ${dto.supportPhotographers.map((person) => person?.name || person?.username).join(', ') || '—'}`,
        `Số lượng học sinh: ${dto.customer?.total || 0}`,
      ])
        doc.text(line).moveDown(0.3);
      doc.moveDown();
      const terms = quote
        ? acceptedContractTerms(quote)
        : [
            '1. Studio cam kết thực hiện đúng lịch chụp đã thoả thuận. Trường hợp bất khả kháng sẽ thông báo trước ít nhất 24 giờ.',
            '2. Bên B cần xác nhận lịch chụp trước 48 giờ. Nếu huỷ sau thời hạn này, khoản đặt cọc sẽ không được hoàn lại.',
            '3. Ảnh gốc sẽ được bàn giao sau khi bên B thanh toán đầy đủ.',
            '4. Thời gian bàn giao ảnh chỉnh sửa: trong vòng 30 ngày làm việc kể từ ngày chụp.',
            '5. Mọi tranh chấp phát sinh sẽ được giải quyết trên tinh thần thương lượng, hoà giải.',
          ];
      for (const term of terms) doc.text(term).moveDown(0.4);
      if (dto.notes) doc.text(dto.notes).moveDown();
      doc
        .moveDown()
        .text('ĐẠI DIỆN BÊN A                                        ĐẠI DIỆN BÊN B')
        .moveDown()
        .text('(Ký và ghi rõ họ tên)                                    (Ký và ghi rõ họ tên)');
      doc.end();
    }),
  );
  schedules.get(
    '/:id',
    roles(0, 1, 3, 7),
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) =>
          scheduleDto(unit, await scheduleRow(unit, req.params.id, actor(req))),
        ),
      ),
    ),
  );
  schedules.post(
    '/',
    roles(0, 1),
    handle(async (req, res) => {
      if ('workflowBooking' in req.body || 'conceptOrder' in req.body)
        throw new SqlProblem(400, 'Liên kết đơn chỉ được quản lý qua luồng dịch vụ.');
      let result = await transaction(async (unit) => {
        const user = await lockActor(unit, actor(req), [0, 1]),
          id = await saveSchedule(unit, await parseSchedule(unit, req.body));
        return scheduleDto(unit, await scheduleRow(unit, id, user));
      }, true);
      const full = result;
      try {
        const drive = await createFolderAndLog({
          scheduleId: full._id,
          school: full.customer?.school || '',
          className: full.customer?.className || '',
          shootDate: full.shootDate.toLocaleDateString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }),
          startTime: full.startTime,
          location: full.location,
          leadPhotographer: full.leadPhotographer?.name || undefined,
          supportPhotographers: full.supportPhotographers
            .map((person) => person?.name)
            .filter((name): name is string => !!name),
          contractUrl: full.contractUrl,
          status: full.status,
        });
        if (drive)
          result = await transaction(async (unit) => {
            const user = await lockActor(unit, actor(req), [0, 1]);
            const row = await scheduleRow(unit, full._id, user, true);
            if (+new Date(row.updated_at) !== +new Date(full.updatedAt) || row.drive_folder_id)
              return scheduleDto(unit, row);
            await unit.update('schedules', 'id', row.id, {
              drive_folder_id: drive.folderId,
              drive_folder_url: drive.folderUrl,
              updated_at: new Date(),
            });
            return scheduleDto(unit, await scheduleRow(unit, row.id, actor(req)));
          });
      } catch {
        console.error('[MySQL schedules] Không tạo được thư mục Drive.');
      }
      sendResponse(res, 201, true, 'Tạo lịch chụp thành công', result);
    }),
  );
  schedules.put(
    '/:id',
    roles(0, 1, 7),
    handle(async (req, res) => {
      if ('workflowBooking' in req.body || 'conceptOrder' in req.body)
        throw new SqlProblem(400, 'Liên kết đơn chỉ được quản lý qua luồng dịch vụ.');
      const result = await transaction(async (unit) => {
        const user = await lockActor(unit, actor(req), [0, 1, 7]),
          row = await scheduleRow(unit, req.params.id, user, true),
          resourceFields = [
            'customer',
            'package',
            'costumes',
            'costumeReservations',
            'shootDate',
            'startTime',
            'endTime',
            'location',
            'leadPhotographer',
            'supportPhotographers',
            'status',
          ];
        if (
          req.method !== 'GET' &&
          actor(req).roles.includes(7) &&
          (!row.order_id ||
            Object.keys(req.body).some((key) => !['notes', 'bookedBy'].includes(key)))
        )
          throw new SqlProblem(
            403,
            'Sale chỉ cập nhật ghi chú và người phụ trách; đổi lịch qua hồ sơ đơn.',
          );
        if (row.order_id) {
          if (resourceFields.some((field) => field in req.body))
            throw new SqlProblem(409, 'Lịch liên kết với đơn phải thay đổi qua luồng dịch vụ.');
          const update: Record<string, any> = { updated_at: new Date() };
          for (const [input, column, max] of [
            ['notes', 'notes', 10000],
            ['contractUrl', 'contract_url', 2000],
            ['driveFolderUrl', 'drive_folder_url', 2000],
            ['driveFolderId', 'drive_folder_id', 255],
          ] as const)
            if (input in req.body) update[column] = text(req.body[input], max, false);
          if ('bookedBy' in req.body) {
            const id = req.body.bookedBy
              ? await unit.resolve('users', req.body.bookedBy, ['users'])
              : null;
            if (
              id &&
              String(row.booked_by) !== id &&
              !(await unit.one(
                'SELECT id FROM users WHERE id=? AND role_id IN (0,1,7) AND is_active=1',
                [id],
              ))
            )
              throw new SqlProblem(
                400,
                'Người phụ trách phải là nhân sự điều phối đang hoạt động.',
              );
            update.booked_by = id;
          }
          await unit.update('schedules', 'id', row.id, update);
        } else {
          await saveSchedule(
            unit,
            await parseSchedule(unit, { ...(await scheduleDto(unit, row)), ...req.body }, row),
            String(row.id),
          );
          if (req.body.status === 'completed' && row.class_id) {
            const cls = await unit.one(
              'SELECT id,pipeline_stage,activity_logs FROM classYearbook WHERE id=? FOR UPDATE',
              [row.class_id],
            );
            if (cls && (cls.pipeline_stage === 'not_shot' || cls.pipeline_stage === 'deposited')) {
              const logs = readJson<any[]>(cls.activity_logs, []);
              const nowIso = new Date().toISOString();
              const actorName = user.name || user.username;
              const nextLogs = [
                {
                  _id: randomUUID(),
                  type: 'stage_change',
                  fromStage: 'shot',
                  toStage: 'printing_pending',
                  note: 'Tự động chuyển sang Chưa trả ảnh in khi lịch chụp hoàn thành',
                  actorId: user._id,
                  actorName: 'Hệ thống',
                  at: nowIso,
                },
                {
                  _id: randomUUID(),
                  type: 'stage_change',
                  fromStage: cls.pipeline_stage,
                  toStage: 'shot',
                  note: 'Hoàn tất buổi chụp',
                  actorId: user._id,
                  actorName,
                  at: nowIso,
                },
                ...(Array.isArray(logs) ? logs : []),
              ].slice(0, 200);
              await unit.update('classYearbook', 'id', cls.id, {
                pipeline_stage: 'printing_pending',
                activity_logs: json(nextLogs),
                updated_at: new Date(),
              });
            }
          }
        }
        return scheduleDto(unit, await scheduleRow(unit, row.id, user));
      }, true);
      sendResponse(res, 200, true, 'Cập nhật thành công', result);
    }),
  );
  schedules.delete(
    '/:id',
    roles(0, 1),
    handle(async (req, res) => {
      const deleted = await transaction(async (unit) => {
        const user = await lockActor(unit, actor(req), [0, 1, 7]),
          row = await scheduleRow(unit, req.params.id, user, true);
        if (row.order_id)
          throw new SqlProblem(409, 'Lịch liên kết với đơn không được xóa qua đường dẫn cũ.');
        const dto = await scheduleDto(unit, row);
        await unit.execute('DELETE FROM costume_reservations WHERE schedule_id=?', [row.id]);
        await unit.execute('DELETE FROM schedule_costumes WHERE schedule_id=?', [row.id]);
        await unit.execute('DELETE FROM schedule_crew WHERE schedule_id=?', [row.id]);
        await unit.execute('DELETE FROM schedules WHERE id=?', [row.id]);
        return dto;
      }, true);
      sendResponse(res, 200, true, 'Đã xóa lịch chụp');
      void deleteFolderAndRow({
        scheduleId: deleted._id,
        folderId: deleted.driveFolderId || undefined,
      }).catch(() => console.error('[MySQL schedules] Không xóa được thư mục Drive.'));
    }),
  );
  return schedules;
}
