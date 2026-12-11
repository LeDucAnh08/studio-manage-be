import { Router } from 'express';
import { createHash } from 'node:crypto';
import { sqlProtect, lockActor } from './accounts';
import { actor, roles, handle } from './http';
import { readSql, transaction, json, integer, SqlProblem, type SqlUnit } from './database';
import { costumesDto, costumeTypes, packageDto, text } from './catalog';
import { rentalPeriod, rentalPolicy, rentalCatalogStock, DAY } from './rentalStore';
import { classRow, studentDto } from './staffData';
import { scheduleDto } from './staffSchedules';
import { normalizeYearbookMember } from './yearbookRoster';
import { photographerFree } from './conceptOrderStore';
import { publicFeedbackError, publicStudentError } from '../utils/publicFormValidation';
import { sendResponse } from '../utils/response';
import { digest } from './commands';

async function classAccess(unit: SqlUnit, id: unknown, token: unknown) {
  const row = await classRow(unit, id);
  if (
    typeof token !== 'string' ||
    !token ||
    (row.access_token_hash !== createHash('sha256').update(token).digest('hex') &&
      // Preserve links issued by the earlier SQL writer using a JSON digest.
      row.access_token_hash !== digest(token))
  )
    throw new SqlProblem(404, 'Không tìm thấy form hoặc link không hợp lệ.');
  return row;
}
async function availableCostumes(
  unit: SqlUnit,
  rows: Record<string, any>[],
  start: Date,
  end: Date,
) {
  const dtos = await costumesDto(unit, rows),
    stock = await rentalCatalogStock(
      unit,
      rows.map((row) => String(row.id)),
      start,
      end,
    );
  return rows.map((row, index) => ({
    row,
    dto: dtos[index],
    availableBySize: stock.get(String(row.id)) || {},
  }));
}
export function publicRoutes() {
  const router = Router();
  router.get(
    '/portfolio-stats',
    handle(async (_req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => {
          const row = await unit.one(
            "SELECT COUNT(*) AS classes,COUNT(DISTINCT NULLIF(TRIM(school),'')) AS schools FROM classYearbook",
          );
          return { classes: Number(row!.classes), schools: Number(row!.schools) };
        }),
      ),
    ),
  );
  router.use(sqlProtect);
  router.get(
    '/rental-policy',
    handle(async (_req, res) => sendResponse(res, 200, true, 'OK', rentalPolicy())),
  );
  router.get(
    '/costume-types',
    handle(async (_req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => {
          const types = await costumeTypes(unit),
            used = await unit.rows(
              'SELECT DISTINCT costume_type_id FROM costumes WHERE is_rental_item=1 AND costume_type_id IS NOT NULL',
            );
          const allowed = await Promise.all(
            used.map((row) => unit.external('costume_types', row.costume_type_id, 'costumetypes')),
          );
          return types.filter((type) => allowed.includes(type._id));
        }),
      ),
    ),
  );
  router.get(
    '/costumes',
    handle(async (req, res) => {
      const period = rentalPeriod(req.query.receiveDate, req.query.returnDate),
        policy = rentalPolicy();
      const result = await readSql(async (unit) => {
        const where = ['is_rental_item=1'],
          args: unknown[] = [];
        if (req.query.itemKind !== undefined) {
          if (!['clothing', 'accessory'].includes(String(req.query.itemKind)))
            throw new SqlProblem(400, 'Loại sản phẩm không hợp lệ.');
          where.push('item_kind=?');
          args.push(req.query.itemKind);
        }
        if (req.query.categoryId) {
          where.push('costume_type_id=?');
          args.push(await unit.resolve('costume_types', req.query.categoryId, ['costumetypes']));
        }
        for (const [key, operator] of [
          ['minPrice', '>='],
          ['maxPrice', '<='],
        ] as const)
          if (req.query[key] !== undefined) {
            where.push('rental_daily_price>0 AND rental_daily_price' + operator + '?');
            args.push(integer(req.query[key], 'Giá thuê', 0, 100000000));
          }
        const rows = await unit.rows(
            'SELECT * FROM costumes WHERE ' + where.join(' AND ') + ' ORDER BY name,id',
            args,
          ),
          data = [];
        const available = await availableCostumes(
          unit,
          rows,
          period.receiveDate,
          new Date(+period.returnDate + policy.turnaroundDays * DAY),
        );
        for (const { row, dto, availableBySize } of available) {
          const sizes = Object.keys(availableBySize).sort();
          if (!sizes.length || (req.query.size && !availableBySize[String(req.query.size)]))
            continue;
          data.push({
            _id: dto._id,
            name: dto.name,
            description: dto.description,
            imageUrl: row.image_url || undefined,
            gender: dto.gender,
            itemKind: dto.itemKind,
            categoryId: dto.type?._id || null,
            category: dto.type?.name || null,
            rentalPrice: dto.rentalPrice,
            rentalDailyPrice: dto.rentalDailyPrice,
            rentalSecurityDeposit: dto.rentalSecurityDeposit,
            compensationPrice: dto.compensationPrice,
            rentalDays: period.rentalDays,
            availableBySize,
            sizes,
          });
        }
        return data;
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  router.get(
    '/packages',
    handle(async (_req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) =>
          Promise.all(
            (await unit.rows('SELECT * FROM yearbook_packages ORDER BY price_per_member,id')).map(
              (row) => packageDto(unit, row, false),
            ),
          ),
        ),
      ),
    ),
  );
  router.get(
    '/packages/:id',
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => {
          const id = await unit.resolve('yearbook_packages', req.params.id, ['packages']),
            row = await unit.one('SELECT * FROM yearbook_packages WHERE id=?', [id]);
          if (!row) throw new SqlProblem(404, 'Gói dịch vụ không còn tồn tại.');
          return packageDto(unit, row);
        }),
      ),
    ),
  );
  router.get(
    '/packages/:id/costumes',
    handle(async (req, res) => {
      const start = new Date(String(req.query.startAt || '')),
        end = new Date(String(req.query.endAt || ''));
      if (
        !Number.isFinite(+start) ||
        !Number.isFinite(+end) ||
        start <= new Date() ||
        end <= start ||
        +end - +start > 7 * DAY
      )
        throw new SqlProblem(400, 'Chọn gói và thời gian trong tương lai, tối đa 7 ngày.');
      const result = await readSql(async (unit) => {
        const id = await unit.resolve('yearbook_packages', req.params.id, ['packages']),
          rows = await unit.rows(
            "SELECT c.* FROM costumes c JOIN yearbook_package_costume_types t ON t.costume_type_id=c.costume_type_id WHERE t.package_id=? AND c.item_kind='clothing' ORDER BY c.name,c.id",
            [id],
          ),
          data = [];
        for (const { dto, availableBySize } of await availableCostumes(unit, rows, start, end)) {
          data.push({
            _id: dto._id,
            name: dto.name,
            description: dto.description,
            gender: dto.gender,
            typeId: dto.type?._id,
            typeName: dto.type?.name,
            availableBySize,
            sizes: Object.keys(availableBySize),
          });
        }
        return data;
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  router.get(
    '/customers/:id',
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => {
          const row = await classAccess(unit, req.params.id, req.query.access);
          return {
            _id: await unit.external('classYearbook', row.id, 'classes'),
            className: row.class_name,
            school: row.school,
          };
        }),
      ),
    ),
  );
  router.get(
    '/students',
    handle(async (req, res) => {
      const total = await readSql(async (unit) => {
        const cls = await classAccess(unit, req.query.customer, req.query.access);
        return Number(
          (await unit.one('SELECT COUNT(*) AS total FROM studentYearbook WHERE class_id=?', [
            cls.id,
          ]))!.total,
        );
      });
      sendResponse(res, 200, true, 'OK', [], { total, page: 1, limit: 0 });
    }),
  );
  router.post(
    '/students',
    handle(async (req, res) => {
      const error = publicStudentError(req.body);
      if (error) throw new SqlProblem(400, error);
      const result = await transaction(async (unit) => {
        await lockActor(unit, actor(req));
        const cls = await classAccess(unit, req.body.customer, req.body.access),
          input = normalizeYearbookMember(req.body),
          now = new Date();
        const position = Number(
          (await unit.one(
            'SELECT COALESCE(MAX(position),-1)+1 AS position FROM studentYearbook WHERE class_id=? AND order_id IS NULL',
            [cls.id],
          ))!.position,
        );
        const id = await unit.insert('studentYearbook', {
          ...input,
          class_id: cls.id,
          order_id: null,
          position,
          created_at: now,
          updated_at: now,
        });
        return studentDto(
          unit,
          (await unit.one('SELECT * FROM studentYearbook WHERE id=?', [id]))!,
        );
      }, true);
      sendResponse(res, 201, true, 'Tạo học sinh thành công', result);
    }),
  );
  router.get(
    '/schedules/customer/:customer',
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) => {
          const cls = await classAccess(unit, req.params.customer, req.query.access),
            row = await unit.one(
              'SELECT * FROM schedules WHERE class_id=? ORDER BY shoot_date,id LIMIT 1',
              [cls.id],
            );
          if (!row) return null;
          const dto = await scheduleDto(unit, row);
          return {
            _id: dto._id,
            shootDate: dto.shootDate,
            startTime: dto.startTime,
            endTime: dto.endTime,
            location: dto.location,
            status: dto.status,
            package: dto.package ? { _id: dto.package._id, name: dto.package.name } : null,
            customer: {
              _id: await unit.external('classYearbook', cls.id, 'classes'),
              className: cls.class_name,
              school: cls.school,
            },
            costumes: dto.costumes.map(({ inventory: _inventory, ...value }) => value),
          };
        }),
      ),
    ),
  );
  router.post(
    '/feedback',
    handle(async (req, res) => {
      const error = publicFeedbackError(req.body);
      if (error) throw new SqlProblem(400, error);
      const id = await transaction(async (unit) => {
        await lockActor(unit, actor(req));
        const cls = req.body.customer
            ? await classAccess(unit, req.body.customer, req.body.access)
            : null,
          now = new Date();
        return unit.insert('feedback', {
          class_id: cls?.id || null,
          phone: text(req.body.phone || '', 40, false),
          crew_rating: integer(req.body.crewFeedback?.rating, 'Đánh giá ekip', 1, 5),
          crew_description: text(req.body.crewFeedback?.description, 4000),
          album_rating: integer(req.body.albumFeedback?.rating, 'Đánh giá album', 1, 5),
          album_description: text(req.body.albumFeedback?.description, 4000),
          content: text(req.body.content || '', 4000, false),
          suggestion: text(req.body.suggestion || '', 4000, false),
          is_read: false,
          submitted_at: now,
          created_at: now,
          updated_at: now,
        });
      });
      sendResponse(res, 201, true, 'Đã nhận đánh giá.', { _id: id });
    }),
  );
  return router;
}
export function availabilityRoutes() {
  const router = Router();
  router.use(sqlProtect, roles(0, 1, 7));
  router.get(
    '/availability',
    handle(async (req, res) => {
      const start = new Date(String(req.query.startAt || '')),
        end = new Date(String(req.query.endAt || ''));
      if (
        !Number.isFinite(+start) ||
        !Number.isFinite(+end) ||
        end <= start ||
        +end - +start > 7 * DAY
      )
        throw new SqlProblem(400, 'Khoảng thời gian chụp không hợp lệ.');
      const result = await readSql(async (unit) => {
        const exclude = req.query.bookingId
            ? await unit.resolve('orders', req.query.bookingId, ['bookings'])
            : undefined,
          rows = await unit.rows(
            'SELECT id,name,username FROM users WHERE role_id=3 AND is_active=1',
          ),
          data = [];
        for (const row of rows) {
          const available = await photographerFree(unit, String(row.id), start, end, exclude);
          data.push({
            _id: await unit.external('users', row.id, 'users'),
            name: row.name || row.username,
            status: available ? 'available' : 'busy',
            conflicts: available ? [] : ['Thợ có lịch hoặc đang giữ lịch trong khoảng này.'],
            schedules: [],
          });
        }
        return data.sort(
          (a, b) =>
            Number(a.status !== 'available') - Number(b.status !== 'available') ||
            a.name.localeCompare(b.name),
        );
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  return router;
}
