import { Router } from 'express';
import {
  readSql,
  transaction,
  integer,
  readJson,
  json,
  SqlProblem,
  type SqlUnit,
} from './database';
import { sqlProtect, lockActor } from './accounts';
import { actor, handle, roles } from './http';
import { sendResponse } from '../utils/response';
import { parsePrintGift } from '../services/printGiftConfig';
import { WorkflowProblem } from '../services/workflowTransactions';
import { readCostumeInput, type CostumeInventoryInput } from '../utils/costumeInput';
import { claimCommand, commandKey, digest } from './commands';
import {
  text,
  vietnamDate,
  conceptImage,
  CONCEPT_SETTINGS,
  conceptDto,
  conceptPackageDto,
  costumeTypes,
  costumeDto,
  costumesDto,
  packageDto,
} from './catalog';

async function protectInventory(unit: SqlUnit, id: string, next: CostumeInventoryInput[]) {
  const reservations = await unit.rows(
    "SELECT size,quantity,receive_date,return_date FROM costume_reservations WHERE costume_id=? AND return_date>=? AND (status IN ('approved','confirmed') OR (status IN ('temporary','held') AND expires_at>UTC_TIMESTAMP(3)))",
    [id, vietnamDate(new Date())],
  );
  const inventory = await unit.rows(
    'SELECT size,quantity FROM costume_inventory WHERE costume_id=? AND `condition`=?',
    [id, 'good'],
  );
  const legacy = await unit.one(
    "SELECT s.id FROM schedules s JOIN schedule_costumes sc ON sc.schedule_id=s.id WHERE sc.costume_id=? AND s.shoot_date>=? AND s.status IN ('pending','confirmed','completed') AND NOT EXISTS(SELECT 1 FROM costume_reservations r WHERE r.schedule_id=s.id AND r.costume_id=?) LIMIT 1",
    [id, vietnamDate(new Date()), id],
  );
  const quantity = (size: string) =>
    next
      .filter((i) => i.size === size && i.condition === 'good')
      .reduce((n, i) => n + i.quantity, 0);
  for (const item of inventory)
    if (legacy && quantity(item.size) < item.quantity)
      throw new SqlProblem(409, 'Lịch cũ chưa đối soát kích cỡ; chỉ có thể bổ sung tồn kho.');
  // ponytail: sweep interval endpoints per size; split resource locks only after measuring contention.
  const events = new Map<string, Map<string, number>>();
  for (const hold of reservations) {
    const size = events.get(hold.size) || new Map<string, number>();
    events.set(hold.size, size);
    const end = new Date(String(hold.return_date) + 'T00:00:00Z');
    end.setUTCDate(end.getUTCDate() + 1);
    const receive = String(hold.receive_date),
      returned = end.toISOString().slice(0, 10);
    size.set(receive, (size.get(receive) || 0) + hold.quantity);
    size.set(returned, (size.get(returned) || 0) - hold.quantity);
  }
  for (const [size, days] of events) {
    let used = 0,
      peak = 0;
    for (const day of [...days.keys()].sort()) {
      used += days.get(day)!;
      peak = Math.max(peak, used);
    }
    if (quantity(size) < peak)
      throw new SqlProblem(409, `Tồn kho size ${size} đang được giữ; không thể giảm dưới ${peak}.`);
  }
}

export function catalogRoutes() {
  const types = Router();
  types.use(sqlProtect, roles(0, 1, 7));
  types.use((req, res, next) => (req.method === 'GET' ? next() : roles(0, 1)(req, res, next)));
  types.get(
    '/',
    handle(async (_req, res) => sendResponse(res, 200, true, 'OK', await readSql(costumeTypes))),
  );
  const saveType = (editing: boolean) =>
    handle(async (req, res) => {
      const name = text(req.body.name, 255),
        description = text(req.body.description, 2000, false);
      const saved = await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const id = editing
          ? await unit.resolve('costume_types', req.params.id, ['costumetypes'])
          : await unit.insert('costume_types', {
              name,
              description,
              created_at: new Date(),
              updated_at: new Date(),
            });
        if (
          editing &&
          !(await unit.update('costume_types', 'id', id, {
            name,
            description,
            updated_at: new Date(),
          }))
        )
          throw new SqlProblem(404, 'Not found');
        return { _id: await unit.external('costume_types', id, 'costumetypes'), name, description };
      });
      sendResponse(res, editing ? 200 : 201, true, 'Đã lưu loại trang phục', saved);
    });
  types.post('/', saveType(false));
  types.put('/:id', saveType(true));
  types.delete(
    '/:id',
    handle(async (req, res) => {
      await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const id = await unit.resolve('costume_types', req.params.id, ['costumetypes']);
        await unit.execute('DELETE FROM costume_types WHERE id=?', [id]);
      }, true);
      sendResponse(res, 200, true, 'Đã xóa loại trang phục');
    }),
  );

  const costumes = Router();
  costumes.use(sqlProtect, roles(0, 1, 7));
  costumes.use((req, res, next) => (req.method === 'GET' ? next() : roles(0, 1)(req, res, next)));
  costumes.get(
    '/',
    handle(async (_req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql(async (unit) =>
          costumesDto(
            unit,
            await unit.rows('SELECT * FROM costumes ORDER BY created_at DESC,id DESC'),
          ),
        ),
      ),
    ),
  );
  const saveCostume = (editing: boolean) =>
    handle(async (req, res) => {
      const parsed = readCostumeInput(req.body, editing, (value) =>
        /^(?:[a-f0-9]{24}|[1-9]\d{0,19})$/i.test(value),
      );
      if (!parsed.ok) throw new SqlProblem(400, parsed.error);
      const value = parsed.value;
      const result = await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const id = editing ? await unit.resolve('costumes', req.params.id, ['costumes']) : null;
        const old = id
          ? await unit.one('SELECT * FROM costumes WHERE id=? FOR UPDATE', [id])
          : null;
        if (editing && !old) throw new SqlProblem(404, 'Not found');
        const type =
          value.type === undefined
            ? undefined
            : value.type === null
              ? null
              : await unit.resolve('costume_types', value.type, ['costumetypes']);
        if (type && !(await unit.one('SELECT id FROM costume_types WHERE id=?', [type])))
          throw new SqlProblem(400, 'Loại trang phục không tồn tại.');
        if (old && type !== undefined && String(type) !== String(old.costume_type_id)) {
          const linked = await unit.one(
              'SELECT id FROM costume_reservations WHERE costume_id=? LIMIT 1',
              [id],
            ),
            scheduled = await unit.one(
              'SELECT schedule_id FROM schedule_costumes WHERE costume_id=? LIMIT 1',
              [id],
            );
          if (linked || scheduled)
            throw new SqlProblem(409, 'Trang phục đang được sử dụng; không thể đổi loại.');
        }
        if (old && value.inventory) await protectInventory(unit, id!, value.inventory);
        const row = {
          name: value.name,
          description: value.description,
          gender: value.gender,
          costume_type_id: type,
          item_kind: value.itemKind,
          is_rental_item: value.isRentalItem,
          rental_price: value.rentalPrice,
          rental_daily_price: value.rentalDailyPrice,
          rental_security_deposit: value.rentalSecurityDeposit,
          compensation_price: value.compensationPrice,
          updated_at: new Date(),
        };
        const saved =
          id ||
          (await unit.insert('costumes', {
            ...row,
            item_kind: row.item_kind ?? 'clothing',
            gender: row.gender ?? 'unisex',
            is_rental_item: row.is_rental_item ?? false,
            rental_price: row.rental_price ?? 0,
            created_at: new Date(),
          }));
        if (id) await unit.update('costumes', 'id', id, row);
        if (value.inventory) {
          await unit.execute('DELETE FROM costume_inventory WHERE costume_id=?', [saved]);
          for (const item of value.inventory)
            await unit.insert('costume_inventory', { costume_id: saved, ...item });
        }
        return costumeDto(unit, (await unit.one('SELECT * FROM costumes WHERE id=?', [saved]))!);
      }, true);
      sendResponse(res, editing ? 200 : 201, true, 'Đã lưu trang phục', result);
    });
  costumes.post('/', saveCostume(false));
  costumes.put('/:id', saveCostume(true));
  costumes.delete(
    '/:id',
    handle(async (req, res) => {
      await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const id = await unit.resolve('costumes', req.params.id, ['costumes']);
        if (await unit.one('SELECT id FROM costume_reservations WHERE costume_id=? LIMIT 1', [id]))
          throw new SqlProblem(409, 'Trang phục đã có lịch sử sử dụng; không thể xóa.');
        await unit.execute('DELETE FROM costume_inventory WHERE costume_id=?', [id]);
        if (!(await unit.execute('DELETE FROM costumes WHERE id=?', [id])))
          throw new SqlProblem(404, 'Not found');
      }, true);
      sendResponse(res, 200, true, 'Đã xóa trang phục');
    }),
  );

  const packages = Router();
  packages.use(sqlProtect, roles(0, 1, 7));
  packages.use((req, res, next) => (req.method === 'GET' ? next() : roles(0, 1)(req, res, next)));
  packages.get(
    '/',
    handle(async (_req, res) => {
      const result = await readSql(async (unit) =>
        Promise.all(
          (await unit.rows('SELECT * FROM yearbook_packages ORDER BY name,id')).map((row) =>
            packageDto(unit, row, false),
          ),
        ),
      );
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  packages.get(
    '/:id',
    handle(async (req, res) => {
      const result = await readSql(async (unit) => {
        const id = await unit.resolve('yearbook_packages', req.params.id, ['packages']),
          row = await unit.one('SELECT * FROM yearbook_packages WHERE id=?', [id]);
        if (!row) throw new SqlProblem(404, 'Not found');
        return packageDto(unit, row);
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  const savePackage = (editing: boolean) =>
    handle(async (req, res) => {
      const saved = await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const id = editing
          ? await unit.resolve('yearbook_packages', req.params.id, ['packages'])
          : null;
        const old = id
          ? await unit.one('SELECT * FROM yearbook_packages WHERE id=? FOR UPDATE', [id])
          : null;
        if (editing && !old) throw new SqlProblem(404, 'Not found');
        const prior = old ? await packageDto(unit, old, false) : {};
        const body = { ...prior, ...req.body };
        const name = text(body.name, 255),
          price = integer(body.pricePerMember, 'Giá gói', 0),
          deposit = integer(body.depositPercent ?? 30, 'Phần trăm cọc', 1, 100),
          hours = integer(body.depositHoldHours ?? 24, 'Thời gian giữ', 1, 168);
        if (
          body.duration !== undefined &&
          body.duration !== null &&
          !['full_day', 'half_day', 'two_thirds_day'].includes(body.duration)
        )
          throw new SqlProblem(400, 'Thời lượng gói không hợp lệ.');
        if (body.editingScope !== undefined && !['full', 'partial'].includes(body.editingScope))
          throw new SqlProblem(400, 'Phạm vi chỉnh ảnh không hợp lệ.');
        const row = {
          name,
          price_per_member: price,
          deposit_percent: deposit,
          deposit_hold_hours: hours,
          duration: body.duration ?? null,
          crew_ratio:
            body.crewRatio === undefined || body.crewRatio === null
              ? null
              : text(body.crewRatio, 255, false),
          editing_scope: body.editingScope,
          delivery_days:
            body.deliveryDays === undefined || body.deliveryDays === null
              ? null
              : integer(body.deliveryDays, 'Ngày bàn giao', 0, 365),
          students_per_crew:
            body.studentsPerCrew === undefined || body.studentsPerCrew === null
              ? null
              : integer(body.studentsPerCrew, 'Số học sinh/ekip', 1, 1000),
          description:
            body.description === undefined || body.description === null
              ? null
              : text(body.description, 4000, false),
          is_popular: body.isPopular === undefined ? undefined : body.isPopular === true,
          ...(req.body.printGift !== undefined
            ? {
                print_gift:
                  req.body.printGift === null
                    ? null
                    : json(
                        (() => {
                          try {
                            return parsePrintGift(req.body.printGift);
                          } catch (error) {
                            if (error instanceof WorkflowProblem)
                              throw new SqlProblem(error.status, error.message);
                            throw error;
                          }
                        })(),
                      ),
              }
            : {}),
          updated_at: new Date(),
        };
        const target =
          id || (await unit.insert('yearbook_packages', { ...row, created_at: new Date() }));
        if (id) await unit.update('yearbook_packages', 'id', id, row);
        if (req.body.costumes !== undefined) {
          if (!Array.isArray(req.body.costumes) || req.body.costumes.length > 100)
            throw new SqlProblem(400, 'Loại trang phục không hợp lệ.');
          await unit.execute('DELETE FROM yearbook_package_costume_types WHERE package_id=?', [
            target,
          ]);
          for (const value of [...new Set(req.body.costumes)]) {
            const type = await unit.resolve('costume_types', value, ['costumetypes']);
            await unit.execute(
              'INSERT INTO yearbook_package_costume_types(package_id,costume_type_id) VALUES (?,?)',
              [target, type],
            );
          }
        }
        return packageDto(
          unit,
          (await unit.one('SELECT * FROM yearbook_packages WHERE id=?', [target]))!,
        );
      }, true);
      sendResponse(res, editing ? 200 : 201, true, 'Đã lưu gói chụp', saved);
    });
  packages.post('/', savePackage(false));
  packages.put('/:id', savePackage(true));
  packages.delete(
    '/:id',
    handle(async (req, res) => {
      await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const id = await unit.resolve('yearbook_packages', req.params.id, ['packages']);
        if (
          (await unit.one('SELECT order_id FROM yearbook_orders WHERE package_id=? LIMIT 1', [
            id,
          ])) ||
          (await unit.one('SELECT id FROM schedules WHERE yearbook_package_id=? LIMIT 1', [id]))
        )
          throw new SqlProblem(409, 'Gói đã có đơn hoặc lịch chụp; không thể xóa.');
        await unit.execute('DELETE FROM yearbook_package_costume_types WHERE package_id=?', [id]);
        await unit.execute('DELETE FROM yearbook_packages WHERE id=?', [id]);
      }, true);
      sendResponse(res, 200, true, 'Đã xóa gói chụp');
    }),
  );

  const concepts = Router();
  concepts.use(sqlProtect);
  const catalog = (manage: boolean) =>
    handle(async (_req, res) => {
      const result = await readSql(async (unit) => {
        const rows = await unit.rows(
          'SELECT * FROM concepts' +
            (manage ? '' : ' WHERE active=1 AND deleted_at IS NULL') +
            ' ORDER BY name,id',
        );
        return {
          concepts: await Promise.all(rows.map((row) => conceptDto(unit, row))),
          packages: await Promise.all(rows.map((row) => conceptPackageDto(unit, row))),
          settings: CONCEPT_SETTINGS,
          ...(manage
            ? {
                costumeTypes: await costumeTypes(unit),
                capabilities: { conceptServicesInline: true },
              }
            : {}),
        };
      });
      sendResponse(res, 200, true, 'OK', result);
    });
  concepts.get('/', catalog(false));
  concepts.get('/manage', roles(0, 1), catalog(true));
  concepts.post(
    '/:kind',
    roles(0, 1),
    handle(async (req, res) => {
      if (req.params.kind === 'settings')
        throw new SqlProblem(
          410,
          'Studio đang dùng bộ quy tắc mặc định; không hỗ trợ chỉnh cấu hình.',
        );
      if (req.params.kind === 'profile')
        throw new SqlProblem(410, 'Hồ sơ do thợ gửi và quản trị duyệt tại Quản lý thợ.');
      if (!['concept', 'package'].includes(req.params.kind))
        throw new SqlProblem(404, 'Không có danh mục này.');
      const body = req.body,
        key = commandKey(req.get('Idempotency-Key'));
      await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        if (
          !(await claimCommand(unit, {
            scope: 'catalog',
            dedupeKey: `${actor(req)._id}:${key}`,
            fingerprint: digest({ kind: req.params.kind, body }),
            actorId: actor(req).sqlId,
            action: req.params.kind,
          }))
        )
          return;
        const id = body.id
          ? await unit.resolve('concepts', body.id, ['concepts', 'concept_details'])
          : body.concept
            ? await unit.resolve('concepts', body.concept, ['concepts'])
            : null;
        const old = id
          ? await unit.one('SELECT * FROM concepts WHERE id=? FOR UPDATE', [id])
          : null;
        if (id && !old) throw new SqlProblem(404, 'Không tìm thấy concept.');
        if (old && (body.expectedVersion ?? body.version) !== old.version)
          throw new SqlProblem(409, 'Concept đã thay đổi.');
        const previous = old ? await conceptDto(unit, old) : {};
        const merged = { ...previous, ...body };
        const content = validateConceptContent(
          body,
          old ? readJson<Record<string, any>>(old.content, {}) : {},
        );
        if (req.params.kind === 'package' && body.name !== undefined)
          content.serviceName = text(body.name, 120);
        const row: Record<string, unknown> = {
          name: req.params.kind === 'package' && old ? old.name : text(merged.name, 120),
          price: integer(merged.price, 'Giá concept', 1000, 100000000),
          duration_minutes: integer(merged.durationMinutes, 'Thời lượng', 30, 600),
          max_people: integer(merged.maxPeople, 'Số người', 1, 100),
          retouch_quota: integer(merged.retouchQuota, 'Ảnh chỉnh sửa', 1, 500),
          extra_photo_price: integer(merged.extraPhotoPrice, 'Giá ảnh thêm', 1, 100000000),
          costume_count: integer(merged.costumeCount ?? 0, 'Số trang phục', 0, 100),
          active: merged.active === true,
          version: (old?.version || 0) + 1,
          content: json(content),
          updated_at: new Date(),
        };
        for (const [input, column, max] of [
          ['description', 'description', 4000],
          ['story', 'story', 6000],
          ['styleSummary', 'style_summary', 300],
          ['audience', 'audience', 1000],
          ['setting', 'setting', 1000],
          ['wardrobeGuidance', 'wardrobe_guidance', 1000],
          ['preparation', 'preparation', 2000],
        ] as const)
          if (body[input] !== undefined || !old) row[column] = text(body[input] ?? '', max, false);
        if (body.coverUrl !== undefined)
          row.cover_url = body.coverUrl ? conceptImage(body.coverUrl) : null;
        if (body.imageUrl !== undefined)
          row.service_image_url = body.imageUrl ? conceptImage(body.imageUrl) : null;
        if (body.gallery !== undefined) {
          if (!Array.isArray(body.gallery) || body.gallery.length > 24)
            throw new SqlProblem(400, 'Bộ ảnh tham khảo tối đa 24 ảnh.');
          row.gallery = json(
            body.gallery.map((image: any) => ({
              url: conceptImage(image?.url),
              caption: text(image?.caption, 200, false),
            })),
          );
        }
        if (body.deleted === true) {
          row.deleted_at = new Date();
          row.active = false;
        }
        const target = id || (await unit.insert('concepts', { ...row, created_at: new Date() }));
        if (id) await unit.update('concepts', 'id', id, row);
        if (body.costumeTypes !== undefined) {
          if (!Array.isArray(body.costumeTypes) || body.costumeTypes.length > 100)
            throw new SqlProblem(400, 'Loại trang phục không hợp lệ.');
          await unit.execute('DELETE FROM concept_costume_types WHERE concept_id=?', [target]);
          for (const item of [...new Set(body.costumeTypes)]) {
            const type = await unit.resolve('costume_types', item, ['costumetypes']);
            await unit.execute(
              'INSERT INTO concept_costume_types(concept_id,costume_type_id) VALUES (?,?)',
              [target, type],
            );
          }
        }
      }, true);
      sendResponse(res, 200, true, 'Đã lưu.');
    }),
  );
  return { types, costumes, packages, concepts };
}

function validateConceptContent(body: Record<string, any>, content: Record<string, any>) {
  if (body.introduction !== undefined) content.introduction = text(body.introduction, 1000, false);
  if (body.studioSupport !== undefined) {
    if (!Array.isArray(body.studioSupport) || body.studioSupport.length > 4)
      throw new SqlProblem(400, 'Tối đa bốn nội dung studio đồng hành.');
    content.studioSupport = body.studioSupport.map((item: any) => ({
      title: text(item?.title, 120),
      description: text(item?.description, 500),
    }));
  }
  for (const [field, keys] of [
    ['delivery', ['timeline', 'format', 'originals']],
    ['decor', ['backdrop', 'props', 'layout', 'included']],
  ] as const) {
    if (body[field] !== undefined) {
      if (!body[field] || typeof body[field] !== 'object' || Array.isArray(body[field]))
        throw new SqlProblem(400, 'Thông tin dịch vụ không hợp lệ.');
      content[field] = Object.fromEntries(
        keys.map((key) => [key, text(body[field][key], 1000, false)]),
      );
    }
  }
  if (body.showcase !== undefined) {
    const item = body.showcase;
    if (!item || typeof item !== 'object' || !Array.isArray(item.images) || item.images.length > 6)
      throw new SqlProblem(400, 'Bộ ảnh giới thiệu tối đa sáu ảnh.');
    content.showcase = {
      title: text(item.title, 120, false),
      description: text(item.description, 1000, false),
      images: item.images.map((image: any) => ({
        url: conceptImage(image?.url),
        caption: text(image?.caption, 200, false),
      })),
    };
  }
  if (body.printGift !== undefined) {
    try {
      content.printGift = parsePrintGift(body.printGift);
    } catch (error) {
      if (error instanceof WorkflowProblem) throw new SqlProblem(error.status, error.message);
      throw error;
    }
  }
  return content;
}
