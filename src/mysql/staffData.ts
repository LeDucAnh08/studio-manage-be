import { Router, type Request } from 'express';
import { createHash, randomBytes } from 'node:crypto';
import { sqlProtect, lockActor } from './accounts';
import { actor, roles, handle } from './http';
import { SqlProblem, integer, readSql, transaction, type SqlUnit } from './database';
import { text } from './catalog';
import { sendResponse } from '../utils/response';

export function staffPage(req: Request, defaultLimit = 20) {
  const page = integer(req.query.page || 1, 'Trang', 1, 100000),
    limit = integer(req.query.limit || defaultLimit, 'Số dòng', 1, 5000);
  return { page, limit, offset: (page - 1) * limit };
}
export function staffDate(value: unknown, label = 'Ngày') {
  const date = new Date(String(value));
  if (!Number.isFinite(+date)) throw new SqlProblem(400, `${label} không hợp lệ.`);
  return date;
}
export async function staffPerson(unit: SqlUnit, id: any) {
  if (!id) return null;
  const row = await unit.one(
    'SELECT id,username,name,role_id,is_active,created_at FROM users WHERE id=?',
    [id],
  );
  return row
    ? {
        _id: await unit.external('users', row.id, 'users'),
        username: row.username,
        name: row.name,
        roles: [row.role_id],
        isActive: !!row.is_active,
        createdAt: row.created_at,
      }
    : null;
}
export async function classDto(unit: SqlUnit, row: Record<string, any>) {
  return {
    _id: await unit.external('classYearbook', row.id, 'classes'),
    className: row.class_name,
    school: row.school,
    contactName: row.contact_name,
    contactPhone: row.contact_phone,
    contactAddress: row.contact_address,
    total: row.total,
    totalMale: row.total_male,
    totalFemale: row.total_female,
    notes: row.notes,
    createdBy: row.created_by ? await unit.external('users', row.created_by, 'users') : undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
export async function classRow(unit: SqlUnit, value: unknown, lock = false) {
  const id = await unit.resolve('classYearbook', value, ['classes', 'customers']),
    row = await unit.one(`SELECT * FROM classYearbook WHERE id=?${lock ? ' FOR UPDATE' : ''}`, [
      id,
    ]);
  if (!row) throw new SqlProblem(404, 'Không tìm thấy lớp học.');
  return row;
}
export async function studentDto(unit: SqlUnit, row: Record<string, any>) {
  return {
    _id: await unit.external(
      'studentYearbook',
      row.id,
      row.order_id ? 'bookingworkflows' : 'students',
    ),
    customer: row.class_id ? await unit.external('classYearbook', row.class_id, 'classes') : null,
    name: row.name,
    gender: row.gender,
    contact: row.contact,
    height: row.height_cm === null ? undefined : Number(row.height_cm),
    weight: row.weight_kg === null ? undefined : Number(row.weight_kg),
    pantsSize: row.pants_size,
    shirtSize: row.shirt_size,
    notes: row.notes,
    costumes: [],
    costumeSizes: [],
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
function classInput(body: any) {
  const row: Record<string, any> = {};
  for (const [input, column, max, required] of [
    ['className', 'class_name', 255, true],
    ['school', 'school', 255, false],
    ['contactName', 'contact_name', 255, true],
    ['contactPhone', 'contact_phone', 40, true],
    ['contactAddress', 'contact_address', 5000, true],
    ['notes', 'notes', 10000, false],
  ] as const)
    if (input in body) row[column] = text(body[input], max, required);
  for (const [input, column] of [
    ['total', 'total'],
    ['totalMale', 'total_male'],
    ['totalFemale', 'total_female'],
  ])
    if (input in body) row[column] = integer(body[input], input, 0, 1000000);
  return row;
}
function studentInput(body: any) {
  const row: Record<string, any> = {};
  for (const [input, column, max, required] of [
    ['name', 'name', 255, true],
    ['contact', 'contact', 255, false],
    ['shirtSize', 'shirt_size', 20, false],
    ['pantsSize', 'pants_size', 20, false],
    ['notes', 'notes', 10000, false],
  ] as const)
    if (input in body) row[column] = text(body[input], max, required);
  if ('gender' in body) {
    if (body.gender && !['male', 'female', 'other'].includes(body.gender))
      throw new SqlProblem(400, 'Giới tính không hợp lệ.');
    row.gender = body.gender || null;
  }
  for (const [input, column, max] of [
    ['height', 'height_cm', 250],
    ['weight', 'weight_kg', 500],
  ] as const)
    if (input in body) {
      const value = body[input] == null || body[input] === '' ? null : Number(body[input]);
      if (value !== null && (!Number.isFinite(value) || value <= 0 || value > max))
        throw new SqlProblem(400, `${input === 'height' ? 'Chiều cao' : 'Cân nặng'} không hợp lệ.`);
      row[column] = value;
    }
  return row;
}
export function classStudentRoutes() {
  const customers = Router(),
    students = Router();
  customers.use(sqlProtect, roles(0, 1, 7));
  customers.use((req, res, next) => (req.method === 'GET' ? next() : roles(0, 1)(req, res, next)));
  students.use(sqlProtect, roles(0, 1));
  customers.get(
    '/',
    handle(async (req, res) => {
      const paging = staffPage(req),
        result = await readSql(async (unit) => {
          const search = text(req.query.search || '', 100, false),
            where = search ? "WHERE LOCATE(?,CONCAT(class_name,' ',COALESCE(school,'')))>0" : '',
            args = search ? [search] : [];
          const total = await unit.one(
              `SELECT COUNT(*) AS total FROM classYearbook ${where}`,
              args,
            ),
            rows = await unit.rows(
              `SELECT * FROM classYearbook ${where} ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`,
              [...args, paging.limit, paging.offset],
            );
          return {
            data: await Promise.all(rows.map((row) => classDto(unit, row))),
            total: Number(total!.total),
          };
        });
      sendResponse(res, 200, true, 'OK', result.data, {
        page: paging.page,
        limit: paging.limit,
        total: result.total,
      });
    }),
  );
  customers.get(
    '/:id/students',
    handle(async (req, res) => {
      const result = await readSql(async (unit) => {
        const row = await classRow(unit, req.params.id);
        const orders = await unit.rows(
          'SELECT order_id FROM yearbook_orders WHERE class_id=? AND workflow_created_at IS NOT NULL ORDER BY workflow_created_at DESC,order_id DESC',
          [row.id],
        );
        // Select one order. An explicitly empty roster is never replaced by legacy class rows.
        const selected = req.query.bookingId || req.query.orderId;
        let order: Record<string, any> | undefined = orders[0];
        if (selected) {
          const id = await unit.resolve('orders', selected, ['bookings', 'bookingworkflows']);
          order = orders.find((item) => String(item.order_id) === id);
          if (!order) throw new SqlProblem(404, 'Không tìm thấy đơn của lớp.');
        }
        const rows = await unit.rows(
          `SELECT * FROM studentYearbook WHERE ${order ? 'order_id=?' : 'class_id=? AND order_id IS NULL'} ORDER BY position,id`,
          [order ? order.order_id : row.id],
        );
        return {
          source: order ? 'booking' : 'legacy',
          students: await Promise.all(rows.map((item) => studentDto(unit, item))),
        };
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  customers.get(
    '/:id/public-link',
    handle(async (req, res) => {
      const result = await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const row = await classRow(unit, req.params.id, true);
        if (
          await unit.one('SELECT order_id FROM yearbook_orders WHERE class_id=? LIMIT 1', [row.id])
        )
          throw new SqlProblem(409, 'Sử dụng liên kết nhập học sinh của đơn kỉ yếu.');
        const token = randomBytes(24).toString('hex');
        await unit.update('classYearbook', 'id', row.id, {
          access_token_hash: createHash('sha256').update(token).digest('hex'),
          updated_at: new Date(),
        });
        return { token };
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  customers.get(
    '/:id',
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => classDto(unit, await classRow(unit, req.params.id))),
      ),
    ),
  );
  customers.post(
    '/',
    handle(async (req, res) => {
      const result = await transaction(async (unit) => {
        const user = await lockActor(unit, actor(req), [0, 1]),
          row = classInput(req.body);
        for (const key of ['class_name', 'contact_name', 'contact_phone', 'contact_address'])
          if (!row[key]) throw new SqlProblem(400, 'Vui lòng nhập đầy đủ thông tin lớp.');
        const id = await unit.insert('classYearbook', {
          ...row,
          total: row.total || 0,
          total_male: row.total_male || 0,
          total_female: row.total_female || 0,
          created_by: user.sqlId,
          created_at: new Date(),
          updated_at: new Date(),
        });
        return classDto(unit, (await unit.one('SELECT * FROM classYearbook WHERE id=?', [id]))!);
      });
      sendResponse(res, 201, true, 'Tạo khách hàng thành công', result);
    }),
  );
  customers.put(
    '/:id',
    handle(async (req, res) => {
      const result = await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const row = await classRow(unit, req.params.id, true);
        await unit.update('classYearbook', 'id', row.id, {
          ...classInput(req.body),
          updated_at: new Date(),
        });
        return classDto(
          unit,
          (await unit.one('SELECT * FROM classYearbook WHERE id=?', [row.id]))!,
        );
      });
      sendResponse(res, 200, true, 'Cập nhật thành công', result);
    }),
  );
  customers.delete(
    '/:id',
    handle(async (req, res) => {
      await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const row = await classRow(unit, req.params.id, true);
        if (
          await unit.one(
            'SELECT order_id FROM yearbook_orders WHERE class_id=? UNION ALL SELECT id FROM schedules WHERE class_id=? UNION ALL SELECT id FROM finance_transactions WHERE class_id=? LIMIT 1',
            [row.id, row.id, row.id],
          )
        )
          throw new SqlProblem(409, 'Lớp liên kết với đơn, lịch hoặc giao dịch nên không thể xóa.');
        await unit.execute('DELETE FROM studentYearbook WHERE class_id=? AND order_id IS NULL', [
          row.id,
        ]);
        await unit.execute('DELETE FROM classYearbook WHERE id=?', [row.id]);
      }, true);
      sendResponse(res, 200, true, 'Đã xóa khách hàng');
    }),
  );
  students.get(
    '/',
    handle(async (req, res) => {
      const paging = staffPage(req, 50),
        result = await readSql(async (unit) => {
          const parts = ['class_id IS NOT NULL'],
            args: any[] = [];
          if (req.query.customer) {
            parts.push('class_id=?');
            args.push((await classRow(unit, req.query.customer)).id);
          }
          if (req.query.search) {
            parts.push('LOCATE(?,name)>0');
            args.push(text(req.query.search, 100));
          }
          const where = parts.join(' AND '),
            total = await unit.one(
              `SELECT COUNT(*) AS total,SUM(gender='male') AS totalMale,SUM(gender='female') AS totalFemale FROM studentYearbook WHERE ${where}`,
              args,
            ),
            rows = await unit.rows(
              `SELECT * FROM studentYearbook WHERE ${where} ORDER BY name,id LIMIT ? OFFSET ?`,
              [...args, paging.limit, paging.offset],
            );
          return {
            data: await Promise.all(rows.map((row) => studentDto(unit, row))),
            pagination: {
              total: Number(total!.total),
              totalMale: Number(total!.totalMale || 0),
              totalFemale: Number(total!.totalFemale || 0),
              page: paging.page,
              limit: paging.limit,
            },
          };
        });
      sendResponse(res, 200, true, 'OK', result.data, result.pagination);
    }),
  );
  const load = async (unit: SqlUnit, id: unknown, lock = false) => {
    const resolved = await unit.resolve('studentYearbook', id, ['students', 'bookingworkflows']),
      row = await unit.one(
        `SELECT * FROM studentYearbook WHERE id=? AND class_id IS NOT NULL${lock ? ' FOR UPDATE' : ''}`,
        [resolved],
      );
    if (!row) throw new SqlProblem(404, 'Không tìm thấy học sinh.');
    return row;
  };
  students.get(
    '/:id',
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => studentDto(unit, await load(unit, req.params.id))),
      ),
    ),
  );
  students.post(
    '/',
    handle(async (req, res) => {
      const result = await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const cls = await classRow(unit, req.body.customer, true),
          row = studentInput(req.body);
        if (!row.name) throw new SqlProblem(400, 'Vui lòng nhập họ tên học sinh.');
        const pos = await unit.one(
            'SELECT COALESCE(MAX(position),-1)+1 AS next FROM studentYearbook WHERE class_id=?',
            [cls.id],
          ),
          id = await unit.insert('studentYearbook', {
            ...row,
            class_id: cls.id,
            position: pos!.next,
            created_at: new Date(),
            updated_at: new Date(),
          });
        return studentDto(unit, await load(unit, id));
      });
      sendResponse(res, 201, true, 'Tạo học sinh thành công', result);
    }),
  );
  for (const method of ['put', 'delete'] as const)
    students[method](
      '/:id',
      handle(async (req, res) => {
        const result = await transaction(async (unit) => {
          await lockActor(unit, actor(req), [0, 1]);
          const row = await load(unit, req.params.id, true);
          if (row.order_id)
            throw new SqlProblem(409, 'Học sinh liên kết với đơn phải sửa qua luồng kỉ yếu.');
          if (method === 'delete') {
            await unit.execute('DELETE FROM studentYearbook WHERE id=?', [row.id]);
            return null;
          }
          const input = studentInput(req.body);
          if (req.body.customer) input.class_id = (await classRow(unit, req.body.customer)).id;
          await unit.update('studentYearbook', 'id', row.id, { ...input, updated_at: new Date() });
          return studentDto(unit, await load(unit, row.id));
        });
        sendResponse(
          res,
          200,
          true,
          method === 'delete' ? 'Đã xóa học sinh' : 'Cập nhật thành công',
          result,
        );
      }),
    );
  return { customers, students };
}
