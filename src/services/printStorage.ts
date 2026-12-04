import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, stat, unlink, writeFile } from 'node:fs/promises';
import type { Response } from 'express';
import sharp from 'sharp';
import { WorkflowProblem } from './workflowTransactions';

export const printMediaDirectory = () => {
  const directory = process.env.PRINT_MEDIA_DIR
    ? path.resolve(__dirname, '../..', process.env.PRINT_MEDIA_DIR)
    : path.resolve(__dirname, '../../../.data/print-media');
  const project = path.resolve(__dirname, '../../..');
  const fold = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
  for (const root of [
    path.join(project, 'frontend'),
    path.resolve(process.env.UPLOAD_DIR || path.join(project, '.data/package-media')),
  ]) {
    if (fold(directory) === fold(root) || fold(directory).startsWith(fold(root) + path.sep)) {
      throw new Error('Print private media directory cannot reside inside public media');
    }
  }
  return directory;
};

export const printCatalogMediaDirectory = () =>
  path.resolve(
    process.env.PRINT_CATALOG_MEDIA_DIR || path.join(__dirname, '../../../.data/print-catalog-media'),
  );

export function printStoragePath(storageId: string) {
  if (!/^[a-f0-9-]{36}(?:-thumb)?\.(?:jpg|png|webp)$/.test(storageId)) {
    throw new WorkflowProblem(400, 'Mã tệp ảnh in không hợp lệ.');
  }
  return path.join(printMediaDirectory(), storageId);
}

export async function removePrintFiles(storageIds: string[]) {
  await Promise.all(
    storageIds
      .filter((id) => /^[a-f0-9-]{36}(?:-thumb)?\.(?:jpg|png|webp)$/.test(id))
      .map(async (id) => {
        try {
          await unlink(printStoragePath(id));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            console.error('Không xóa được tệp ảnh in:', id, error);
          }
        }
      }),
  );
}

export async function storePrintImageBuffer(buffer: Buffer) {
  let metadata: Awaited<ReturnType<ReturnType<typeof sharp>['metadata']>>;
  try {
    const decoded = sharp(buffer, { limitInputPixels: 60_000_000, animated: false });
    metadata = await decoded.metadata();
    if (!['jpeg', 'png', 'webp'].includes(metadata.format || '') || (metadata.pages || 1) > 1) {
      throw new Error('format');
    }
  } catch {
    throw new WorkflowProblem(
      400,
      'Ảnh không hợp lệ. Chỉ nhận tệp JPEG, PNG, WebP tĩnh, tối đa 60 megapixel.',
    );
  }
  const ext = metadata.format === 'png' ? 'png' : metadata.format === 'webp' ? 'webp' : 'jpg';
  const mimeType =
    ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : 'image/jpeg';
  const baseId = randomUUID();
  const storageId = `${baseId}.${ext}`;
  const thumbStorageId = `${baseId}-thumb.webp`;
  await mkdir(printMediaDirectory(), { recursive: true });
  try {
    const original = await sharp(buffer, { limitInputPixels: 60_000_000, animated: false })
      .rotate()
      .toBuffer();
    const thumb = await sharp(original)
      .resize({ width: 640, height: 640, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 80 })
      .toBuffer();
    const orientedMeta = await sharp(original).metadata();
    await writeFile(printStoragePath(storageId), original, { flag: 'wx' });
    await writeFile(printStoragePath(thumbStorageId), thumb, { flag: 'wx' });
    return {
      storageId,
      thumbStorageId,
      mimeType,
      width: orientedMeta.width || metadata.width || 1,
      height: orientedMeta.height || metadata.height || 1,
      size: original.length,
    };
  } catch (error) {
    await removePrintFiles([storageId, thumbStorageId]);
    if (error instanceof WorkflowProblem) throw error;
    throw new WorkflowProblem(500, 'Không lưu được tệp ảnh in.');
  }
}

export async function sendPrintStoredFile(
  res: Response,
  storageId: string,
  downloadName?: string,
) {
  const file = printStoragePath(storageId);
  try {
    await stat(file);
  } catch {
    throw new WorkflowProblem(404, 'Tệp ảnh in không tồn tại hoặc đã bị xóa.');
  }
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (downloadName) {
    res.attachment(downloadName.replace(/[\r\n/\\]/g, '_'));
  }
  await new Promise<void>((resolve, reject) =>
    res.sendFile(file, (error) => (error ? reject(error) : resolve())),
  );
}

export async function storePrintCatalogImage(file: Express.Multer.File): Promise<string> {
  let output: Buffer;
  try {
    const decoded = sharp(file.buffer, { limitInputPixels: 24_000_000, animated: false });
    const metadata = await decoded.metadata();
    if (!['jpeg', 'png', 'webp'].includes(metadata.format || '') || (metadata.pages || 1) > 1) {
      throw new Error('format');
    }
    output = await decoded
      .rotate()
      .resize({ width: 1200, height: 1200, fit: 'inside', withoutEnlargement: true })
      .webp({ quality: 84 })
      .toBuffer();
  } catch {
    throw new WorkflowProblem(
      400,
      'Ảnh minh họa không hợp lệ. Chỉ nhận JPEG, PNG, WebP tĩnh, tối đa 24 megapixel.',
    );
  }
  const id = `${randomUUID()}.webp`;
  await mkdir(printCatalogMediaDirectory(), { recursive: true });
  await writeFile(path.join(printCatalogMediaDirectory(), id), output, { flag: 'wx' });
  return `/api/media/print-catalog/${id}`;
}
