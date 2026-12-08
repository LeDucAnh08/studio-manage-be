import { integer, readJson, SqlProblem, externalAliases, type SqlUnit } from './database';

export const CONCEPT_SETTINGS = Object.freeze({
  openMinutes: 540,
  closeMinutes: 1140,
  stepMinutes: 30,
  bufferMinutes: 60,
  horizonDays: 90,
  minAdvanceDays: 3,
  closedWeekdays: [] as number[],
  version: 0,
});
export function text(value: unknown, max: number, required = true): string {
  if (value === undefined && !required) return '';
  if (typeof value !== 'string' || value.length > max || (required && !value.trim()))
    throw new SqlProblem(
      400,
      `Nội dung ${required ? 'bắt buộc và ' : ''}không được vượt quá ${max} ký tự.`,
    );
  return value.trim();
}
export function conceptImage(value: unknown): string {
  if (typeof value === 'string' && /^\/images\/concepts\/[a-z0-9][a-z0-9-]*\.webp$/.test(value))
    return value;
  const raw = text(value, 1000);
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
  } catch {}
  throw new SqlProblem(400, 'Dùng đường dẫn HTTPS hợp lệ.');
}
export const vietnamDate = (value: Date | string | number) =>
  new Date(+new Date(value) + 7 * 3600000).toISOString().slice(0, 10);
export function conceptRange(
  pkg: { durationMinutes: number },
  value: unknown,
  now = new Date(),
  newDate = true,
) {
  if (typeof value !== 'string' || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value))
    throw new SqlProblem(400, 'Ngày giờ cần kèm múi giờ.');
  const start = new Date(value),
    end = new Date(+start + pkg.durationMinutes * 60000);
  if (!Number.isFinite(+start)) throw new SqlProblem(400, 'Ngày giờ không hợp lệ.');
  const shifted = new Date(+start + 7 * 3600000),
    minutes = shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
  const minDay = new Date(vietnamDate(now) + 'T00:00:00Z');
  minDay.setUTCDate(minDay.getUTCDate() + 3);
  if (
    (newDate && vietnamDate(start) < minDay.toISOString().slice(0, 10)) ||
    +start <= +now ||
    +start > +now + 90 * 86400000 ||
    minutes < 540 ||
    minutes + pkg.durationMinutes > 1140 ||
    (minutes - 540) % 30 ||
    shifted.getUTCSeconds() ||
    shifted.getUTCMilliseconds()
  )
    throw new SqlProblem(
      400,
      'Chọn lịch trước tối thiểu 3 ngày, trong giờ 09:00–19:00 và lịch được đặt.',
    );
  return { start, end, cfg: CONCEPT_SETTINGS };
}
export async function costumeTypes(unit: SqlUnit) {
  return Promise.all(
    (await unit.rows('SELECT * FROM costume_types ORDER BY name,id')).map(async (row) => ({
      _id: await unit.external('costume_types', row.id, 'costumetypes'),
      name: row.name,
      description: row.description || '',
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    })),
  );
}
export async function costumeDto(unit: SqlUnit, row: Record<string, any>) {
  return (await costumesDto(unit, [row]))[0];
}
export async function costumesDto(unit: SqlUnit, rows: Record<string, any>[]) {
  if (!rows.length) return [];
  const ids = rows.map((row) => String(row.id)),
    typeIds = [
      ...new Set(
        rows.filter((row) => row.costume_type_id).map((row) => String(row.costume_type_id)),
      ),
    ];
  const types = typeIds.length
    ? await unit.rows(
        `SELECT * FROM costume_types WHERE id IN (${typeIds.map(() => '?').join(',')})`,
        typeIds,
      )
    : [];
  const aliases = await externalAliases(unit, 'costumes', ids, 'costumes'),
    typeAliases = await externalAliases(unit, 'costume_types', typeIds, 'costumetypes');
  const inventory = await unit.rows<{
    costume_id: string;
    size: string;
    condition: string;
    quantity: number;
  }>(
    `SELECT costume_id,size,\`condition\`,quantity FROM costume_inventory WHERE costume_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`,
    ids,
  );
  return rows.map((row) => {
    const type = types.find((type) => String(type.id) === String(row.costume_type_id));
    return {
      _id: aliases.get(String(row.id))!,
      name: row.name,
      description: row.description || '',
      gender: row.gender,
      itemKind: row.item_kind,
      isRentalItem: !!row.is_rental_item,
      rentalPrice: integer(row.rental_price),
      rentalDailyPrice: row.rental_daily_price === null ? null : integer(row.rental_daily_price),
      rentalSecurityDeposit:
        row.rental_security_deposit === null ? null : integer(row.rental_security_deposit),
      compensationPrice:
        row.compensation_price === null || row.compensation_price === undefined
          ? null
          : integer(row.compensation_price),
      type: type ? { _id: typeAliases.get(String(type.id))!, name: type.name } : null,
      inventory: inventory
        .filter((value) => String(value.costume_id) === String(row.id))
        .map(({ size, condition, quantity }) => ({ size, condition, quantity: integer(quantity) })),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  });
}
export async function packageDto(unit: SqlUnit, row: Record<string, any>, details = true) {
  const types = await unit.rows(
    'SELECT t.* FROM costume_types t JOIN yearbook_package_costume_types p ON p.costume_type_id=t.id WHERE p.package_id=? ORDER BY t.id',
    [row.id],
  );
  return {
    _id: await unit.external('yearbook_packages', row.id, 'packages'),
    name: row.name,
    pricePerMember: integer(row.price_per_member),
    depositPercent: row.deposit_percent,
    depositHoldHours: row.deposit_hold_hours,
    duration: row.duration || undefined,
    crewRatio: row.crew_ratio || undefined,
    editingScope: row.editing_scope || undefined,
    deliveryDays: row.delivery_days ?? undefined,
    studentsPerCrew: row.students_per_crew ?? undefined,
    description: row.description || '',
    isPopular: !!row.is_popular,
    costumes: await Promise.all(
      types.map(async (type) => ({
        _id: await unit.external('costume_types', type.id, 'costumetypes'),
        name: type.name,
        description: type.description || '',
      })),
    ),
    detailsVersion: row.details_version,
    printGift: readJson(row.print_gift, undefined),
    ...(details ? { details: readJson(row.details, undefined) } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
export async function conceptDto(unit: SqlUnit, row: Record<string, any>) {
  const types = await unit.rows(
    'SELECT costume_type_id FROM concept_costume_types WHERE concept_id=? ORDER BY costume_type_id',
    [row.id],
  );
  return {
    _id: await unit.external('concepts', row.id, 'concepts'),
    name: row.name,
    description: row.description || '',
    coverUrl: row.cover_url || '',
    story: row.story || '',
    styleSummary: row.style_summary || '',
    audience: row.audience || '',
    setting: row.setting || '',
    wardrobeGuidance: row.wardrobe_guidance || '',
    preparation: row.preparation || '',
    gallery: readJson(row.gallery, []),
    active: !!row.active,
    version: row.version,
    price: integer(row.price),
    durationMinutes: row.duration_minutes,
    maxPeople: row.max_people,
    retouchQuota: row.retouch_quota,
    extraPhotoPrice: integer(row.extra_photo_price),
    costumeCount: row.costume_count,
    costumeTypes: await Promise.all(
      types.map((type) => unit.external('costume_types', type.costume_type_id, 'costumetypes')),
    ),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
export async function conceptPackageDto(unit: SqlUnit, row: Record<string, any>) {
  const contents = readJson<Record<string, any>>(row.content, {}),
    types = await unit.rows<{ costume_type_id: string }>(
      'SELECT costume_type_id FROM concept_costume_types WHERE concept_id=? ORDER BY costume_type_id',
      [row.id],
    );
  const canonical = await unit.one<{ source_id: string }>(
    "SELECT source_id FROM legacy_id_map WHERE target_table='concepts' AND target_id=? AND source_collection='concept_details' AND source_path='catalog_current' LIMIT 1",
    [row.id],
  );
  return {
    ...contents,
    _id: canonical?.source_id || String(row.id),
    concept: await unit.external('concepts', row.id, 'concepts'),
    name: contents.serviceName || row.name,
    imageUrl: row.service_image_url || '',
    price: integer(row.price),
    durationMinutes: row.duration_minutes,
    maxPeople: row.max_people,
    retouchQuota: row.retouch_quota,
    extraPhotoPrice: integer(row.extra_photo_price),
    costumeCount: row.costume_count,
    costumeTypes: await Promise.all(
      types.map((type) => unit.external('costume_types', type.costume_type_id, 'costumetypes')),
    ),
    active: !!row.active,
    version: row.version,
  };
}
export async function loadConceptPackage(unit: SqlUnit, value: unknown, active = true) {
  const id = await unit.resolve('concepts', value, ['concept_details', 'concepts']);
  const row = await unit.one(
    'SELECT * FROM concepts WHERE id=?' + (active ? ' AND active=1 AND deleted_at IS NULL' : ''),
    [id],
  );
  if (!row) throw new SqlProblem(404, 'Không tìm thấy gói.');
  if (active && typeof value === 'string' && /^[a-f0-9]{24}$/i.test(value)) {
    const alias = await unit.one(
      "SELECT source_id FROM legacy_id_map WHERE target_table='concepts' AND target_id=? AND source_id=? AND source_collection='concept_details' AND source_path=''",
      [id, value],
    );
    if (
      alias &&
      !(await unit.one(
        "SELECT source_id FROM legacy_id_map WHERE target_table='concepts' AND target_id=? AND source_id=? AND source_path='catalog_current'",
        [id, value],
      ))
    )
      throw new SqlProblem(
        409,
        'Gói đã thay đổi. Vui lòng chọn lại dịch vụ và xác nhận giá hiện tại.',
      );
  }
  return { row, pkg: await conceptPackageDto(unit, row) };
}
