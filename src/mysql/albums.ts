import { Router } from 'express';
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { authenticate, lockActor, sqlProtect } from './accounts';
import { actor, handle, SqlActor } from './http';
import { SqlProblem, SqlUnit, integer, json, readJson, readSql, transaction } from './database';
import { claimCommand, commandKey, digest } from './commands';
import { text } from './catalog';
import {
  AlbumService,
  AlbumAccess,
  albumAccess,
  albumDto,
  albumEvent,
  ensureAlbum,
  isAdmin,
  publishedVersions,
  resolveRevision,
} from './albumStore';
import {
  deliveryFile,
  listDriveFolders,
  readDriveImage,
  sendDeliveryPhoto,
  DriveImage,
  driveMetadata,
} from './albumTransport';
import { preflightDeliveryPhotos, publishLocalDelivery } from './deliveries';
import { createPaymentRequest } from './payments';
import { enqueueServiceEmail } from './email';
import { createRateLimit } from '../middleware/authRateLimit';

const hash = (s: string) => createHash('sha256').update(s).digest('hex');
type Source = Awaited<ReturnType<typeof listDriveFolders>>;
const staffOperations = [
  'configure',
  'sync',
  'delivery-sync',
  'cover',
  'publish',
  'close',
  'reopen',
  'start',
  'deliver',
  'resolve',
  'quote',
  'share',
  'revoke',
  'download-policy',
];
const conceptOperations = [
  ...staffOperations.filter((op) => !['configure', 'close'].includes(op)),
  'photo',
  'finalize',
  'feedback',
  'request-extra',
  'accept-quote',
  'decline-quote',
  'accept',
];
async function sharedAccess(
  unit: SqlUnit,
  service: AlbumService,
  publicId: string,
  token: string,
  user: SqlActor,
  write = false,
) {
  if (!/^[\w-]{24,64}$/.test(publicId) || !/^[\w-]{43}$/.test(token))
    throw new SqlProblem(404, 'Link album không còn khả dụng.');
  const a = await unit.one(
    `SELECT * FROM albums WHERE public_id=? AND token_hash=? AND shared=1 AND service_type=? AND status<>'draft'${write ? ' FOR UPDATE' : ''}`,
    [publicId, hash(token), service],
  );
  if (!a || (a.share_expires_at && +new Date(a.share_expires_at) <= Date.now()))
    throw new SqlProblem(404, 'Link album không còn khả dụng.');
  // Shared viewers need an active account, but need not own the order.
  const order = await unit.one(
    `SELECT o.*,s.* FROM orders o JOIN ${service === 'yearbook' ? 'yearbook_orders' : 'concept_orders'} s ON s.order_id=o.id WHERE o.id=?`,
    [a.order_id],
  );
  const paid = !!(await unit.one(
    "SELECT id FROM payment_requests WHERE order_id=? AND kind='balance' AND status='paid'",
    [a.order_id],
  ));
  const open =
    order &&
    (service === 'yearbook'
      ? order.intake_status === 'approved' && order.lifecycle !== 'cancelled'
      : ['shot', 'completed'].includes(order.status) && paid);
  if (!open) throw new SqlProblem(404, 'Link album không còn khả dụng.');
  return {
    a,
    access: {
      orderId: String(a.order_id),
      order: order!,
      staff: false,
      owner: false,
      open: true,
      paid,
    } as AlbumAccess,
  };
}
async function syncPhotos(
  unit: SqlUnit,
  a: Record<string, any>,
  source: Source,
  version: number,
  service: AlbumService,
) {
  if (
    version === 0 &&
    ((service === 'yearbook' && a.status === 'closed') ||
      (service === 'concept' && !['draft', 'selecting'].includes(a.status)))
  )
    throw new SqlProblem(409, 'Mở lại lựa chọn trước khi cập nhật ảnh.');
  await unit.execute(
    'UPDATE album_photos SET available=0,updated_at=UTC_TIMESTAMP(3) WHERE album_id=? AND version=?',
    [a.id, version],
  );
  for (const [position, image] of source.images.entries()) {
    const p = await unit.one(
      'SELECT * FROM album_photos WHERE album_id=? AND version=? AND drive_id=?',
      [a.id, version, image.id],
    );
    const old = p && readJson<Record<string, any>>(p.drive_metadata, {});
    if (
      service === 'concept' &&
      version === 0 &&
      p?.selected &&
      (old!.checksum || old!.version) !== (image.checksum || image.version)
    )
      throw new SqlProblem(
        409,
        'Ảnh đang chọn đã đổi nội dung; giữ nguyên nguồn hoặc mở album mới.',
      );
    if (p)
      await unit.update('album_photos', 'id', p.id, {
        drive_metadata: json(image),
        available: true,
        position,
        updated_at: new Date(),
      });
    else
      await unit.insert('album_photos', {
        album_id: a.id,
        version,
        drive_id: image.id,
        drive_metadata: json(image),
        position,
        available: true,
        selected: false,
        note: '',
        created_at: new Date(),
        updated_at: new Date(),
      });
  }
  if (version === 0) {
    await unit.execute('DELETE FROM album_folders WHERE album_id=?', [a.id]);
    for (const [position, f] of source.folders.entries())
      await unit.insert('album_folders', {
        album_id: a.id,
        drive_folder_id: f.id,
        resource_key: f.resourceKey || null,
        name: f.name || null,
        position,
      });
    if (!source.images.some((p) => p.id === a.cover_drive_id))
      a.cover_drive_id = source.images[0]?.id || null;
  }
  a.skipped = json(source.skipped);
}
async function finalize(
  unit: SqlUnit,
  a: Record<string, any>,
  access: AlbumAccess,
  service: AlbumService,
  b: any,
) {
  if (
    a.status !== (service === 'yearbook' ? 'open' : 'selecting') ||
    (service === 'yearbook' && access.order.lifecycle !== 'editing')
  )
    throw new SqlProblem(409, 'Lựa chọn đã khóa.');
  if (service === 'concept' && b.accepted !== true)
    throw new SqlProblem(409, 'Đồng ý phí phát sinh trước khi chốt.');
  const photos = await unit.rows(
    'SELECT * FROM album_photos WHERE album_id=? AND version=0 AND selected=1 ORDER BY position',
    [a.id],
  );
  if (!photos.length || photos.some((p) => !p.available))
    throw new SqlProblem(409, 'Chọn ít nhất một ảnh còn khả dụng trước khi chốt.');
  if (service === 'yearbook' && a.selection_limit && photos.length > a.selection_limit)
    throw new SqlProblem(409, 'Danh sách vượt giới hạn chọn ảnh.');
  const snapshot = readJson<Record<string, any>>(access.order.snapshot, {});
  const extra =
    service === 'concept'
      ? Math.max(0, photos.length - Number(snapshot.retouchQuota || 0)) *
        Number(snapshot.extraPhotoPrice || 0)
      : 0;
  if (!Number.isSafeInteger(extra) || extra < 0)
    throw new SqlProblem(409, 'Thông tin phí trong hợp đồng không hợp lệ.');
  const round = Number(
    (await unit.one(
      'SELECT COALESCE(MAX(round_no),0)+1 AS n FROM album_selection_rounds WHERE album_id=?',
      [a.id],
    ))!.n,
  );
  const now = new Date();
  const roundId = await unit.insert('album_selection_rounds', {
    album_id: a.id,
    round_no: round,
    extra_amount: extra,
    finalized_at: now,
    snapshot: json({ count: photos.length }),
  });
  for (const [position, p] of photos.entries()) {
    const drive = readJson<Record<string, any>>(p.drive_metadata, {});
    await unit.insert('album_selections', {
      round_id: roundId,
      photo_id: p.id,
      drive_id_snapshot: p.drive_id,
      name_snapshot: drive.name,
      note: p.note,
      checksum_snapshot: drive.checksum || drive.version,
      position,
    });
  }
  a.selection_round = round;
  a.extra_amount = extra;
  a.finalized_at = now;
  const history = readJson<any[]>(a.selection_history, []);
  history.push({ at: now, round, count: photos.length });
  a.selection_history = json(history);
  if (service === 'yearbook') {
    a.status = 'closed';
    return;
  }
  await unit.execute(
    "UPDATE payment_requests SET status='void' WHERE order_id=? AND kind='extra' AND status='pending'",
    [access.orderId],
  );
  const amounts = await unit.one(
    "SELECT COALESCE(SUM(CASE WHEN kind='extra' THEN amount WHEN kind='refund' THEN -amount ELSE 0 END),0) AS paid FROM payments WHERE order_id=?",
    [access.orderId],
  );
  const paid = Number(amounts!.paid);
  if (extra > paid) {
    await createPaymentRequest(unit, {
      orderId: access.orderId,
      kind: 'extra',
      amount: extra - paid,
      expiresAt: new Date(Date.now() + 7 * 86400000),
    });
    a.status = 'awaiting_extra';
  } else {
    a.status = 'queued';
    await unit.update('concept_orders', 'order_id', access.orderId, {
      refund_due: Math.max(0, paid - extra),
    });
  }
}
export async function publishDriveDelivery(
  unit: SqlUnit,
  orderId: string,
  albumVersion: unknown,
  version: number,
  userId: string,
  requireNames = false,
  source?: Source,
) {
  const a = await unit.one('SELECT * FROM albums WHERE order_id=?', [orderId]);
  if (
    !a ||
    (a.service_type === 'yearbook' && a.status === 'draft') ||
    (albumVersion !== undefined && a.version !== albumVersion)
  )
    throw new SqlProblem(409, 'Album thay đổi hoặc chưa xuất bản. Tải lại trước khi giao ảnh.');
  const staged = source
    ? source.images.map((p, position) => ({ drive_id: p.id, drive_metadata: p, position }))
    : await unit.rows(
        'SELECT * FROM album_photos WHERE album_id=? AND version=-1 AND available=1 ORDER BY position',
        [a.id],
      );
  if (!staged.length || staged.length > 500)
    throw new SqlProblem(400, 'Bản bàn giao cần từ 1 đến 500 ảnh.');
  if (requireNames) {
    const round = await unit.one(
      'SELECT id FROM album_selection_rounds WHERE album_id=? ORDER BY round_no DESC LIMIT 1',
      [a.id],
    );
    const chosen = round
      ? await unit.rows(
          'SELECT name_snapshot FROM album_selections WHERE round_id=? ORDER BY position',
          [round.id],
        )
      : [];
    const stem = (v: string) => v.replace(/\.[^.]+$/, '').toLowerCase();
    const names = staged.map((p) => stem(readJson<Record<string, any>>(p.drive_metadata, {}).name));
    if (
      (source && !chosen.length) ||
      (chosen.length &&
        (names.length !== chosen.length ||
          new Set(names).size !== names.length ||
          chosen.some((p) => !names.includes(stem(p.name_snapshot)))))
    )
      throw new SqlProblem(
        409,
        'Ảnh retouch cần đủ danh sách đã chốt và giữ tên file gốc (có thể đổi đuôi).',
      );
  }
  const deliveryId = await unit.insert('deliveries', {
    order_id: orderId,
    version,
    source: 'drive',
    delivered_by: userId,
    delivered_at: new Date(),
  });
  const ids = [];
  for (const [position, p] of staged.entries()) {
    const id = await unit.insert('album_photos', {
      album_id: a.id,
      version,
      drive_id: p.drive_id,
      drive_metadata: json(readJson(p.drive_metadata, {})),
      position,
      available: true,
      selected: false,
      note: '',
      created_at: new Date(),
      updated_at: new Date(),
    });
    await unit.insert('delivery_items', {
      delivery_id: deliveryId,
      album_photo_id: id,
      uploaded_file_id: null,
      position,
    });
    ids.push(id);
  }
  if (a.service_type === 'yearbook')
    await unit.update('albums', 'id', a.id, { version: a.version + 1, updated_at: new Date() });
  return ids;
}
export async function preflightDriveDelivery(orderId: string, expectedVersion: unknown) {
  const photos = await readSql(async (unit) => {
    const a = await unit.one('SELECT * FROM albums WHERE order_id=?', [orderId]);
    if (!a || a.version !== expectedVersion)
      throw new SqlProblem(409, 'Album đã thay đổi. Tải lại trước khi giao ảnh.');
    return unit.rows('SELECT * FROM album_photos WHERE album_id=? AND version=-1 AND available=1', [
      a.id,
    ]);
  });
  if (!photos.length || photos.length > 500)
    throw new SqlProblem(400, 'Bản bàn giao cần từ 1 đến 500 ảnh.');
  for (const p of photos) {
    const image = readJson<DriveImage>(p.drive_metadata, {} as DriveImage);
    const meta = await driveMetadata(image.id, image.resourceKey);
    if (
      meta.trashed ||
      meta.capabilities?.canDownload === false ||
      meta.mimeType !== image.mimeType ||
      (image.checksum ? meta.md5Checksum !== image.checksum : meta.version !== image.version)
    )
      throw new SqlProblem(
        409,
        'Ảnh nguồn đã thay đổi hoặc không tải được. Lấy lại ảnh đã chỉnh trước khi giao.',
      );
  }
}
async function conceptRevision(
  unit: SqlUnit,
  a: Record<string, any>,
  access: AlbumAccess,
  user: SqlActor,
  op: string,
  b: any,
) {
  if (op === 'feedback' || op === 'request-extra') {
    if (!['delivered', 'completed'].includes(a.status) || b.deliveryVersion !== a.delivery_version)
      throw new SqlProblem(409, 'Chỉ phản hồi bản bàn giao mới nhất.');
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 500)
      throw new SqlProblem(400, 'Cần ít nhất một góp ý.');
    const existing = await unit.rows('SELECT * FROM revision_requests WHERE order_id=?', [
      access.orderId,
    ]);
    const free = existing.filter((r) => r.kind === 'free');
    if (op === 'feedback' && (a.status !== 'delivered' || free.length >= 2))
      throw new SqlProblem(409, 'Đã hết vòng miễn phí; gửi yêu cầu có phí.');
    if (op === 'request-extra' && free.length < 2 && a.status !== 'completed')
      throw new SqlProblem(409, 'Bạn vẫn còn vòng feedback miễn phí.');
    if (
      op === 'request-extra' &&
      existing.some((r) => r.kind === 'paid' && !['resolved', 'declined'].includes(r.status))
    )
      throw new SqlProblem(409, 'Đang có yêu cầu phát sinh chưa xong.');
    const revision = await unit.insert('revision_requests', {
      order_id: access.orderId,
      delivery_version: a.delivery_version,
      kind: op === 'feedback' ? 'free' : 'paid',
      round_no: op === 'feedback' ? free.length + 1 : null,
      status: 'requested',
      requested_by: user.sqlId,
      requested_at: new Date(),
    });
    await unit.remember('albums', randomUUID(), 'revision_requests', revision);
    const seen = new Set<string>();
    for (const [position, item] of b.items.entries()) {
      let photo: string | null = null,
        upload: string | null = null;
      const general = !item.photoId || item.photoId === 'general';
      if (!general) {
        try {
          const id = await unit.resolve('album_photos', item.photoId);
          if (
            await unit.one(
              'SELECT p.id FROM album_photos p JOIN delivery_items i ON i.album_photo_id=p.id JOIN deliveries d ON d.id=i.delivery_id WHERE p.id=? AND p.album_id=? AND d.order_id=? AND d.version=?',
              [id, a.id, access.orderId, a.delivery_version],
            )
          )
            photo = id;
        } catch (e) {
          if (!(e instanceof SqlProblem) || e.status !== 404) throw e;
        }
        if (!photo) {
          const id = await unit.resolve('uploaded_delivery_files', item.photoId);
          if (
            await unit.one(
              'SELECT p.id FROM uploaded_delivery_files p JOIN delivery_items i ON i.uploaded_file_id=p.id JOIN deliveries d ON d.id=i.delivery_id WHERE p.id=? AND p.order_id=? AND p.deleted_at IS NULL AND d.version=?',
              [id, access.orderId, a.delivery_version],
            )
          )
            upload = id;
        }
        if (!photo && !upload) throw new SqlProblem(400, 'Ảnh góp ý không đúng phiên bản.');
      }
      const key = general ? 'general' : `${photo ? 'drive' : 'local'}:${photo || upload}`;
      if (seen.has(key)) throw new SqlProblem(400, 'Ảnh góp ý bị trùng.');
      seen.add(key);
      await unit.insert('revision_items', {
        revision_id: revision,
        album_photo_id: photo,
        uploaded_file_id: upload,
        is_general: general,
        note: text(item.note, 2000),
        resolved: false,
        position,
      });
    }
    if (op === 'feedback') a.status = 'revising';
    return;
  }
  const requestId = await resolveRevision(unit, b.requestId || b.roundId, access.orderId);
  const request = await unit.one('SELECT * FROM revision_requests WHERE id=? AND order_id=?', [
    requestId,
    access.orderId,
  ]);
  if (!request) throw new SqlProblem(409, 'Không tìm thấy yêu cầu chỉnh sửa.');
  if (op === 'resolve') {
    if (
      request.delivery_version !== a.delivery_version ||
      !['revising', 'retouching'].includes(a.status)
    )
      throw new SqlProblem(409, 'Góp ý không còn được xử lý.');
    const items = await unit.rows('SELECT * FROM revision_items WHERE revision_id=?', [requestId]);
    let selected;
    for (const item of items) {
      const id = item.is_general
        ? 'general'
        : await unit.external(
            item.album_photo_id ? 'album_photos' : 'uploaded_delivery_files',
            item.album_photo_id || item.uploaded_file_id,
          );
      if (id === b.photoId) selected = item;
    }
    if (!selected) throw new SqlProblem(409, 'Không tìm thấy góp ý.');
    await unit.update('revision_items', 'id', selected.id, { resolved: b.resolved === true });
    return;
  }
  if (request.kind !== 'paid') throw new SqlProblem(409, 'Yêu cầu không phải chỉnh sửa có phí.');
  if (op === 'quote') {
    if (!isAdmin(user)) throw new SqlProblem(403, 'Chỉ admin được báo phí.');
    if (!['requested', 'quoted'].includes(request.status))
      throw new SqlProblem(409, 'Không thể báo giá yêu cầu này.');
    await unit.update('revision_requests', 'id', requestId, {
      status: 'quoted',
      amount: integer(b.amount, 'Giá chỉnh sửa', 1, 100000000),
      terms: text(b.terms, 2000),
    });
  } else if (op === 'accept-quote') {
    if (request.status !== 'quoted' || b.accepted !== true || b.amount !== Number(request.amount))
      throw new SqlProblem(409, 'Đồng ý báo giá hiện tại.');
    const payment = await createPaymentRequest(unit, {
      orderId: access.orderId,
      kind: 'revision',
      amount: Number(request.amount),
      expiresAt: new Date(Date.now() + 7 * 86400000),
    });
    await unit.update('revision_requests', 'id', requestId, {
      payment_request_id: payment.id,
      status: 'awaiting_payment',
      accepted_at: new Date(),
    });
    if (access.order.status === 'completed')
      await unit.update('concept_orders', 'order_id', access.orderId, { status: 'shot' });
  } else if (op === 'decline-quote') {
    if (!['requested', 'quoted'].includes(request.status))
      throw new SqlProblem(409, 'Không thể hủy yêu cầu này.');
    await unit.update('revision_requests', 'id', requestId, { status: 'declined' });
  }
}
export async function executeAlbumCommand(
  service: AlbumService,
  id: string,
  user: SqlActor,
  operation: string,
  b: any,
  key: string,
  suppliedSource?: Source,
  beforeCommit?: (unit: SqlUnit) => Promise<void>,
  shared?: { publicId: string; token: string },
) {
  commandKey(key);
  if (
    !(
      service === 'concept'
        ? conceptOperations
        : [
            'configure',
            'sync',
            'delivery-sync',
            'publish',
            'close',
            'reopen',
            'share',
            'revoke',
            'cover',
            'photo',
            'finalize',
          ]
    ).includes(operation)
  )
    throw new SqlProblem(404, 'Không tìm thấy thao tác album.');
  const initial = await readSql((unit) =>
    shared
      ? sharedAccess(unit, service, shared.publicId, shared.token, user).then((v) => v.access)
      : albumAccess(unit, service, id, user),
  );
  const externalOrder = await readSql((unit) => unit.external('orders', initial.orderId));
  const dedupeKey =
    service === 'yearbook'
      ? `${externalOrder}:${shared ? hash(shared.token) : user._id}:${key}`
      : `${externalOrder}:${key}`;
  const fingerprint =
    service === 'yearbook'
      ? hash(JSON.stringify([operation, b]))
      : digest({ actor: String(user._id), operation, ...b });
  const previous = await readSql((unit) =>
    unit.one('SELECT fingerprint FROM command_receipts WHERE scope=? AND dedupe_key=?', [
      service + '_album',
      dedupeKey,
    ]),
  );
  let source = suppliedSource;
  const needsSource =
    ['configure', 'sync', 'delivery-sync'].includes(operation) ||
    (service === 'concept' &&
      operation === 'deliver' &&
      !Array.isArray(b.deliveryPhotoIds) &&
      !b.driveAlbum);
  if (!previous && needsSource) {
    if (!initial.staff) throw new SqlProblem(403, 'Chỉ ekip phụ trách được thao tác.');
    if (!source) {
      let folders = b.folders;
      if (operation === 'sync' && !folders)
        folders = await readSql(async (unit) =>
          (
            await unit.rows(
              'SELECT f.* FROM album_folders f JOIN albums a ON a.id=f.album_id WHERE a.order_id=? ORDER BY f.position',
              [initial.orderId],
            )
          ).map(
            (f) =>
              `https://drive.google.com/drive/folders/${f.drive_folder_id}${f.resource_key ? '?resourcekey=' + f.resource_key : ''}`,
          ),
        );
      source = await listDriveFolders(folders);
    }
    if (service === 'concept' && (!source.images.length || source.images.length > 500))
      throw new SqlProblem(400, 'Mỗi bộ ảnh cần từ 1 đến 500 ảnh.');
  }
  if (!previous && operation === 'deliver' && Array.isArray(b.deliveryPhotoIds))
    await preflightDeliveryPhotos(initial.orderId, b.deliveryPhotoIds);
  if (!previous && operation === 'deliver' && b.driveAlbum === true)
    await preflightDriveDelivery(initial.orderId, b.expectedVersion);
  let token: string | undefined;
  if (operation === 'share') {
    if (!process.env.JWT_SECRET || process.env.JWT_SECRET.length < 16)
      throw new SqlProblem(503, 'Chưa cấu hình bí mật server.');
    token = createHmac('sha256', process.env.JWT_SECRET)
      .update(
        service === 'yearbook'
          ? JSON.stringify(['album-share', id, String(user._id), key])
          : `concept-share:${id}:${user._id}:${key}`,
      )
      .digest('base64url');
  }
  return transaction(async (unit) => {
    const fresh = await lockActor(unit, user);
    const found = shared
      ? await sharedAccess(unit, service, shared.publicId, shared.token, fresh, true)
      : null;
    const access = found?.access || (await albumAccess(unit, service, id, fresh, true));
    let a: Record<string, any> | null =
      found?.a ||
      (await unit.one<Record<string, any>>('SELECT * FROM albums WHERE order_id=? FOR UPDATE', [
        access.orderId,
      ]));
    if (!a) {
      if (
        !access.staff ||
        (service === 'yearbook'
          ? operation !== 'configure'
          : !(
              (operation === 'sync' ||
                (operation === 'deliver' && Array.isArray(b.deliveryPhotoIds))) &&
              b.expectedVersion === 0
            ))
      )
        throw new SqlProblem(404, 'Đồng bộ ảnh để tạo album.');
      a = await ensureAlbum(
        unit,
        service,
        access.orderId,
        readJson<Record<string, any>>(access.order.snapshot, {}).name || 'Album',
      );
    }
    await beforeCommit?.(unit);
    if (
      !(await claimCommand(unit, {
        scope: service + '_album',
        dedupeKey,
        fingerprint,
        actorId: user.sqlId,
        orderId: access.orderId,
        action: operation,
      }))
    )
      return {
        ...(await albumDto(unit, a, access, !!shared)),
        ...(token && a.token_hash === hash(token) ? { token } : {}),
      };
    if (b.expectedVersion !== a.version)
      throw new SqlProblem(
        409,
        'Album đã thay đổi. Tải lại trước khi lưu; nội dung đang viết được giữ nguyên.',
      );
    if (shared && (service !== 'yearbook' || !['photo', 'finalize'].includes(operation)))
      throw new SqlProblem(403, 'Link album chỉ cho phép thao tác được chia sẻ.');
    if (staffOperations.includes(operation)) {
      if (!access.staff) throw new SqlProblem(403, 'Chỉ ekip phụ trách được thao tác.');
    } else if (!shared && (!access.owner || !access.open))
      throw new SqlProblem(403, 'Chỉ chủ đơn đã đủ điều kiện được thao tác.');
    if (service === 'concept' && !['shot', 'completed'].includes(access.order.status))
      throw new SqlProblem(409, 'Buổi chụp chưa hoàn tất.');
    if (service === 'yearbook' && staffOperations.includes(operation) && !access.open)
      throw new SqlProblem(409, 'Đơn hiện không cho phép quản lý album.');
    if (
      service === 'yearbook' &&
      ['configure', 'sync', 'publish', 'reopen'].includes(operation) &&
      access.order.lifecycle !== 'editing'
    )
      throw new SqlProblem(409, 'Chỉ mở/cập nhật lựa chọn khi đơn đang hậu kỳ.');
    if (operation === 'configure') {
      a.title = text(b.title, 160);
      a.selection_limit = integer(b.limit, 'Giới hạn chọn', 0, 10000);
      if (a.status === 'closed') throw new SqlProblem(409, 'Mở lại lựa chọn trước khi sửa album.');
    }
    if (['configure', 'sync', 'delivery-sync'].includes(operation)) {
      if (
        service === 'yearbook' &&
        operation === 'delivery-sync' &&
        !['editing', 'revision_requested'].includes(access.order.lifecycle)
      )
        throw new SqlProblem(409, 'Chỉ chuẩn bị ảnh bàn giao khi đang hậu kỳ/cần chỉnh sửa.');
      if (service === 'concept' && operation === 'sync') {
        a.title = text(b.title || a.title, 160);
        if (b.limit !== undefined) a.selection_limit = integer(b.limit, 'Giới hạn chọn', 0, 10000);
      }
      await syncPhotos(unit, a, source!, operation === 'delivery-sync' ? -1 : 0, service);
      const count = Number(
        (await unit.one(
          'SELECT COUNT(*) AS n FROM album_photos WHERE album_id=? AND version=0 AND available=1 AND selected=1',
          [a.id],
        ))!.n,
      );
      if (service === 'yearbook' && a.selection_limit && count > a.selection_limit)
        throw new SqlProblem(409, 'Số ảnh đã chọn vượt giới hạn album.');
    } else if (operation === 'publish' || operation === 'close' || operation === 'reopen') {
      if (operation === 'close') {
        if (a.status !== 'open') throw new SqlProblem(409, 'Album chưa mở chọn.');
        a.status = 'closed';
      } else {
        if (
          service === 'concept' &&
          (operation === 'publish'
            ? !access.open || a.status !== 'draft'
            : !isAdmin(fresh) ||
              !['queued', 'awaiting_extra'].includes(a.status) ||
              a.delivery_version > 0)
        )
          throw new SqlProblem(409, 'Chưa đủ điều kiện mở lựa chọn.');
        if (
          !(await unit.one(
            'SELECT id FROM album_photos WHERE album_id=? AND version=0 AND available=1 LIMIT 1',
            [a.id],
          ))
        )
          throw new SqlProblem(400, 'Album cần có ảnh trước khi mở chọn.');
        a.status = service === 'yearbook' ? 'open' : 'selecting';
        a.finalized_at = null;
        if (service === 'concept' && operation === 'reopen')
          await unit.execute(
            "UPDATE payment_requests SET status='void' WHERE order_id=? AND kind='extra' AND status='pending'",
            [access.orderId],
          );
      }
    } else if (operation === 'cover') {
      const cover = text(b.coverId, 200);
      if (
        !(await unit.one(
          'SELECT id FROM album_photos WHERE album_id=? AND drive_id=? AND version=0 AND available=1',
          [a.id, cover],
        ))
      )
        throw new SqlProblem(400, 'Chọn ảnh bìa thuộc album.');
      a.cover_drive_id = cover;
    } else if (operation === 'photo') {
      const id = await unit.resolve('album_photos', b.photoId);
      const p = await unit.one('SELECT * FROM album_photos WHERE id=? AND album_id=?', [id, a.id]);
      if (!p || p.version < 0) throw new SqlProblem(404, 'Không tìm thấy ảnh.');
      if (p.version === 0) {
        if (
          a.status !== (service === 'yearbook' ? 'open' : 'selecting') ||
          (service === 'yearbook' && access.order.lifecycle !== 'editing')
        )
          throw new SqlProblem(409, 'Lựa chọn đã khóa.');
        if (!p.available && b.selected !== false)
          throw new SqlProblem(409, 'Ảnh nguồn không còn khả dụng.');
        if (b.selected !== undefined) {
          if (typeof b.selected !== 'boolean') throw new SqlProblem(400, 'Lựa chọn không hợp lệ.');
          if (service === 'yearbook' && b.selected && !p.selected && a.selection_limit) {
            const count = await unit.one(
              'SELECT COUNT(*) AS n FROM album_photos WHERE album_id=? AND version=0 AND selected=1 AND available=1',
              [a.id],
            );
            if (Number(count!.n) >= a.selection_limit)
              throw new SqlProblem(409, 'Đã chọn đủ số ảnh của album.');
          }
          p.selected = b.selected;
        }
      } else
        throw new SqlProblem(
          409,
          service === 'yearbook'
            ? 'Hãy gửi phản hồi chung cho toàn album tại trang bàn giao ảnh.'
            : 'Chỉ góp ý bản bàn giao mới nhất đang chờ nghiệm thu.',
        );
      await unit.update('album_photos', 'id', id, {
        selected: p.selected,
        note: b.note === undefined ? p.note : text(b.note, 2000, false),
        updated_at: new Date(),
      });
    } else if (operation === 'finalize') await finalize(unit, a, access, service, b);
    else if (operation === 'share') {
      if (service === 'concept' && (!isAdmin(fresh) || !access.open || a.status === 'draft'))
        throw new SqlProblem(403, 'Chưa thể chia sẻ.');
      a.token_hash = hash(token!);
      a.shared = true;
      if (service === 'concept') {
        a.public_id = randomBytes(16).toString('hex');
        a.share_expires_at = new Date(Date.now() + 7 * 86400000);
      }
    } else if (operation === 'revoke') {
      if (service === 'concept' && !isAdmin(fresh))
        throw new SqlProblem(403, 'Chỉ admin thu hồi link.');
      a.shared = false;
      a.token_hash = null;
      a.share_expires_at = null;
    } else if (operation === 'download-policy') {
      if (!isAdmin(fresh) || typeof b.allowed !== 'boolean')
        throw new SqlProblem(403, 'Chỉ admin cấu hình tải ảnh.');
      a.allow_download = b.allowed;
    } else if (operation === 'start') {
      let revision = null;
      if (b.requestId) {
        const id = await resolveRevision(unit, b.requestId, access.orderId);
        revision = await unit.one(
          "SELECT * FROM revision_requests WHERE id=? AND order_id=? AND kind='paid' AND status='paid'",
          [id, access.orderId],
        );
      }
      if (revision) {
        await unit.update('revision_requests', 'id', revision.id, { status: 'processing' });
        a.status = 'revising';
        await unit.update('concept_orders', 'order_id', access.orderId, { status: 'shot' });
      } else if (b.revision === true && a.status === 'delivered') a.status = 'revising';
      else if (a.status === 'queued') a.status = 'retouching';
      else if (a.status !== 'revising')
        throw new SqlProblem(409, 'Chưa đủ điều kiện bắt đầu retouch.');
    } else if (operation === 'deliver') {
      if (Number(access.order.refund_due) > 0 || a.status === 'awaiting_extra')
        throw new SqlProblem(
          409,
          'Hoàn tất thanh toán và đối soát khoản cần hoàn trước khi bàn giao.',
        );
      if (
        await unit.one(
          "SELECT i.id FROM revision_items i JOIN revision_requests r ON r.id=i.revision_id WHERE r.order_id=? AND i.resolved=0 AND ((r.kind='free' AND r.delivery_version=?) OR (r.kind='paid' AND r.status='processing')) LIMIT 1",
          [access.orderId, a.delivery_version],
        )
      )
        throw new SqlProblem(409, 'Đánh dấu xử lý tất cả góp ý trước khi giao.');
      if (
        !Array.isArray(b.deliveryPhotoIds) &&
        !b.driveAlbum &&
        !['retouching', 'revising'].includes(a.status)
      )
        throw new SqlProblem(409, 'Chỉ giao khi đang retouch.');
      const version = Number(a.delivery_version || 0) + 1;
      if (Array.isArray(b.deliveryPhotoIds))
        await publishLocalDelivery(unit, access.orderId, version, b.deliveryPhotoIds, user.sqlId);
      else
        await publishDriveDelivery(
          unit,
          access.orderId,
          undefined,
          version,
          user.sqlId,
          true,
          b.driveAlbum ? undefined : source,
        );
      a.delivery_version = version;
      a.status = 'delivered';
      await enqueueServiceEmail(unit, access.orderId, 'photos_delivered', version);
      await unit.execute(
        "UPDATE revision_requests SET status='resolved',resolved_at=UTC_TIMESTAMP(3) WHERE order_id=? AND kind='paid' AND status='processing'",
        [access.orderId],
      );
    } else if (operation === 'accept') {
      if (
        a.status !== 'delivered' ||
        b.deliveryVersion !== a.delivery_version ||
        (await unit.one(
          "SELECT id FROM revision_requests WHERE order_id=? AND kind='paid' AND status NOT IN ('resolved','declined') LIMIT 1",
          [access.orderId],
        ))
      )
        throw new SqlProblem(409, 'Bản giao/yêu cầu phát sinh chưa hoàn tất.');
      a.status = 'completed';
      await unit.update('concept_orders', 'order_id', access.orderId, { status: 'completed' });
      await unit.execute(
        'UPDATE deliveries SET accepted_at=UTC_TIMESTAMP(3) WHERE order_id=? AND version=?',
        [access.orderId, a.delivery_version],
      );
    } else await conceptRevision(unit, a, access, fresh, operation, b);
    a.version++;
    a.updated_at = new Date();
    const { id: albumId, order_id, service_type, created_at, ...changes } = a;
    for (const field of ['skipped', 'selection_history'])
      if (changes[field] !== null && typeof changes[field] !== 'string')
        changes[field] = json(changes[field]);
    await unit.update('albums', 'id', albumId, changes);
    await albumEvent(unit, access, service, operation, fresh, 'Album đã được cập nhật.');
    access.order.version++;
    return { ...(await albumDto(unit, a, access, !!shared)), ...(token ? { token } : {}) };
  }, true);
}
async function photoFor(
  unit: SqlUnit,
  a: Record<string, any>,
  access: AlbumAccess,
  input: string,
  download = false,
  guest = false,
) {
  if (download && (guest || !a.allow_download))
    throw new SqlProblem(403, 'Studio chưa cho tải ảnh.');
  const local = input.startsWith('local-');
  const raw = local ? input.slice(6) : input;
  if (!local) {
    try {
      const id = await unit.resolve('album_photos', raw);
      const p = await unit.one('SELECT * FROM album_photos WHERE id=? AND album_id=?', [id, a.id]);
      if (p) {
        if (!p.available || (!access.staff && p.version < 0) || (download && p.version === 0))
          throw new SqlProblem(404, 'Không tìm thấy ảnh bàn giao.');
        if (
          p.version > 0 &&
          !(await unit.one('SELECT id FROM delivery_items WHERE album_photo_id=?', [id]))
        )
          throw new SqlProblem(404, 'Không tìm thấy ảnh bàn giao.');
        return {
          drive: readJson<DriveImage>(p.drive_metadata, {} as DriveImage),
          name: readJson<Record<string, any>>(p.drive_metadata, {}).name,
        };
      }
    } catch (e) {
      if (!(e instanceof SqlProblem) || e.status !== 404) throw e;
    }
  }
  const id = await unit.resolve('uploaded_delivery_files', raw);
  const p = await unit.one(
    'SELECT * FROM uploaded_delivery_files WHERE id=? AND order_id=? AND deleted_at IS NULL',
    [id, access.orderId],
  );
  if (
    !p ||
    ((!access.staff || guest) && !(await publishedVersions(unit, id)).length) ||
    (a.service_type === 'yearbook' && (!local || !p.original_photo_id))
  )
    throw new SqlProblem(404, 'Không tìm thấy ảnh.');
  return { file: await unit.external('uploaded_delivery_files', id), name: p.name };
}
async function sendPhoto(
  res: any,
  found: Awaited<ReturnType<typeof photoFor>>,
  thumb: boolean,
  download = false,
) {
  res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' });
  if (download) res.attachment(found.name.replace(/[\r\n/\\]/g, '_'));
  if (found.drive) {
    const image = await readDriveImage(found.drive, thumb);
    res.type(image.type).send(image.bytes);
  } else await sendDeliveryPhoto(res, found.file!, thumb);
}
export function albumRoutes(service: AlbumService) {
  const router = Router({ mergeParams: true });
  router.use(sqlProtect);
  router.get(
    '/',
    handle(async (req, res) => {
      const data = await readSql(async (unit) => {
        const access = await albumAccess(unit, service, req.params.id, actor(req));
        const a = await unit.one('SELECT * FROM albums WHERE order_id=?', [access.orderId]);
        if (!a || (!access.staff && (a.status === 'draft' || !access.open))) {
          if (service === 'concept') throw new SqlProblem(404, 'Album chưa được xuất bản.');
          return null;
        }
        return albumDto(unit, a, access);
      });
      res.json({ success: true, message: 'OK', data });
    }),
  );
  router.post(
    '/:operation',
    handle(async (req, res) => {
      const data = await executeAlbumCommand(
        service,
        req.params.id,
        actor(req),
        req.params.operation,
        req.body,
        req.get('Idempotency-Key') || '',
      );
      res.json({ success: true, message: 'Đã lưu album.', data });
    }),
  );
  router.get(
    '/photos/:photoId',
    handle(async (req, res) => {
      const found = await readSql(async (unit) => {
        const access = await albumAccess(unit, service, req.params.id, actor(req));
        const a = await unit.one('SELECT * FROM albums WHERE order_id=?', [access.orderId]);
        if (!a || (!access.staff && (a.status === 'draft' || !access.open)))
          throw new SqlProblem(404, 'Album chưa mở.');
        return photoFor(unit, a, access, req.params.photoId, req.query.download === 'true');
      });
      await sendPhoto(res, found, req.query.size === 'thumb', req.query.download === 'true');
    }),
  );
  router.get(
    '/export/names',
    handle(async (req, res) => {
      const names = await readSql(async (unit) => {
        const access = await albumAccess(unit, service, req.params.id, actor(req));
        if (!access.staff) throw new SqlProblem(403, 'Chỉ ekip xuất danh sách.');
        const a = await unit.one('SELECT * FROM albums WHERE order_id=?', [access.orderId]);
        if (!a) throw new SqlProblem(404, 'Chưa tạo album.');
        const round = integer(req.query.round || 0, 'Lần chốt', 0);
        let rows;
        if (round) {
          const r = await unit.one(
            'SELECT id FROM album_selection_rounds WHERE album_id=? AND round_no=?',
            [a.id, round],
          );
          if (!r) throw new SqlProblem(400, 'Lần chốt không hợp lệ.');
          rows = await unit.rows(
            'SELECT name_snapshot AS name FROM album_selections WHERE round_id=? ORDER BY position',
            [r.id],
          );
        } else
          rows = (
            await unit.rows(
              'SELECT drive_metadata FROM album_photos WHERE album_id=? AND version=0 AND available=1 AND selected=1 ORDER BY position',
              [a.id],
            )
          ).map((p) => ({ name: readJson<Record<string, any>>(p.drive_metadata, {}).name }));
        return rows.map((p) =>
          req.query.extension === 'false' ? p.name.replace(/\.[^.]+$/, '') : p.name,
        );
      });
      res
        .set('Cache-Control', 'no-store')
        .json({ success: true, message: 'OK', data: { names, text: names.join('\n') } });
    }),
  );
  router.get(
    '/zip',
    handle(async (req, res) => {
      if (service !== 'concept') throw new SqlProblem(404, 'Không tìm thấy thao tác.');
      const entries = await readSql(async (unit) => {
        const access = await albumAccess(unit, service, req.params.id, actor(req));
        const a = await unit.one('SELECT * FROM albums WHERE order_id=?', [access.orderId]);
        if (!a || !a.allow_download || (!access.staff && a.status === 'draft'))
          throw new SqlProblem(403, 'Studio chưa cho tải ảnh.');
        const version = integer(
          req.query.version || a.delivery_version,
          'Phiên bản',
          1,
          a.delivery_version,
        );
        const items = await unit.rows(
          'SELECT i.* FROM delivery_items i JOIN deliveries d ON d.id=i.delivery_id WHERE d.order_id=? AND d.version=? ORDER BY i.position',
          [access.orderId, version],
        );
        if (!items.length) throw new SqlProblem(404, 'Chưa có ảnh bàn giao.');
        return Promise.all(
          items.map(async (p) => ({
            id: await unit.external(
              p.album_photo_id ? 'album_photos' : 'uploaded_delivery_files',
              p.album_photo_id || p.uploaded_file_id,
            ),
            local: !!p.uploaded_file_id,
          })),
        );
      });
      const archive = require('archiver')('zip', { store: true });
      res.attachment('concept-photos.zip').set('Cache-Control', 'no-store');
      archive.on('error', () => res.destroy());
      res.on('close', () => archive.abort());
      archive.pipe(res);
      try {
        for (const [index, entry] of entries.entries()) {
          if (res.destroyed) break;
          const fresh = await authenticate(req.get('Authorization'));
          const found = await readSql(async (unit) => {
            const access = await albumAccess(unit, service, req.params.id, fresh);
            const a = await unit.one('SELECT * FROM albums WHERE order_id=?', [access.orderId]);
            if (!a) throw new SqlProblem(404, 'Không tìm thấy album.');
            return photoFor(unit, a, access, (entry.local ? 'local-' : '') + entry.id, true);
          });
          const bytes = found.drive
            ? (await readDriveImage(found.drive, false)).bytes
            : await readFile(deliveryFile(found.file!));
          await new Promise<void>((resolve, reject) => {
            const clean = () => {
              archive.off('entry', done);
              archive.off('error', fail);
              res.off('close', closed);
            };
            const done = () => {
              clean();
              resolve();
            };
            const fail = (e: Error) => {
              clean();
              reject(e);
            };
            const closed = () => fail(new Error('Download closed'));
            archive.once('entry', done);
            archive.once('error', fail);
            res.once('close', closed);
            archive.append(bytes, {
              name: `${index + 1}-${found.name.replace(/[\r\n/\\]/g, '_')}`,
            });
          });
        }
        await archive.finalize();
      } catch {
        archive.abort();
        res.destroy();
      }
    }),
  );
  return router;
}
export function sharedAlbumRoutes(service: AlbumService) {
  const router = Router({ mergeParams: true });
  router.use(sqlProtect);
  router.use(
    createRateLimit({
      limit: service === 'yearbook' ? 3000 : 300,
      windowMs: 60000,
      message: 'Quá nhiều yêu cầu album. Thử lại sau.',
    }),
  );
  router.get(
    '/',
    handle(async (req, res) => {
      const data = await readSql(async (unit) => {
        const { a, access } = await sharedAccess(
          unit,
          service,
          req.params.publicId,
          req.get('X-Album-Token') || '',
          actor(req),
        );
        return albumDto(unit, a, access, true);
      });
      res
        .set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' })
        .json({ success: true, message: 'OK', data });
    }),
  );
  router.get(
    '/photos/:photoId',
    handle(async (req, res) => {
      if (service === 'concept' && req.query.download !== undefined)
        throw new SqlProblem(403, 'Link chia sẻ chỉ cho xem.');
      const found = await readSql(async (unit) => {
        const { a, access } = await sharedAccess(
          unit,
          service,
          req.params.publicId,
          req.get('X-Album-Token') || '',
          actor(req),
        );
        return photoFor(unit, a, access, req.params.photoId, req.query.download === 'true', true);
      });
      await sendPhoto(res, found, req.query.size === 'thumb');
    }),
  );
  router.post(
    '/:operation',
    handle(async (req, res) => {
      if (service !== 'yearbook' || !['photo', 'finalize'].includes(req.params.operation))
        throw new SqlProblem(404, 'Không tìm thấy thao tác.');
      const data = await executeAlbumCommand(
        service,
        '',
        actor(req),
        req.params.operation,
        req.body,
        req.get('Idempotency-Key') || '',
        undefined,
        undefined,
        { publicId: req.params.publicId, token: req.get('X-Album-Token') || '' },
      );
      res.json({ success: true, message: 'Đã lưu.', data });
    }),
  );
  return router;
}
