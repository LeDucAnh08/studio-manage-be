import { integer, SqlProblem, type SqlUnit } from './database';
import { rentalPolicy, rentalPeriod, rentalLines } from './rentalStore';
import { digest } from './commands';
import { text, packageDto } from './catalog';
import { readAgreement } from './yearbook';
export function saleSummaryFingerprint(value: unknown) {
  // MySQL JSON canonicalizes object key order; array order remains significant.
  const sort = (entry: any): any =>
    Array.isArray(entry)
      ? entry.map(sort)
      : entry && typeof entry === 'object'
        ? Object.fromEntries(
            Object.keys(entry)
              .sort()
              .map((key) => [key, sort(entry[key])]),
          )
        : entry;
  return digest(sort(JSON.parse(JSON.stringify(value))));
}
export async function saleSummary(unit: SqlUnit, service: string, input: any) {
  text(input.contactName, service === 'rental' ? 120 : 100);
  const phone = text(input.phone, 25);
  if (!/^(?:0|\+84)[1-9]\d{8}$/.test(phone.replace(/[ ().-]/g, '')))
    throw new SqlProblem(400, 'Nhập số điện thoại hợp lệ.');
  const start = new Date(input.startAt || input.receiveDate);
  if (service !== 'rental' && (!Number.isFinite(+start) || start <= new Date()))
    throw new SqlProblem(400, 'Chọn thời gian trong tương lai.');
  const base = {
    contactName: input.contactName,
    phone: input.phone,
    note: input.note || input.brief || '',
    startAt: input.startAt || input.receiveDate,
    endAt: input.endAt || input.returnDate || null,
  };
  if (service === 'yearbook') {
    const id = await unit.resolve('yearbook_packages', input.packageId, ['packages']);
    const pkg = await unit.one('SELECT * FROM yearbook_packages WHERE id=?', [id]);
    if (!pkg) throw new SqlProblem(400, 'Gói chụp không còn khả dụng.');
    const agreement = readAgreement(
      input.packageAgreement,
      await packageDto(unit, pkg),
      integer(input.members, 'Sĩ số', 1, 1000),
      start,
      new Date(input.endAt),
    );
    if (!agreement) throw new SqlProblem(400, 'Kiểm tra và đồng ý thông tin gói trước khi gửi.');
    const total = integer(pkg.price_per_member) * integer(input.members, 'Sĩ số', 1, 1000);
    return {
      ...base,
      name: pkg.name,
      total,
      deposit: agreement.depositRequired,
      terms: agreement.terms,
      editingTerms: agreement.editingTerms,
      packageUpdatedAt: pkg.updated_at,
      className: input.className,
      school: input.school,
      members: input.members,
      duration: pkg.duration,
      depositPercent: pkg.deposit_percent,
      holdHours: pkg.deposit_hold_hours,
    };
  }
  if (service === 'concept') {
    const id = await unit.resolve('concepts', input.packageId, [
      'conceptdetails',
      'concept_details',
      'concepts',
    ]);
    const pkg = await unit.one('SELECT * FROM concepts WHERE id=? AND active=1', [id]);
    if (!pkg || pkg.version !== input.packageVersion)
      throw new SqlProblem(409, 'Concept đã thay đổi. Vui lòng chọn lại trước khi gửi.');
    const photoId = await unit.resolve('users', input.photographerId, ['users']);
    const photo = await unit.one(
      'SELECT name,username FROM users WHERE id=? AND is_active=1 AND role_id=3',
      [photoId],
    );
    if (!photo) throw new SqlProblem(409, 'Thợ chụp không còn hoạt động.');
    const total = integer(pkg.price);
    return {
      ...base,
      name: pkg.name,
      total,
      deposit: Math.ceil(total * 0.3),
      version: pkg.version,
      duration: pkg.duration_minutes,
      people: input.people,
      photographer: photo.name || photo.username,
      retouchQuota: pkg.retouch_quota,
      extraPhotoPrice: integer(pkg.extra_photo_price),
      costumeCount: pkg.costume_count,
      preparation: pkg.preparation,
      wardrobeGuidance: pkg.wardrobe_guidance,
    };
  }
  const days = rentalPeriod(input.receiveDate, input.returnDate).rentalDays;
  const lines = (await rentalLines(unit, input.lines)).map(
    ({ name, size, quantity, unitPrice }) => ({ name, size, quantity, unitPrice }),
  );
  const total = lines.reduce((sum, line) => sum + line.unitPrice * line.quantity * days, 0);
  return {
    ...base,
    name: 'Thuê trang phục',
    total,
    deposit: Math.ceil(total * 0.3),
    days,
    lines,
    policy: rentalPolicy(),
  };
}
