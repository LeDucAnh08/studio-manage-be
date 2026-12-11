import { Router } from 'express';
import multer from 'multer';
import { entityId, integer, readSql, SqlProblem, transaction, type SqlUnit } from './database';
import { lockActor, sqlProtect } from './accounts';
import { actor, handle, roles } from './http';
import { sendResponse } from '../utils/response';
import { DEFAULT_PRINT_CATALOG, type PrintCatalogKind } from '../services/printCatalog';
import type { PrintCatalogLookup } from '../services/printPricing';
import { storePrintCatalogImage } from '../services/printStorage';
import { WorkflowProblem } from '../services/workflowTransactions';

const TABLES: Record<PrintCatalogKind, string> = {
  materials: 'print_materials',
  sizes: 'print_sizes',
  frames: 'print_frames',
  glasses: 'print_glasses',
  products: 'print_products',
};

const COLLECTIONS: Record<PrintCatalogKind, string> = {
  materials: 'print_materials',
  sizes: 'print_sizes',
  frames: 'print_frames',
  glasses: 'print_glasses',
  products: 'print_products',
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024, files: 1 },
});

function parseKind(raw: string): PrintCatalogKind {
  if (!(raw in TABLES)) throw new SqlProblem(404, 'Không có danh mục sản phẩm in này.');
  return raw as PrintCatalogKind;
}

function safeImageUrl(raw: unknown) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new SqlProblem(400, 'Đường dẫn ảnh minh họa không hợp lệ.');
  const trimmed = raw.trim();
  if (
    /^\/api\/media\/print-catalog\/[a-f0-9-]{36}\.webp$/.test(trimmed) ||
    /^https:\/\//i.test(trimmed)
  ) {
    return trimmed.slice(0, 500);
  }
  throw new SqlProblem(400, 'Chỉ nhận ảnh minh họa tải lên hoặc URL HTTPS.');
}

async function optionDto(unit: SqlUnit, kind: PrintCatalogKind, row: Record<string, any>) {
  const table = TABLES[kind];
  const base = {
    _id: await unit.external(table, String(row.id), COLLECTIONS[kind]),
    name: row.name,
    imageUrl: row.image_url || '',
    active: !!row.active,
    displayOrder: Number(row.display_order || 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (kind === 'products') {
    return {
      ...base,
      description: row.description || '',
      basePrice: integer(row.base_price),
      defaultMaterial: row.default_material_id
        ? await unit.external('print_materials', String(row.default_material_id), 'print_materials')
        : null,
      defaultSize: row.default_size_id
        ? await unit.external('print_sizes', String(row.default_size_id), 'print_sizes')
        : null,
      defaultFrame: row.default_frame_id
        ? await unit.external('print_frames', String(row.default_frame_id), 'print_frames')
        : null,
      defaultGlass: row.default_glass_id
        ? await unit.external('print_glasses', String(row.default_glass_id), 'print_glasses')
        : null,
    };
  }
  return {
    ...base,
    extraPrice: integer(row.extra_price),
    ...(kind === 'sizes'
      ? {
          widthCm: row.width_cm != null ? Number(row.width_cm) : undefined,
          heightCm: row.height_cm != null ? Number(row.height_cm) : undefined,
        }
      : {}),
  };
}

export async function ensureSqlPrintCatalog(unit: SqlUnit) {
  const now = new Date();
  for (const kind of ['materials', 'sizes', 'frames', 'glasses'] as const) {
    const table = TABLES[kind];
    const count = await unit.one<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM ${table}`);
    if (!Number(count?.cnt || 0)) {
      for (const row of DEFAULT_PRINT_CATALOG[kind] as readonly Record<string, any>[]) {
        await unit.insert(table, {
          name: row.name,
          image_url: '',
          extra_price: row.extraPrice,
          ...(kind === 'sizes' ? { width_cm: row.widthCm, height_cm: row.heightCm } : {}),
          active: true,
          display_order: row.displayOrder,
          deleted_at: null,
          created_at: now,
          updated_at: now,
        });
      }
    }
  }
}

export async function loadSqlPrintCatalogLookup(unit: SqlUnit): Promise<PrintCatalogLookup> {
  const toMap = async (kind: 'materials' | 'sizes' | 'frames' | 'glasses') => {
    const rows = await unit.rows(`SELECT * FROM ${TABLES[kind]}`);
    const entries = await Promise.all(
      rows.map(async (row) => {
        const ext = await unit.external(TABLES[kind], String(row.id), COLLECTIONS[kind]);
        return [
          ext,
          {
            id: ext,
            name: row.name,
            extraPrice: integer(row.extra_price),
            active: !!row.active,
            deletedAt: row.deleted_at,
          },
        ] as const;
      }),
    );
    return new Map(entries);
  };
  const [materials, sizes, frames, glasses] = await Promise.all([
    toMap('materials'),
    toMap('sizes'),
    toMap('frames'),
    toMap('glasses'),
  ]);
  return { materials, sizes, frames, glasses };
}

export function sqlPrintCatalogRoutes() {
  const router = Router();
  router.use(sqlProtect);

  router.get(
    '/',
    handle(async (req, res) => {
      const includeInactive =
        actor(req).roles.some((r) => r === 0 || r === 1) && req.query.includeInactive === 'true';
      const data = await transaction(async (unit) => {
        await ensureSqlPrintCatalog(unit);
        const where = includeInactive ? 'WHERE deleted_at IS NULL' : 'WHERE deleted_at IS NULL AND active=1';
        const load = async (kind: PrintCatalogKind) => {
          const rows = await unit.rows(
            `SELECT * FROM ${TABLES[kind]} ${where} ORDER BY display_order, name, id`,
          );
          return Promise.all(rows.map((r) => optionDto(unit, kind, r)));
        };
        return {
          materials: await load('materials'),
          sizes: await load('sizes'),
          frames: await load('frames'),
          glasses: await load('glasses'),
          products: await load('products'),
        };
      });
      sendResponse(res, 200, true, 'OK', data);
    }),
  );

  router.post(
    '/upload-image',
    roles(0, 1),
    upload.single('image'),
    handle(async (req, res) => {
      if (!req.file) throw new SqlProblem(400, 'Vui lòng chọn tệp ảnh minh họa.');
      try {
        const url = await storePrintCatalogImage(req.file);
        sendResponse(res, 201, true, 'Đã tải ảnh minh họa.', { url });
      } catch (error) {
        if (error instanceof WorkflowProblem) throw new SqlProblem(error.status, error.message);
        throw error;
      }
    }),
  );

  const saveOption = (editing: boolean) =>
    handle(async (req, res) => {
      const kind = parseKind(req.params.kind);
      const body = req.body || {};
      const name = typeof body.name === 'string' ? body.name.trim() : '';
      if (!name || name.length > 160) throw new SqlProblem(400, 'Vui lòng nhập tên lựa chọn hợp lệ.');
      const price = integer(
        body[kind === 'products' ? 'basePrice' : 'extraPrice'] ?? body.extraPrice ?? body.basePrice ?? 0,
        'Giá',
        0,
        100_000_000,
      );
      const displayOrder = integer(body.displayOrder ?? 0, 'Thứ tự hiển thị', 0, 10000);
      const active = body.active !== false;
      const imageUrl = safeImageUrl(body.imageUrl);

      const saved = await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const table = TABLES[kind];
        const id = editing ? await unit.resolve(table, req.params.id, [COLLECTIONS[kind]]) : null;
        if (id) {
          const old = await unit.one(`SELECT * FROM ${table} WHERE id=? AND deleted_at IS NULL FOR UPDATE`, [
            id,
          ]);
          if (!old) throw new SqlProblem(404, 'Không tìm thấy mục danh mục in.');
        }
        const now = new Date();
        const row: Record<string, unknown> = {
          name,
          image_url: imageUrl,
          active,
          display_order: displayOrder,
          updated_at: now,
        };
        if (kind === 'products') {
          row.description =
            typeof body.description === 'string' ? body.description.trim().slice(0, 1000) : '';
          row.base_price = price;
          row.default_material_id = body.defaultMaterial
            ? await unit.resolve('print_materials', entityId(body.defaultMaterial), ['print_materials'])
            : null;
          row.default_size_id = body.defaultSize
            ? await unit.resolve('print_sizes', entityId(body.defaultSize), ['print_sizes'])
            : null;
          row.default_frame_id = body.defaultFrame
            ? await unit.resolve('print_frames', entityId(body.defaultFrame), ['print_frames'])
            : null;
          row.default_glass_id = body.defaultGlass
            ? await unit.resolve('print_glasses', entityId(body.defaultGlass), ['print_glasses'])
            : null;
        } else {
          row.extra_price = price;
          if (kind === 'sizes') {
            row.width_cm =
              body.widthCm !== undefined && body.widthCm !== null && body.widthCm !== ''
                ? Number(body.widthCm)
                : null;
            row.height_cm =
              body.heightCm !== undefined && body.heightCm !== null && body.heightCm !== ''
                ? Number(body.heightCm)
                : null;
          }
        }
        const target =
          id || (await unit.insert(table, { ...row, deleted_at: null, created_at: now }));
        if (id) await unit.update(table, 'id', id, row);
        return optionDto(unit, kind, (await unit.one(`SELECT * FROM ${table} WHERE id=?`, [target]))!);
      }, true);
      sendResponse(
        res,
        editing ? 200 : 201,
        true,
        editing ? 'Đã cập nhật lựa chọn sản phẩm in.' : 'Đã thêm lựa chọn sản phẩm in.',
        saved,
      );
    });

  router.post('/:kind', roles(0, 1), saveOption(false));
  router.put('/:kind/:id', roles(0, 1), saveOption(true));
  router.delete(
    '/:kind/:id',
    roles(0, 1),
    handle(async (req, res) => {
      const kind = parseKind(req.params.kind);
      await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const table = TABLES[kind];
        const id = await unit.resolve(table, req.params.id, [COLLECTIONS[kind]]);
        const old = await unit.one(`SELECT * FROM ${table} WHERE id=? AND deleted_at IS NULL FOR UPDATE`, [
          id,
        ]);
        if (!old) throw new SqlProblem(404, 'Không tìm thấy mục danh mục in.');
        await unit.update(table, 'id', id, {
          deleted_at: new Date(),
          active: false,
          updated_at: new Date(),
        });
      }, true);
      sendResponse(res, 200, true, 'Đã xóa mềm lựa chọn sản phẩm in.');
    }),
  );

  return router;
}
