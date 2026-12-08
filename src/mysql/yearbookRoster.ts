import { integer, json, readJson, SqlProblem, type SqlUnit } from './database';
import { digest } from './commands';
import { text } from './catalog';
import { appendActivity } from '../services/classCrm';
import { yearbookRoster, type YearbookRow } from './yearbookStore';

export async function defaultSuperadminUser(unit: SqlUnit) {
  const username = (process.env.SEED_ADMIN_USERNAME || 'superadmin').trim();
  const byUsername = await unit.one<{ id: string; name: string; username: string }>(
    'SELECT CAST(id AS CHAR) AS id, name, username FROM users WHERE username=? AND is_active=1 LIMIT 1',
    [username],
  );
  if (byUsername) return byUsername;
  return unit.one<{ id: string; name: string; username: string }>(
    'SELECT CAST(id AS CHAR) AS id, name, username FROM users WHERE role_id=0 AND is_active=1 ORDER BY id LIMIT 1',
  );
}

export function normalizeYearbookMember(input: any) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new SqlProblem(400, 'Thông tin học sinh không hợp lệ.');
  const measurement = (value: unknown, label: string, maximum: number) => {
    if (value === undefined || value === null || value === '') return null;
    if (typeof value !== 'number' && typeof value !== 'string')
      throw new SqlProblem(400, `${label} không hợp lệ.`);
    const number = Number(value);
    if (!Number.isFinite(number) || number < 1 || number > maximum)
      throw new SqlProblem(400, `${label} phải từ 1 đến ${maximum}.`);
    return number;
  };
  if (
    input.gender !== undefined &&
    input.gender !== null &&
    !['male', 'female', 'other'].includes(input.gender)
  )
    throw new SqlProblem(400, 'Giới tính học sinh không hợp lệ.');
  const sizes = input.costumeSizes || [];
  if (
    !Array.isArray(sizes) ||
    sizes.length > 20 ||
    sizes.some(
      (size: any) =>
        typeof size?.costumeId !== 'string' ||
        typeof size?.size !== 'string' ||
        !size.size.trim() ||
        size.size.length > 20,
    )
  )
    throw new SqlProblem(400, 'Kích cỡ trang phục không hợp lệ.');
  return {
    name: text(input.name, 100),
    gender: input.gender || null,
    contact: text(input.contact ?? input.phone ?? '', 80, false),
    height_cm: measurement(input.height, 'Chiều cao', 250),
    weight_kg: measurement(input.weight, 'Cân nặng', 500),
    pants_size: text(input.pantsSize || '', 20, false),
    shirt_size: text(input.shirtSize || '', 20, false),
    notes: text(input.notes || '', 500, false),
  };
}
export async function initializeYearbookWorkflow(unit: SqlUnit, row: YearbookRow) {
  if (row.workflow_created_at) return;
  const now = new Date();
  await unit.update('yearbook_orders', 'order_id', row.id, {
    lifecycle: 'intake',
    workflow_created_at: now,
    workflow_updated_at: now,
    progress_status: 'not_started',
    delivery_version: 0,
    member_roster_history: json([]),
    member_entry_opened: false,
  });
  row.workflow_created_at = now;
  row.lifecycle = 'intake';
  row.delivery_version = 0;
  row.progress_status = 'not_started';
  // Intake is an immutable snapshot. Only this first transition copies it into the live roster.
  for (const [position, member] of row.intakeStudents.entries()) {
    const id = await unit.insert('studentYearbook', {
      order_id: row.id,
      class_id: row.class_id || null,
      position,
      ...normalizeYearbookMember(member),
      created_at: now,
      updated_at: now,
    });
    if (member._id)
      await unit.remember('bookingworkflows', String(member._id), 'studentYearbook', id);
  }
}
export async function yearbookClass(unit: SqlUnit, row: YearbookRow) {
  const dep = await unit.one<{ net: number; last_at: Date | null }>(
    "SELECT COALESCE(SUM(CASE WHEN kind='refund' THEN -amount ELSE amount END),0) AS net, MAX(CASE WHEN kind='deposit' THEN received_at ELSE NULL END) AS last_at FROM payments WHERE order_id=?",
    [row.id],
  );
  const depositNet = Math.max(0, Number(dep?.net || 0));
  const isWebPackageOrder = Boolean(row.agreement_snapshot || row.agreement);
  const shouldJumpToNotShot = depositNet > 0 || isWebPackageOrder;
  const superadmin = await defaultSuperadminUser(unit);
  const nowIso = new Date().toISOString();

  let id = row.class_id;
  if (!id) {
    const pkgName = row.packageSnapshot?.name || '';
    const initialLogs = shouldJumpToNotShot
      ? appendActivity([], {
          type: 'stage_change',
          fromStage: 'not_started',
          toStage: 'not_shot',
          note: isWebPackageOrder
            ? 'Lớp tự chọn gói và đặt cọc trên trang web'
            : 'Lớp đã đặt cọc và chốt lịch chụp',
          actorId: superadmin ? await unit.external('users', superadmin.id, 'users') : undefined,
          actorName: 'Hệ thống',
          at: nowIso,
        })
      : [];
    id = await unit.insert('classYearbook', {
      class_name: row.class_name || `${row.contact_name}${pkgName ? ` - ${pkgName}` : ''}`,
      school: row.school || '',
      contact_name: row.contact_name,
      contact_phone: row.phone,
      contact_address: row.location,
      total: 0,
      total_male: 0,
      total_female: 0,
      notes: row.note || '',
      pipeline_stage: shouldJumpToNotShot ? 'not_shot' : 'not_started',
      assigned_sale_id: superadmin?.id || null,
      selected_package_id: row.package_id || null,
      deposit_amount: depositNet,
      deposit_date: depositNet > 0 ? dep?.last_at || new Date() : null,
      expected_shoot_date: row.requested_start_at || null,
      activity_logs: json(initialLogs),
      created_by: row.client_id,
      created_at: new Date(),
      updated_at: new Date(),
    });
    await unit.update('yearbook_orders', 'order_id', row.id, { class_id: id });
    row.class_id = id;
    await unit.execute('UPDATE studentYearbook SET class_id=? WHERE order_id=?', [id, row.id]);
    await unit.execute(
      'UPDATE finance_transactions SET class_id=? WHERE order_id=? AND class_id IS NULL',
      [id, row.id],
    );
  } else if (shouldJumpToNotShot) {
    const existing = await unit.one(
      'SELECT id,pipeline_stage,assigned_sale_id,selected_package_id,deposit_amount,deposit_date,activity_logs FROM classYearbook WHERE id=? FOR UPDATE',
      [id],
    );
    if (existing) {
      const updates: Record<string, any> = { updated_at: new Date() };
      const currentStage = existing.pipeline_stage || 'not_started';
      if (['not_started', 'contacting', 'contacted', 'deposited'].includes(currentStage)) {
        updates.pipeline_stage = 'not_shot';
        updates.activity_logs = json(
          appendActivity(readJson(existing.activity_logs, []), {
            type: 'stage_change',
            fromStage: currentStage,
            toStage: 'not_shot',
            note: isWebPackageOrder
              ? 'Lớp tự chọn gói và đặt cọc trên trang web'
              : 'Lớp đã đặt cọc và chốt lịch chụp',
            actorId: superadmin ? await unit.external('users', superadmin.id, 'users') : undefined,
            actorName: 'Hệ thống',
            at: nowIso,
          }),
        );
      }
      if (!existing.assigned_sale_id && superadmin?.id) {
        updates.assigned_sale_id = superadmin.id;
      }
      if (!existing.selected_package_id && row.package_id) {
        updates.selected_package_id = row.package_id;
      }
      if (depositNet > 0 && Number(existing.deposit_amount || 0) <= 0) {
        updates.deposit_amount = depositNet;
        updates.deposit_date = dep?.last_at || new Date();
      }
      await unit.update('classYearbook', 'id', id, updates);
    }
  }
  await updateYearbookClassCounts(unit, row);
  return String(id);
}
export async function updateYearbookClassCounts(unit: SqlUnit, row: YearbookRow) {
  if (!row.class_id) return;
  const counts = await unit.one(
    "SELECT COUNT(*) AS total,COALESCE(SUM(gender='male'),0) AS total_male,COALESCE(SUM(gender='female'),0) AS total_female FROM studentYearbook WHERE order_id=?",
    [row.id],
  );
  await unit.update('classYearbook', 'id', row.class_id, {
    total: counts!.total,
    total_male: counts!.total_male,
    total_female: counts!.total_female,
    updated_at: new Date(),
  });
}
export function canCollectYearbookMembers(
  row: YearbookRow,
  quote: Record<string, any> | null,
  schedule: Record<string, any> | null,
) {
  return (
    !!quote?.acceptedAt &&
    (row.package_reservation_status
      ? row.package_reservation_status === 'confirmed' && row.lifecycle === 'confirmed'
      : !schedule && ['awaiting_deposit', 'ready_to_confirm'].includes(row.lifecycle))
  );
}
export async function replaceYearbookRoster(
  unit: SqlUnit,
  row: YearbookRow,
  input: unknown,
  userId: string,
) {
  if (!Array.isArray(input) || input.length > integer(row.members_count, 'Sĩ số', 1, 1000))
    throw new SqlProblem(400, 'Danh sách học sinh không được vượt quá sĩ số dự kiến.');
  const existing = await yearbookRoster(unit, row),
    byId = new Map(existing.map((member: any) => [member.sqlId, member]));
  const normalized = [] as { id?: string; data: Record<string, any> }[],
    seen = new Set<string>();
  for (const item of input) {
    let id: string | undefined;
    if (item?._id) {
      id = await unit.resolve('studentYearbook', item._id, ['bookingworkflows', 'students']);
      if (!byId.has(id) || seen.has(id))
        throw new SqlProblem(400, 'Mã học sinh bị trùng hoặc không thuộc đơn này.');
      seen.add(id);
    }
    normalized.push({ id, data: normalizeYearbookMember(item) });
  }
  const history = readJson<any[]>(row.member_roster_history, []);
  history.push({
    version: row.version,
    changedBy: await unit.external('users', userId, 'users'),
    at: new Date(),
    members: existing.map(({ sqlId: _id, ...member }: any) => member),
  });
  await unit.update('yearbook_orders', 'order_id', row.id, {
    member_roster_history: json(history),
  });
  // Move positions outside the input range before assigning the unique order/position keys.
  await unit.execute('UPDATE studentYearbook SET position=position+1000000 WHERE order_id=?', [
    row.id,
  ]);
  for (const member of existing as any[])
    if (!seen.has(member.sqlId))
      await unit.execute('DELETE FROM studentYearbook WHERE id=? AND order_id=?', [
        member.sqlId,
        row.id,
      ]);
  for (const [position, entry] of normalized.entries()) {
    const data = { ...entry.data, position, updated_at: new Date() };
    if (entry.id) await unit.update('studentYearbook', 'id', entry.id, data);
    else
      await unit.insert('studentYearbook', {
        ...data,
        order_id: row.id,
        class_id: row.class_id || null,
        created_at: new Date(),
      });
  }
  await updateYearbookClassCounts(unit, row);
}
export async function submitYearbookMember(unit: SqlUnit, row: YearbookRow, input: any) {
  const requestId = text(input?.requestId, 128);
  if (!/^[\w.:-]{8,128}$/.test(requestId))
    throw new SqlProblem(400, 'Mã gửi thông tin học sinh không hợp lệ.');
  const data = normalizeYearbookMember(input),
    fingerprint = digest({
      name: data.name,
      contact: data.contact,
      gender: data.gender,
      height: data.height_cm,
      weight: data.weight_kg,
      sizes: input.costumeSizes || [],
      pantsSize: data.pants_size,
      shirtSize: data.shirt_size,
      notes: data.notes,
    });
  const prior = await unit.one(
    'SELECT request_fingerprint FROM studentYearbook WHERE order_id=? AND request_id=?',
    [row.id, requestId],
  );
  if (prior) {
    const legacyFingerprint = digest({
      name: data.name,
      contact: data.contact,
      gender: input.gender,
      height: input.height === undefined ? undefined : Number(input.height),
      weight: input.weight === undefined ? undefined : Number(input.weight),
      sizes: input.costumeSizes || [],
    });
    if (
      prior.request_fingerprint !== fingerprint &&
      (prior.request_fingerprint !== legacyFingerprint ||
        data.pants_size ||
        data.shirt_size ||
        data.notes)
    )
      throw new SqlProblem(409, 'Mã gửi đã được dùng cho thông tin học sinh khác.');
    return false;
  }
  const count = Number(
    (await unit.one('SELECT COUNT(*) AS n FROM studentYearbook WHERE order_id=?', [row.id]))!.n,
  );
  if (count >= row.members_count)
    throw new SqlProblem(409, 'Đã nhận đủ thông tin học sinh của lớp.');
  await unit.insert('studentYearbook', {
    order_id: row.id,
    class_id: row.class_id || null,
    position: count,
    request_id: requestId,
    request_fingerprint: fingerprint,
    ...data,
    created_at: new Date(),
    updated_at: new Date(),
  });
  await updateYearbookClassCounts(unit, row);
  return true;
}
