import { Router } from 'express';
import multer from 'multer';
import { sqlProtect, lockActor } from './accounts';
import { actor, roles, handle } from './http';
import { transaction, readSql, readJson, json, SqlProblem } from './database';
import { packageDto } from './catalog';
import { readPackageContent } from '../utils/packageContentInput';
import { deletePackageImages, storePackageImage } from '../services/packageMedia';
import type { PackageImage } from '../types/packageContent';
import { sendResponse } from '../utils/response';

export function packageContentRoutes() {
  const router = Router();
  router.use(sqlProtect, roles(0, 1, 7));
  router.use((req, res, next) => (req.method === 'GET' ? next() : roles(0, 1)(req, res, next)));
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { files: 10, fileSize: 5 * 1024 * 1024, fields: 1, fieldSize: 100 * 1024 },
    fileFilter: (_req, file, done) =>
      done(null, ['image/jpeg', 'image/png', 'image/webp'].includes(file.mimetype)),
  }).array('images', 10);
  router.put(
    '/:id/content',
    (req, res, next) =>
      upload(req, res, (error) =>
        error
          ? next(
              new SqlProblem(
                400,
                'Không nhận được ảnh. Tối đa 10 ảnh, 5 MB/ảnh và 100 KB nội dung.',
              ),
            )
          : next(),
      ),
    handle(async (req, res) => {
      const files = (req.files || []) as Express.Multer.File[];
      let parsed: ReturnType<typeof readPackageContent>;
      try {
        parsed = readPackageContent(JSON.parse(req.body.content), files.length);
      } catch (error) {
        throw new SqlProblem(
          400,
          error instanceof SyntaxError ? 'Nội dung JSON không hợp lệ.' : (error as Error).message,
        );
      }
      const stored: PackageImage[] = [];
      try {
        const previous = await readSql(async (unit) => {
          const id = await unit.resolve('yearbook_packages', req.params.id, ['packages']),
            row = await unit.one('SELECT * FROM yearbook_packages WHERE id=?', [id]);
          if (!row) throw new SqlProblem(404, 'Gói dịch vụ không còn tồn tại.');
          if (row.details_version !== parsed.version)
            throw new SqlProblem(409, 'Nội dung đã thay đổi. Hãy tải lại trước khi lưu.');
          return { id, gallery: readJson<Record<string, any>>(row.details, {}).gallery || [] };
        });
        if (
          parsed.details.gallery.some(
            (image) =>
              image.id && !previous.gallery.some((old: PackageImage) => old.id === image.id),
          )
        )
          throw new SqlProblem(400, 'Ảnh không thuộc gói dịch vụ này.');
        for (const file of files) {
          try {
            stored.push(await storePackageImage(file));
          } catch (error) {
            throw new SqlProblem(400, (error as Error).message);
          }
        }
        const gallery = parsed.details.gallery.map((image) => ({
          ...(image.id
            ? previous.gallery.find((old: PackageImage) => old.id === image.id)
            : stored[image.uploadIndex!]),
          alt: image.alt,
          caption: image.caption,
        }));
        const result = await transaction(async (unit) => {
          await lockActor(unit, actor(req), [0, 1]);
          const row = await unit.one('SELECT * FROM yearbook_packages WHERE id=? FOR UPDATE', [
            previous.id,
          ]);
          if (!row || row.details_version !== parsed.version)
            throw new SqlProblem(409, 'Nội dung đã thay đổi. Hãy tải lại trước khi lưu.');
          await unit.update('yearbook_packages', 'id', previous.id, {
            details: json({ ...parsed.details, gallery }),
            details_version: parsed.version + 1,
            updated_at: new Date(),
          });
          return packageDto(
            unit,
            (await unit.one('SELECT * FROM yearbook_packages WHERE id=?', [previous.id]))!,
          );
        });
        sendResponse(res, 200, true, 'Đã lưu nội dung gói.', result);
      } catch (error) {
        if (!(error instanceof SqlProblem && error.code === 'COMMIT_UNKNOWN'))
          await deletePackageImages(stored.map((image) => image.id));
        throw error;
      }
    }),
  );
  return router;
}
