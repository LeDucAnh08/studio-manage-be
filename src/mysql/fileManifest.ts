import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { sourceId } from './preflight';
import { privateDirectory, type SourceSnapshot } from './sourceSnapshot';

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
export function captureFileManifest(
  snapshot: SourceSnapshot,
  snapshotSha256: string,
  root: string,
  env: Record<string, string>,
  directory: string,
) {
  const backend = path.join(root, 'backend'),
    delivery = env.PRIVATE_DELIVERY_DIR
      ? path.resolve(backend, env.PRIVATE_DELIVERY_DIR)
      : path.join(root, '.data/private-delivery');
  const portfolio = env.PORTFOLIO_UPLOAD_DIR
    ? path.resolve(backend, env.PORTFOLIO_UPLOAD_DIR)
    : path.join(root, '.data/portfolio-media');
  const packages = env.UPLOAD_DIR
    ? path.resolve(backend, env.UPLOAD_DIR)
    : path.join(root, '.data/package-media');
  const files = new Map<string, { source: string; file: string }>(),
    external = new Set<string>();
  const add = (source: string, base: string, relative: string) => {
    const file = path.resolve(base, relative),
      fold = (value: string) => (process.platform === 'win32' ? value.toLowerCase() : value);
    if (!fold(file).startsWith(fold(path.resolve(base)) + path.sep))
      throw new Error('Media manifest path is outside its source directory');
    files.set(file, { source, file });
  };
  const url = (value: any) => {
    if (typeof value !== 'string' || !value) return;
    const portrait = value.match(
        /^\/api\/photographers\/([a-f0-9]{24})\/portfolio-media\/([a-f0-9-]{36}\.webp)$/i,
      ),
      gallery = value.match(/^\/api\/media\/packages\/([a-f0-9-]{36}\.webp)$/i);
    if (portrait) add(value, portfolio, path.join(portrait[1], portrait[2]));
    else if (gallery) add(value, packages, gallery[1]);
    else external.add(value);
  };
  for (const photo of snapshot.collections.photos || [])
    if (
      ['yearbook_upload', 'concept_upload'].includes(photo.kind) &&
      (!photo.deletedAt || photo.publishedVersions?.length)
    ) {
      const id = sourceId(photo);
      if (!/^[a-f0-9]{24}$/i.test(id)) throw new Error('Unexpected uploaded file source identity');
      add('photos:' + id, delivery, id + '.jpg');
      add('photos:' + id + ':thumbnail', delivery, id + '-thumb.webp');
    }
  for (const profile of snapshot.collections.photographerprofiles || [])
    for (const content of [profile, profile.draft].filter(Boolean)) {
      url(content.portraitUrl);
      url(content.coverUrl);
      for (const image of content.portfolio || []) url(image.url);
    }
  for (const detail of snapshot.collections.package_details || [])
    for (const image of detail.gallery || []) {
      if (image.id) {
        if (!/^[a-f0-9-]{36}\.webp$/i.test(image.id))
          throw new Error('Unexpected package media identity');
        add('package_details:' + sourceId(detail), packages, image.id);
      } else url(image.url);
    }
  const rows = [...files.values()]
    .sort((a, b) => a.file.localeCompare(b.file))
    .map((row) => {
      try {
        const bytes = fs.readFileSync(row.file);
        return { ...row, size: bytes.length, sha256: sha(bytes), missing: false };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return { ...row, size: null, sha256: null, missing: true };
      }
    });
  const manifest = {
      format: 'studio-source-files/v1',
      snapshotSha256,
      sourceFingerprint: snapshot.sourceFingerprint,
      capturedAt: new Date().toISOString(),
      files: rows,
      externalReferences: [...external].sort(),
    },
    bytes = JSON.stringify(manifest, null, 2) + '\n';
  privateDirectory(directory);
  const file = path.join(directory, 'files-' + snapshotSha256.slice(0, 16) + '.json');
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  return {
    file,
    sha256: sha(bytes),
    files: rows.length,
    missing: rows.filter((row) => row.missing).length,
    externalReferences: external.size,
  };
}
export function approvedMissingMedia(decision: any, sourceFingerprint: string) {
  const approval = decision?.missingMedia;
  if (!approval) return new Set<string>();
  if (
    approval.sourceFingerprint !== sourceFingerprint ||
    approval.resolution !== 'preserve_source_reference_and_report_missing' ||
    !Array.isArray(approval.files) ||
    approval.files.some(
      (row: any) => typeof row.file !== 'string' || typeof row.source !== 'string',
    )
  )
    throw new Error('Missing media approval does not match the source');
  return new Set<string>(approval.files.map((row: any) => row.file));
}
export function verifyFileManifest(
  file: string,
  snapshotSha256: string,
  allowedMissing: ReadonlySet<string> = new Set(),
) {
  const bytes = fs.readFileSync(file, 'utf8');
  const manifest = JSON.parse(bytes);
  if (manifest.format !== 'studio-source-files/v1' || manifest.snapshotSha256 !== snapshotSha256)
    throw new Error('File manifest does not match source snapshot');
  for (const row of manifest.files) {
    if (row.missing) {
      if (!allowedMissing.has(row.file))
        throw new Error('Source media manifest contains unapproved missing files');
      // Approved missing source files keep their exact DB references. Never replace bytes.
      continue;
    }
    const bytes = fs.readFileSync(row.file);
    if (bytes.length !== row.size || sha(bytes) !== row.sha256)
      throw new Error('Source media changed after its manifest');
  }
  return {
    verified: true,
    manifestSha256: sha(bytes),
    files: manifest.files.length,
    approvedMissing: manifest.files.filter((row: any) => row.missing).length,
    missingFiles: manifest.files
      .filter((row: any) => row.missing)
      .map((row: any) => ({ source: row.source, file: row.file })),
  };
}
