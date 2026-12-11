import { Router } from 'express';
import multer from 'multer';
import sharp from 'sharp';
import path from 'node:path';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, open, readdir, stat, unlink } from 'node:fs/promises';
import { sqlProtect, lockActor } from './accounts';
import { actor, handle } from './http';
import { SqlProblem, SqlUnit, readSql, transaction } from './database';
import { commandKey } from './commands';
import {
  AlbumService,
  albumAccess,
  ensureAlbum,
  requireUpload,
  uploadDto,
  publishedVersions,
} from './albumStore';
import {
  deliveryDirectory,
  deliveryFile,
  ensureDeliveryStorage,
  removeDeliveryFiles,
  sendDeliveryPhoto,
  readDriveImage,
} from './albumTransport';

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      const dir = path.join(deliveryDirectory(), '.staging');
      mkdir(dir, { recursive: true }).then(
        () => cb(null, dir),
        (e) => cb(e, ''),
      );
    },
    filename: (_req, _file, cb) => cb(null, randomUUID()),
  }),
  limits: { files: 1, fileSize: 20 * 1024 * 1024, fields: 0, parts: 1 },
});
// ponytail: a single API process limits image decoding to two; use a queue if scaling uploads.
let active = 0;
export async function validateReplacementOriginals(unit: SqlUnit, orderId: string, ids: string[]) {
  for (const id of ids)
    if (
      !(await unit.one(
        'SELECT p.id FROM album_photos p JOIN albums a ON a.id=p.album_id WHERE a.order_id=? AND p.id=? AND p.version=0 AND p.available=1 AND p.selected=1',
        [orderId, id],
      ))
    )
      throw new SqlProblem(409, 'Ảnh gốc hoặc yêu cầu chỉnh sửa đã thay đổi. Tải lại album.');
}
export async function validateDeliveryPhotos(unit: SqlUnit, orderId: string, input: unknown) {
  if (
    !Array.isArray(input) ||
    !input.length ||
    input.length > 500 ||
    new Set(input).size !== input.length
  )
    throw new SqlProblem(400, 'Chọn từ 1 đến 500 ảnh hợp lệ, không trùng lặp.');
  const rows = [];
  for (const id of input) {
    const resolved = await unit.resolve('uploaded_delivery_files', id);
    const p = await unit.one(
      'SELECT * FROM uploaded_delivery_files WHERE id=? AND order_id=? AND deleted_at IS NULL',
      [resolved, orderId],
    );
    if (!p) throw new SqlProblem(409, 'Có ảnh đã bị xóa hoặc không thuộc đơn này.');
    rows.push(p);
  }
  const originals = rows.flatMap((p) => (p.original_photo_id ? [String(p.original_photo_id)] : []));
  if (new Set(originals).size !== originals.length)
    throw new SqlProblem(400, 'Mỗi ảnh gốc chỉ nhận một bản chỉnh trong lần bàn giao.');
  await validateReplacementOriginals(unit, orderId, originals);
  return rows;
}
export async function preflightDeliveryPhotos(orderId: string, input: unknown) {
  const files = await readSql(async (unit) =>
    Promise.all(
      (await validateDeliveryPhotos(unit, orderId, input)).map((p) =>
        unit.external('uploaded_delivery_files', p.id),
      ),
    ),
  );
  for (const file of files)
    for (const thumb of [false, true])
      await stat(deliveryFile(file, thumb)).catch(() => {
        throw new SqlProblem(409, 'Có ảnh chưa sẵn sàng. Vui lòng tải lại ảnh trước khi bàn giao.');
      });
}
export async function publishLocalDelivery(
  unit: SqlUnit,
  orderId: string,
  version: number,
  input: unknown,
  userId: string,
) {
  const photos = await validateDeliveryPhotos(unit, orderId, input);
  const id = await unit.insert('deliveries', {
    order_id: orderId,
    version,
    source: 'local',
    delivered_by: userId,
    delivered_at: new Date(),
  });
  for (const [position, p] of photos.entries())
    await unit.insert('delivery_items', {
      delivery_id: id,
      uploaded_file_id: p.id,
      album_photo_id: null,
      position,
    });
  return photos;
}
export async function cleanupSqlDeliveryPhotos(now = Date.now()) {
  await ensureDeliveryStorage();
  let removed = 0;
  const candidates = new Set(
    (await readdir(deliveryDirectory())).flatMap((name) => {
      const match = name.match(/^((?:[a-f0-9]{24}|[1-9]\d{0,19}))(?:-thumb\.webp|\.jpg)$/);
      return match ? [match[1]] : [];
    }),
  );
  for (const candidate of candidates) {
    const info = await stat(deliveryFile(candidate)).catch(() => null);
    if (!info || now - info.mtimeMs < 24 * 3600000) continue;
    const removable = await transaction(async (unit) => {
      let id: string;
      try {
        id = await unit.resolve('uploaded_delivery_files', candidate);
      } catch (error) {
        if (error instanceof SqlProblem && error.status === 404) return true;
        throw error;
      }
      const row = await unit.one(
        'SELECT deleted_at FROM uploaded_delivery_files WHERE id=? FOR UPDATE',
        [id],
      );
      if (!row) return true;
      return !!row.deleted_at && !(await publishedVersions(unit, id)).length;
    }, true);
    if (removable) {
      await removeDeliveryFiles(candidate);
      removed++;
    }
  }
  const stage = path.join(deliveryDirectory(), '.staging');
  for (const name of await readdir(stage).catch(() => [])) {
    if (!/^[a-f0-9-]{36}$/.test(name)) continue;
    const file = path.join(stage, name),
      info = await stat(file).catch(() => null);
    if (info?.isFile() && now - info.mtimeMs >= 24 * 3600000) await unlink(file).catch(() => {});
  }
  return removed;
}
export function deliveryRoutes(service: AlbumService) {
  const router = Router({ mergeParams: true });
  router.use(sqlProtect);
  router.get(
    '/photos',
    handle(async (req, res) => {
      const data = await readSql(async (unit) => {
        const access = await requireUpload(unit, service, req.params.id, actor(req));
        if (!access.staff) throw new SqlProblem(403, 'Chỉ ekip được xem ảnh chưa bàn giao.');
        const photos = await unit.rows(
          'SELECT p.* FROM uploaded_delivery_files p WHERE p.order_id=? AND p.original_photo_id IS NULL AND p.deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM delivery_items i WHERE i.uploaded_file_id=p.id) ORDER BY p.created_at,p.id',
          [access.orderId],
        );
        return Promise.all(photos.map((p) => uploadDto(unit, p, service)));
      });
      res.json({ success: true, message: 'OK', data });
    }),
  );
  router.post(
    '/photos',
    handle(async (req, res) => {
      const user = actor(req),
        key = commandKey(req.get('Idempotency-Key'));
      const initial = await readSql((unit) =>
        requireUpload(unit, service, req.params.id, user, true),
      );
      const original = req.query.originalPhotoId;
      const originalId =
        original === undefined
          ? null
          : await readSql((unit) => unit.resolve('album_photos', original));
      await ensureDeliveryStorage();
      if (active >= 2) {
        res.set('Retry-After', '3');
        throw new SqlProblem(429, 'Máy chủ đang xử lý ảnh. Vui lòng thử lại sau vài giây.');
      }
      active++;
      const fileId = randomBytes(12).toString('hex');
      let stored = false,
        preserve = false;
      try {
        await new Promise<void>((resolve, reject) =>
          upload.single('photo')(req, res, (e) => (e ? reject(e) : resolve())),
        );
        const file = req.file;
        if (!file) throw new SqlProblem(400, 'Chọn một ảnh JPEG, PNG hoặc WebP, tối đa 20 MB.');
        const source = await open(file.path, 'r');
        const signature = Buffer.alloc(12);
        try {
          await source.read(signature, 0, 12, 0);
        } finally {
          await source.close();
        }
        if (
          !(
            signature.subarray(0, 3).equals(Buffer.from([255, 216, 255])) ||
            signature.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
            (signature.toString('ascii', 0, 4) === 'RIFF' &&
              signature.toString('ascii', 8, 12) === 'WEBP')
          )
        )
          throw new SqlProblem(400, 'Chỉ nhận ảnh JPEG, PNG hoặc WebP hợp lệ.');
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(file.path)) hash.update(chunk);
        const sha = hash.digest('hex');
        try {
          const image = sharp(file.path, { limitInputPixels: 60_000_000, animated: false });
          const info = await image.metadata();
          if (!['jpeg', 'png', 'webp'].includes(info.format || '') || (info.pages || 1) > 1)
            throw new Error('format');
          await image
            .rotate()
            .flatten({ background: '#ffffff' })
            .jpeg({ quality: 95, mozjpeg: true })
            .toFile(deliveryFile(fileId));
          await sharp(deliveryFile(fileId))
            .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
            .webp({ quality: 80 })
            .toFile(deliveryFile(fileId, true));
        } catch {
          throw new SqlProblem(
            400,
            'Ảnh không hợp lệ. Chỉ nhận JPEG, PNG, WebP tĩnh, tối đa 60 megapixel.',
          );
        }
        const info = await sharp(deliveryFile(fileId)).metadata();
        const bytes =
          (await stat(deliveryFile(fileId))).size + (await stat(deliveryFile(fileId, true))).size;
        if (bytes > 40 * 1024 * 1024)
          throw new SqlProblem(400, 'Ảnh sau xử lý quá lớn. Vui lòng xuất ảnh dung lượng nhỏ hơn.');
        const result = await transaction(async (unit) => {
          const fresh = await lockActor(unit, user);
          const access = await requireUpload(unit, service, req.params.id, fresh, true);
          const prior = await unit.one(
            'SELECT * FROM uploaded_delivery_files WHERE order_id=? AND upload_key=?',
            [access.orderId, key],
          );
          if (prior) {
            if (
              prior.deleted_at ||
              prior.sha256 !== sha ||
              String(prior.original_photo_id || '') !== String(originalId || '') ||
              String(prior.uploaded_by) !== user.sqlId
            )
              throw new SqlProblem(409, 'Mã tải ảnh đã được dùng cho ảnh khác hoặc ảnh đã bị xóa.');
            return { dto: await uploadDto(unit, prior, service), created: false };
          }
          if (originalId) {
            await validateReplacementOriginals(unit, access.orderId, [originalId]);
            await unit.execute(
              'UPDATE uploaded_delivery_files p SET p.deleted_at=UTC_TIMESTAMP(3) WHERE p.order_id=? AND p.original_photo_id=? AND p.deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM delivery_items i WHERE i.uploaded_file_id=p.id)',
              [access.orderId, originalId],
            );
          }
          const used = await unit.one(
            'SELECT COUNT(*) AS count,COALESCE(SUM(bytes),0) AS bytes FROM uploaded_delivery_files WHERE order_id=? AND deleted_at IS NULL',
            [access.orderId],
          );
          if (Number(used!.count) >= 1000 || Number(used!.bytes) + bytes > 2 * 1024 ** 3)
            throw new SqlProblem(409, 'Đơn đã đạt giới hạn lưu trữ 1000 ảnh hoặc 2 GB.');
          if (originalId) {
            const draft = await unit.one(
              'SELECT COUNT(*) AS count FROM uploaded_delivery_files p WHERE order_id=? AND original_photo_id IS NOT NULL AND deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM delivery_items i WHERE i.uploaded_file_id=p.id)',
              [access.orderId],
            );
            if (Number(draft!.count) >= 500)
              throw new SqlProblem(409, 'Mỗi bản bàn giao nhận tối đa 500 ảnh chỉnh sửa.');
          }
          await ensureAlbum(unit, service, access.orderId);
          const row = {
            order_id: access.orderId,
            original_photo_id: originalId,
            uploaded_by: user.sqlId,
            upload_key: key,
            sha256: sha,
            name:
              file.originalname.replace(/[\\/\u0000-\u001f]/g, '_').slice(0, 160) || 'Ảnh hậu kỳ',
            width: info.width!,
            height: info.height!,
            bytes,
            created_at: new Date(),
            updated_at: new Date(),
          };
          const id = await unit.insert('uploaded_delivery_files', row);
          await unit.remember('photos', fileId, 'uploaded_delivery_files', id);
          return { dto: await uploadDto(unit, { ...row, id }, service), created: true };
        }, true).catch((e) => {
          if (e?.code === 'COMMIT_UNKNOWN') preserve = true;
          throw e;
        });
        stored = result.created;
        res
          .status(result.created ? 201 : 200)
          .json({ success: true, message: 'Đã tải ảnh hậu kỳ.', data: result.dto });
      } catch (e) {
        if (e instanceof multer.MulterError)
          throw new SqlProblem(400, 'Mỗi lần tải một ảnh, tối đa 20 MB.');
        throw e;
      } finally {
        active--;
        if (req.file) await unlink(req.file.path).catch(() => {});
        if (!stored && !preserve) await removeDeliveryFiles(fileId).catch(() => {});
      }
    }),
  );
  router.get(
    '/photos/:photoId',
    handle(async (req, res) => {
      const found = await readSql(async (unit) => {
        const access = await requireUpload(unit, service, req.params.id, actor(req));
        if (req.params.photoId.startsWith('drive-')) {
          const id = await unit.resolve('album_photos', req.params.photoId.slice(6));
          const p = await unit.one(
            'SELECT p.* FROM album_photos p JOIN albums a ON a.id=p.album_id WHERE p.id=? AND a.order_id=? AND p.version>0 AND EXISTS(SELECT 1 FROM delivery_items i WHERE i.album_photo_id=p.id)',
            [id, access.orderId],
          );
          if (!p) throw new SqlProblem(404, 'Không tìm thấy ảnh.');
          return { drive: p };
        }
        const id = await unit.resolve('uploaded_delivery_files', req.params.photoId);
        const p = await unit.one(
          'SELECT * FROM uploaded_delivery_files WHERE id=? AND order_id=? AND deleted_at IS NULL',
          [id, access.orderId],
        );
        if (!p || (!access.staff && !(await publishedVersions(unit, id)).length))
          throw new SqlProblem(404, 'Không tìm thấy ảnh.');
        return { file: await unit.external('uploaded_delivery_files', id) };
      });
      if (found.drive) {
        const image = await readDriveImage(
          typeof found.drive.drive_metadata === 'string'
            ? JSON.parse(found.drive.drive_metadata)
            : found.drive.drive_metadata,
          req.query.size === 'thumb',
        );
        res.set('Cache-Control', 'no-store').type(image.type).send(image.bytes);
      } else await sendDeliveryPhoto(res, found.file!, req.query.size === 'thumb');
    }),
  );
  router.delete(
    '/photos/:photoId',
    handle(async (req, res) => {
      const file = await transaction(async (unit) => {
        const user = await lockActor(unit, actor(req));
        const access = await requireUpload(unit, service, req.params.id, user, true);
        const id = await unit.resolve('uploaded_delivery_files', req.params.photoId);
        const p = await unit.one(
          'SELECT * FROM uploaded_delivery_files WHERE id=? AND order_id=?',
          [id, access.orderId],
        );
        if (!p) throw new SqlProblem(404, 'Không tìm thấy ảnh.');
        if ((await publishedVersions(unit, id)).length)
          throw new SqlProblem(409, 'Không xóa ảnh đã bàn giao.');
        await unit.update('uploaded_delivery_files', 'id', id, {
          deleted_at: new Date(),
          updated_at: new Date(),
        });
        return unit.external('uploaded_delivery_files', id);
      }, true);
      await removeDeliveryFiles(file);
      res.json({ success: true, message: 'Đã xóa ảnh nháp.', data: null });
    }),
  );
  return router;
}
