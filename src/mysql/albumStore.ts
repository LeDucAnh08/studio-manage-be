import { randomBytes } from 'node:crypto';
import { SqlProblem, SqlUnit, readJson } from './database';
import { SqlActor } from './http';

export type AlbumService = 'yearbook' | 'concept';
export const isAdmin = (user: SqlActor) => user.roles.some((r) => r === 0 || r === 1);
export async function albumAccess(
  unit: SqlUnit,
  service: AlbumService,
  id: string,
  user: SqlActor,
  write = false,
) {
  const orderId = await unit.resolve('orders', id, [
    service === 'yearbook' ? 'bookings' : 'conceptorders',
  ]);
  const order = await unit.one(
    `SELECT o.*,s.* FROM orders o JOIN ${service === 'yearbook' ? 'yearbook_orders' : 'concept_orders'} s ON s.order_id=o.id WHERE o.id=? AND o.service_type=?${write ? ' FOR UPDATE' : ''}`,
    [orderId, service],
  );
  if (!order) throw new SqlProblem(404, 'Không tìm thấy hồ sơ bàn giao.');
  const crew = await unit.one(
    "SELECT id FROM order_crew WHERE order_id=? AND user_id=? AND phase IN ('assigned','resource') AND (status IS NULL OR status NOT IN ('expired','released')) LIMIT 1",
    [orderId, user.sqlId],
  );
  const staff = isAdmin(user) || (user.roles.includes(3) && !!crew);
  const owner = user.roles.includes(6) && String(order.client_id) === user.sqlId;
  if (!staff && !owner) throw new SqlProblem(404, 'Không tìm thấy hồ sơ bàn giao.');
  const paid = !!(await unit.one(
    "SELECT id FROM payment_requests WHERE order_id=? AND kind='balance' AND status='paid' LIMIT 1",
    [orderId],
  ));
  const open =
    service === 'yearbook'
      ? order.intake_status === 'approved' && order.lifecycle !== 'cancelled'
      : ['shot', 'completed'].includes(order.status) && paid;
  if (service === 'concept' && !staff && !open) throw new SqlProblem(404, 'Album chưa mở.');
  return { orderId, order, staff, owner, open, paid };
}
export type AlbumAccess = Awaited<ReturnType<typeof albumAccess>>;
export async function resolveRevision(unit: SqlUnit, value: unknown, orderId: string) {
  if (
    typeof value !== 'string' ||
    !/^(?:[1-9]\d{0,19}|[a-f0-9]{24}|[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})$/i.test(
      value,
    )
  )
    throw new SqlProblem(400, 'Mã yêu cầu chỉnh sửa không hợp lệ.');
  if (/^[1-9]\d{0,19}$/.test(value)) return unit.resolve('revision_requests', value);
  const rows = await unit.rows(
    "SELECT DISTINCT CAST(m.target_id AS CHAR) AS id FROM legacy_id_map m JOIN revision_requests r ON r.id=m.target_id WHERE m.target_table='revision_requests' AND m.source_id=? AND r.order_id=?",
    [value.toLowerCase(), orderId],
  );
  if (rows.length !== 1) throw new SqlProblem(404, 'Không tìm thấy yêu cầu chỉnh sửa.');
  return rows[0].id as string;
}
export async function requireUpload(
  unit: SqlUnit,
  service: AlbumService,
  id: string,
  user: SqlActor,
  write = false,
) {
  const access = await albumAccess(unit, service, id, user, write);
  if (write && !access.staff) throw new SqlProblem(403, 'Chỉ ekip phụ trách được tải ảnh.');
  if (service === 'yearbook') {
    if (
      write &&
      (!access.open ||
        !['editing', 'revision_requested'].includes(access.order.lifecycle) ||
        !(await unit.one('SELECT id FROM schedules WHERE order_id=?', [access.orderId])))
    )
      throw new SqlProblem(409, 'Chỉ tải ảnh khi đơn đang hậu kỳ hoặc cần chỉnh sửa.');
  } else if (!['shot', 'completed'].includes(access.order.status))
    throw new SqlProblem(409, 'Buổi chụp chưa hoàn tất.');
  return access;
}
export async function ensureAlbum(
  unit: SqlUnit,
  service: AlbumService,
  orderId: string,
  title = 'Album',
): Promise<Record<string, any>> {
  let album = await unit.one<Record<string, any>>('SELECT * FROM albums WHERE order_id=?', [
    orderId,
  ]);
  if (!album) {
    const id = await unit.insert('albums', {
      order_id: orderId,
      service_type: service,
      title,
      public_id: randomBytes(18).toString('base64url'),
      status: 'draft',
      version: 0,
      selection_limit: 0,
      selection_round: 0,
      extra_amount: 0,
      delivery_version: 0,
      allow_download: service === 'concept',
      created_at: new Date(),
      updated_at: new Date(),
    });
    album = (await unit.one('SELECT * FROM albums WHERE id=?', [id]))!;
  }
  return album;
}
export async function drivePhotoDto(
  unit: SqlUnit,
  p: Record<string, any>,
  service: AlbumService,
  guest = false,
) {
  const drive = readJson<Record<string, any>>(p.drive_metadata, {});
  return {
    id: await unit.external('album_photos', p.id),
    source: 'drive',
    name: drive.name,
    driveId: p.drive_id,
    sourceVersion: drive.checksum || drive.version,
    width: drive.width,
    height: drive.height,
    folderId: drive.folderId,
    [service === 'yearbook' ? 'deliveryVersion' : 'version']: p.version,
    available: !!p.available,
    ...(!guest ? { selected: !!p.selected, note: p.note || '' } : {}),
  };
}
export async function uploadDto(
  unit: SqlUnit,
  p: Record<string, any>,
  service: AlbumService = 'concept',
) {
  return {
    id: await unit.external('uploaded_delivery_files', p.id),
    source: 'local',
    name: p.name,
    width: p.width,
    height: p.height,
    ...(service === 'concept' ? { available: !p.deleted_at } : {}),
    ...(p.original_photo_id
      ? { originalPhotoId: await unit.external('album_photos', p.original_photo_id) }
      : {}),
  };
}
export async function publishedVersions(unit: SqlUnit, photoId: string) {
  return (
    await unit.rows(
      'SELECT d.version FROM delivery_items i JOIN deliveries d ON d.id=i.delivery_id WHERE i.uploaded_file_id=? ORDER BY d.version',
      [photoId],
    )
  ).map((p) => Number(p.version));
}
export async function revisionDtos(unit: SqlUnit, orderId: string) {
  const rows = await unit.rows(
    'SELECT r.*,p.reference FROM revision_requests r LEFT JOIN payment_requests p ON p.id=r.payment_request_id WHERE r.order_id=? ORDER BY r.id',
    [orderId],
  );
  return Promise.all(
    rows.map(async (r) => ({
      id: await unit.external('revision_requests', r.id),
      round: r.round_no,
      version: r.delivery_version,
      at: r.requested_at,
      status: r.status,
      amount: r.amount === null ? undefined : Number(r.amount),
      terms: r.terms,
      reference: r.reference,
      acceptedAt: r.accepted_at,
      items: await Promise.all(
        (
          await unit.rows('SELECT * FROM revision_items WHERE revision_id=? ORDER BY position', [
            r.id,
          ])
        ).map(async (i) => ({
          photoId: i.is_general
            ? 'general'
            : await unit.external(
                i.uploaded_file_id ? 'uploaded_delivery_files' : 'album_photos',
                i.uploaded_file_id || i.album_photo_id,
              ),
          note: i.note,
          resolved: !!i.resolved,
        })),
      ),
      kind: r.kind,
    })),
  );
}
export async function albumDto(
  unit: SqlUnit,
  a: Record<string, any>,
  access: AlbumAccess,
  guest = false,
) {
  const service = a.service_type as AlbumService;
  const versions = await unit.rows('SELECT * FROM deliveries WHERE order_id=? ORDER BY version', [
    access.orderId,
  ]);
  const photos = await unit.rows(
    `SELECT p.* FROM album_photos p WHERE p.album_id=?${access.staff ? '' : ' AND p.version>=0'} AND (p.version<=0 OR EXISTS(SELECT 1 FROM delivery_items i JOIN deliveries d ON d.id=i.delivery_id WHERE i.album_photo_id=p.id AND d.order_id=?)) ORDER BY p.version,p.position`,
    [a.id, access.orderId],
  );
  const uploads = await unit.rows(
    'SELECT * FROM uploaded_delivery_files WHERE order_id=? AND deleted_at IS NULL ORDER BY created_at,id',
    [access.orderId],
  );
  const replacements: any[] = [],
    locals: any[] = [],
    latest = new Map<string, any>();
  for (const p of uploads) {
    const pub = await publishedVersions(unit, p.id);
    const dto = await uploadDto(unit, p, service);
    for (const version of pub) locals.push({ ...dto, version, available: true });
    if (!p.original_photo_id || (!access.staff && !pub.length)) continue;
    const version = pub.at(-1) ?? -1;
    const replacement = {
      ...dto,
      [service === 'yearbook' ? 'deliveryVersion' : 'version']: version,
      available: true,
    };
    if (!pub.length) replacements.push(replacement);
    else if (
      (latest.get(String(p.original_photo_id))?.version ??
        latest.get(String(p.original_photo_id))?.deliveryVersion ??
        -1) < version
    )
      latest.set(String(p.original_photo_id), replacement);
  }
  replacements.unshift(...latest.values());
  const folders = await unit.rows(
    'SELECT * FROM album_folders WHERE album_id=? ORDER BY position',
    [a.id],
  );
  const rounds = await unit.rows(
    'SELECT * FROM album_selection_rounds WHERE album_id=? ORDER BY round_no',
    [a.id],
  );
  const selections = await Promise.all(
    rounds.map(async (r) => ({
      round: r.round_no,
      at: r.finalized_at,
      extra: Number(r.extra_amount || 0),
      photos: await Promise.all(
        (
          await unit.rows('SELECT * FROM album_selections WHERE round_id=? ORDER BY position', [
            r.id,
          ])
        ).map(async (p) => ({
          photoId: p.photo_id ? await unit.external('album_photos', p.photo_id) : undefined,
          driveId: p.drive_id_snapshot,
          name: p.name_snapshot,
          note: p.note,
          checksum: p.checksum_snapshot,
        })),
      ),
    })),
  );
  const revisions = service === 'concept' ? await revisionDtos(unit, access.orderId) : [];
  const common = {
    publicId: a.public_id,
    title: a.title,
    status: a.status,
    version: a.version,
    limit: a.selection_limit || 0,
    coverId: a.cover_drive_id,
    photos: await Promise.all(photos.map((p) => drivePhotoDto(unit, p, service, guest))),
    ...(replacements.length ? { replacements } : {}),
  };
  if (service === 'yearbook')
    return {
      ...common,
      folders: folders.map((f) => ({
        id: f.drive_folder_id,
        name: f.name,
        ...(access.staff
          ? {
              url: `https://drive.google.com/drive/folders/${f.drive_folder_id}${f.resource_key ? '?resourcekey=' + f.resource_key : ''}`,
            }
          : {}),
      })),
      finalizedAt: a.finalized_at,
      latestDeliveryVersion: Number(access.order.delivery_version || 0),
      canCommentDelivery: access.order.lifecycle === 'delivered',
      canSelect: a.status === 'open' && access.order.lifecycle === 'editing',
      deliveryVersions: versions
        .filter((d) => d.source === 'drive' || photos.some((p) => p.version === d.version))
        .map((d) => d.version),
      ...(access.staff
        ? {
            shared: !!a.shared,
            skipped: readJson(a.skipped, []),
            workflowVersion: access.order.version,
            lifecycle: access.order.lifecycle,
            selectionHistory: readJson(
              a.selection_history,
              selections.map((s) => ({ round: s.round, at: s.at, count: s.photos.length })),
            ),
          }
        : {}),
    };
  return {
    ...common,
    photos: [...common.photos, ...locals],
    selectionRound: a.selection_round || 0,
    deliveryVersion: a.delivery_version || 0,
    allowDownload: !guest && !!a.allow_download,
    ...(!guest
      ? {
          extraAmount: Number(a.extra_amount || 0),
          selections,
          feedbackRounds: revisions.filter((r) => r.kind === 'free'),
          paidRequests: revisions.filter((r) => r.kind === 'paid'),
        }
      : {}),
    freeRoundsUsed: revisions.filter((r) => r.kind === 'free').length,
    deliveries: versions.map((d) => ({
      version: d.version,
      at: d.delivered_at,
      ...(d.source ? { source: d.source } : {}),
    })),
    ...(access.staff
      ? {
          folders: folders.map(
            (f) =>
              `https://drive.google.com/drive/folders/${f.drive_folder_id}${f.resource_key ? '?resourcekey=' + f.resource_key : ''}`,
          ),
          share: { publicId: a.shared ? a.public_id : undefined, expiresAt: a.share_expires_at },
        }
      : {}),
  };
}
export async function albumEvent(
  unit: SqlUnit,
  access: AlbumAccess,
  service: AlbumService,
  operation: string,
  user: SqlActor,
  message: string,
) {
  await unit.insert('order_events', {
    order_id: access.orderId,
    source: service === 'yearbook' ? 'workflow' : 'concept',
    action: 'album.' + operation,
    message,
    audience: 'admin',
    actor_id: user.sqlId,
    occurred_at: new Date(),
  });
  await unit.execute('UPDATE orders SET version=version+1,updated_at=UTC_TIMESTAMP(3) WHERE id=?', [
    access.orderId,
  ]);
}
