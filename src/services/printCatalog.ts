import { isValidObjectId } from 'mongoose';
import PrintMaterial from '../models/PrintMaterial';
import PrintSize from '../models/PrintSize';
import PrintFrame from '../models/PrintFrame';
import PrintGlass from '../models/PrintGlass';
import PrintProduct from '../models/PrintProduct';
import type { IPrintCatalogOption } from '../models/printCatalogOption';
import { WorkflowProblem } from './workflowTransactions';
import type { PrintCatalogLookup } from './printPricing';

export type PrintCatalogKind = 'materials' | 'sizes' | 'frames' | 'glasses' | 'products';

const optionModels = {
  materials: PrintMaterial,
  sizes: PrintSize,
  frames: PrintFrame,
  glasses: PrintGlass,
} as const;

export const DEFAULT_PRINT_CATALOG = {
  materials: [
    { name: 'Ảnh giấy lụa', extraPrice: 15000, displayOrder: 1 },
    { name: 'Ảnh giấy bóng', extraPrice: 15000, displayOrder: 2 },
    { name: 'Ảnh gỗ', extraPrice: 65000, displayOrder: 3 },
    { name: 'Ảnh canvas', extraPrice: 85000, displayOrder: 4 },
    { name: 'Ảnh mica', extraPrice: 95000, displayOrder: 5 },
  ],
  sizes: [
    { name: '10x15', extraPrice: 0, widthCm: 10, heightCm: 15, displayOrder: 1 },
    { name: '13x18', extraPrice: 5000, widthCm: 13, heightCm: 18, displayOrder: 2 },
    { name: '15x21', extraPrice: 15000, widthCm: 15, heightCm: 21, displayOrder: 3 },
    { name: '20x30', extraPrice: 35000, widthCm: 20, heightCm: 30, displayOrder: 4 },
    { name: '30x40', extraPrice: 70000, widthCm: 30, heightCm: 40, displayOrder: 5 },
  ],
  frames: [
    { name: 'Không khung', extraPrice: 0, displayOrder: 1 },
    { name: 'Viền trắng', extraPrice: 20000, displayOrder: 2 },
    { name: 'Viền đen', extraPrice: 20000, displayOrder: 3 },
    { name: 'Khung gỗ', extraPrice: 75000, displayOrder: 4 },
    { name: 'Khung nhựa', extraPrice: 45000, displayOrder: 5 },
    { name: 'Khung composite', extraPrice: 60000, displayOrder: 6 },
  ],
  glasses: [
    { name: 'Không kính', extraPrice: 0, displayOrder: 1 },
    { name: 'Kính thường', extraPrice: 20000, displayOrder: 2 },
    { name: 'Kính mờ', extraPrice: 35000, displayOrder: 3 },
    { name: 'Kính chống lóa', extraPrice: 50000, displayOrder: 4 },
  ],
} as const;

export async function ensureDefaultPrintCatalog() {
  for (const [kind, rows] of Object.entries(DEFAULT_PRINT_CATALOG) as Array<
    [keyof typeof optionModels, readonly Record<string, unknown>[]]
  >) {
    const Model = optionModels[kind];
    if ((await Model.countDocuments({})) === 0) {
      await Model.insertMany(rows.map((row) => ({ ...row, active: true, deletedAt: null })));
    }
  }
}

export async function loadPrintCatalog(includeInactive = false): Promise<{
  materials: Record<string, unknown>[];
  sizes: Record<string, unknown>[];
  frames: Record<string, unknown>[];
  glasses: Record<string, unknown>[];
  products: Record<string, unknown>[];
}> {
  const filter = includeInactive
    ? { deletedAt: null }
    : { deletedAt: null, active: true };
  const sort = { displayOrder: 1 as const, name: 1 as const };
  const [materials, sizes, frames, glasses, products] = await Promise.all([
    PrintMaterial.find(filter).sort(sort).lean(),
    PrintSize.find(filter).sort(sort).lean(),
    PrintFrame.find(filter).sort(sort).lean(),
    PrintGlass.find(filter).sort(sort).lean(),
    PrintProduct.find(filter).sort(sort).lean(),
  ]);
  return { materials, sizes, frames, glasses, products };
}

export async function loadPrintCatalogLookup(): Promise<PrintCatalogLookup> {
  const toMap = (rows: IPrintCatalogOption[]) =>
    new Map(
      rows.map((row) => [
        String(row._id),
        {
          id: String(row._id),
          name: row.name,
          extraPrice: row.extraPrice,
          active: row.active,
          deletedAt: row.deletedAt,
        },
      ]),
    );
  const [materials, sizes, frames, glasses] = await Promise.all([
    PrintMaterial.find().lean<IPrintCatalogOption[]>(),
    PrintSize.find().lean<IPrintCatalogOption[]>(),
    PrintFrame.find().lean<IPrintCatalogOption[]>(),
    PrintGlass.find().lean<IPrintCatalogOption[]>(),
  ]);
  return {
    materials: toMap(materials),
    sizes: toMap(sizes),
    frames: toMap(frames),
    glasses: toMap(glasses),
  };
}

function validateSafeImageUrl(raw: unknown) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') throw new WorkflowProblem(400, 'Đường dẫn ảnh minh họa không hợp lệ.');
  const trimmed = raw.trim();
  if (
    /^\/api\/media\/print-catalog\/[a-f0-9-]{36}\.webp$/.test(trimmed) ||
    /^https:\/\//i.test(trimmed)
  ) {
    return trimmed.slice(0, 500);
  }
  throw new WorkflowProblem(400, 'Chỉ nhận ảnh minh họa tải lên hoặc URL HTTPS.');
}

function parseOptionPayload(raw: Record<string, unknown>, kind: PrintCatalogKind) {
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name || name.length > 160) {
    throw new WorkflowProblem(400, 'Vui lòng nhập tên lựa chọn hợp lệ (1–160 ký tự).');
  }
  const priceField = kind === 'products' ? 'basePrice' : 'extraPrice';
  const price = Number(raw[priceField] ?? raw.extraPrice ?? raw.basePrice ?? 0);
  if (!Number.isSafeInteger(price) || price < 0 || price > 100_000_000) {
    throw new WorkflowProblem(400, 'Giá phải là số nguyên không âm.');
  }
  const displayOrder = Number(raw.displayOrder ?? 0);
  if (!Number.isSafeInteger(displayOrder) || displayOrder < 0 || displayOrder > 10000) {
    throw new WorkflowProblem(400, 'Thứ tự hiển thị phải là số nguyên từ 0 đến 10000.');
  }
  const active = raw.active !== false;
  const imageUrl = validateSafeImageUrl(raw.imageUrl);

  if (kind === 'products') {
    const description =
      typeof raw.description === 'string' ? raw.description.trim().slice(0, 1000) : '';
    const refId = (val: unknown) =>
      typeof val === 'string' && isValidObjectId(val) ? val : null;
    return {
      name,
      description,
      imageUrl,
      basePrice: price,
      defaultMaterial: refId(raw.defaultMaterial),
      defaultSize: refId(raw.defaultSize),
      defaultFrame: refId(raw.defaultFrame),
      defaultGlass: refId(raw.defaultGlass),
      active,
      displayOrder,
    };
  }
  const dimensions: Record<string, number> = {};
  if (kind === 'sizes') {
    if (raw.widthCm !== undefined && raw.widthCm !== null && raw.widthCm !== '') {
      const w = Number(raw.widthCm);
      if (!Number.isFinite(w) || w < 1 || w > 500)
        throw new WorkflowProblem(400, 'Chiều rộng ảnh (cm) không hợp lệ.');
      dimensions.widthCm = w;
    }
    if (raw.heightCm !== undefined && raw.heightCm !== null && raw.heightCm !== '') {
      const h = Number(raw.heightCm);
      if (!Number.isFinite(h) || h < 1 || h > 500)
        throw new WorkflowProblem(400, 'Chiều cao ảnh (cm) không hợp lệ.');
      dimensions.heightCm = h;
    }
  }
  return { name, imageUrl, extraPrice: price, active, displayOrder, ...dimensions };
}

export async function createPrintCatalogItem(
  kind: PrintCatalogKind,
  body: Record<string, unknown>,
) {
  const payload = parseOptionPayload(body, kind);
  if (kind === 'products') {
    return PrintProduct.create(payload);
  }
  const Model = optionModels[kind];
  return Model.create(payload);
}

export async function updatePrintCatalogItem(
  kind: PrintCatalogKind,
  id: string,
  body: Record<string, unknown>,
) {
  if (!isValidObjectId(id)) throw new WorkflowProblem(400, 'Mã danh mục in không hợp lệ.');
  const payload = parseOptionPayload(body, kind);
  const Model: any = kind === 'products' ? PrintProduct : optionModels[kind];
  const updated = await Model.findOneAndUpdate(
    { _id: id, deletedAt: null },
    { $set: payload },
    { new: true, runValidators: true },
  ).lean();
  if (!updated) throw new WorkflowProblem(404, 'Không tìm thấy mục danh mục in.');
  return updated;
}

export async function softDeletePrintCatalogItem(kind: PrintCatalogKind, id: string) {
  if (!isValidObjectId(id)) throw new WorkflowProblem(400, 'Mã danh mục in không hợp lệ.');
  const Model: any = kind === 'products' ? PrintProduct : optionModels[kind];
  const updated = await Model.findOneAndUpdate(
    { _id: id, deletedAt: null },
    { $set: { deletedAt: new Date(), active: false } },
    { new: true },
  ).lean();
  if (!updated) throw new WorkflowProblem(404, 'Không tìm thấy mục danh mục in.');
  return updated;
}
