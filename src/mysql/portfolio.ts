import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import { mkdir, writeFile, unlink } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import {
  readSql,
  transaction,
  integer,
  readJson,
  json,
  SqlProblem,
  type SqlUnit,
} from './database';
import { sqlProtect, authenticate, lockActor } from './accounts';
import { actor, handle, roles, type SqlActor } from './http';
import { text } from './catalog';
import { sendResponse } from '../utils/response';
import { createRateLimit } from '../middleware/authRateLimit';

const limits = {
  bio: 2000,
  title: 120,
  tagline: 180,
  story: 4000,
  specialty: 300,
  style: 600,
  guidance: 600,
  philosophy: 1500,
};
const sections = { approach: 4, audience: 4, milestones: 6 };
const directory = () =>
  path.resolve(
    process.env.PORTFOLIO_UPLOAD_DIR || path.join(__dirname, '../../../.data/portfolio-media'),
  );
const mediaUrl = (owner: string, file: string) =>
  `/api/photographers/${owner}/portfolio-media/${file}`;
const fileName = (file: string) => /^[a-f0-9-]{36}\.webp$/.test(file);
export function contentImages(content: Record<string, any>) {
  return [
    content.portraitUrl,
    content.coverUrl,
    ...(content.portfolio || []).map((image: any) => image.url),
  ].filter(Boolean) as string[];
}

async function profileRow(unit: SqlUnit, owner: string, lock = false) {
  const id = await unit.resolve('users', owner, ['users']);
  return unit.one(
    'SELECT p.*,u.username,u.name,u.is_active,u.role_id FROM photographer_profiles p JOIN users u ON u.id=p.photographer_id WHERE p.photographer_id=?' +
      (lock ? ' FOR UPDATE' : ''),
    [id],
  );
}
async function assignedConcepts(unit: SqlUnit, profileId: string) {
  const rows = await unit.rows(
    'SELECT c.id,c.name,c.active FROM concepts c JOIN photographer_concepts pc ON pc.concept_id=c.id WHERE pc.profile_id=? AND c.deleted_at IS NULL ORDER BY c.id',
    [profileId],
  );
  return Promise.all(
    rows.map(async (row) => ({
      _id: await unit.external('concepts', row.id, 'concepts'),
      sqlId: row.id,
      name: row.name,
      active: !!row.active,
    })),
  );
}
async function contentRow(
  unit: SqlUnit,
  id: string,
): Promise<(Record<string, any> & { content: Record<string, any> }) | null> {
  const row = await unit.one('SELECT * FROM photographer_profile_contents WHERE id=?', [id]);
  if (!row) return null;
  const content = readJson<Record<string, any>>(row.content, {});
  const images = await unit.rows(
    'SELECT * FROM photographer_portfolio_images WHERE content_id=? ORDER BY position,id',
    [row.id],
  );
  content.portfolio = await Promise.all(
    images.map(async (image) => ({
      concept: await unit.external('concepts', image.concept_id, 'concepts'),
      url: image.url,
      caption: image.caption || '',
      permitted: !!image.permitted,
    })),
  );
  for (const field of Object.keys(limits)) content[field] ??= '';
  for (const field of Object.keys(sections)) content[field] ??= [];
  content.portraitUrl ??= '';
  content.coverUrl ??= '';
  return { ...row, content };
}
async function allReferencedMedia(unit: SqlUnit, profileId: string) {
  const rows = await unit.rows(
    'SELECT id,content FROM photographer_profile_contents WHERE profile_id=?',
    [profileId],
  );
  const result = new Set<string>();
  for (const row of rows) {
    const content = readJson<Record<string, any>>(row.content, {});
    for (const value of [content.portraitUrl, content.coverUrl]) if (value) result.add(value);
  }
  const images = await unit.rows<{ url: string }>(
    'SELECT i.url FROM photographer_portfolio_images i JOIN photographer_profile_contents c ON c.id=i.content_id WHERE c.profile_id=?',
    [profileId],
  );
  for (const image of images) result.add(image.url);
  return result;
}
async function ensureProfile(unit: SqlUnit, owner: SqlActor) {
  const user = await unit.one(
    'SELECT id FROM users WHERE id=? AND role_id=3 AND is_active=1 FOR UPDATE',
    [owner.sqlId],
  );
  if (!user) throw new SqlProblem(403, 'Tài khoản thợ không hoạt động.');
  const existing = await profileRow(unit, owner._id, true);
  if (existing) return existing;
  await unit.insert('photographer_profiles', {
    photographer_id: owner.sqlId,
    published: false,
    created_at: new Date(),
    updated_at: new Date(),
  });
  return (await profileRow(unit, owner._id, true))!;
}
export async function portfolioState(unit: SqlUnit, owner: string) {
  const profile = await profileRow(unit, owner);
  if (!profile) throw new SqlProblem(404, 'Chưa có hồ sơ thợ.');
  const versions = await unit.rows(
    'SELECT id,state,revision,submitted_at,reviewed_at,review_note FROM photographer_profile_contents WHERE profile_id=? ORDER BY revision DESC,id DESC',
    [profile.id],
  );
  const draft = versions.find((row) => row.state === 'draft'),
    pending = versions.find((row) => row.state === 'pending_review');
  const latestReview = versions.find((row) => ['approved', 'rejected'].includes(row.state));
  const chosen =
    draft ||
    pending ||
    (latestReview?.state === 'rejected' ? latestReview : null) ||
    versions.find((row) => String(row.id) === String(profile.published_content_id)) ||
    versions[0];
  const contents = chosen ? await contentRow(unit, chosen.id) : null;
  const concepts = await assignedConcepts(unit, profile.id);
  return {
    photographer: await unit.external('users', profile.photographer_id, 'users'),
    name: profile.name || profile.username,
    concepts: concepts.map(({ sqlId: _id, ...value }) => value),
    content:
      contents?.content ||
      Object.fromEntries([
        ...Object.keys(limits).map((key) => [key, '']),
        ...Object.keys(sections).map((key) => [key, []]),
        ['portraitUrl', ''],
        ['coverUrl', ''],
        ['portfolio', []],
      ]),
    revision: profile.revision,
    published: !!profile.published,
    hasDraft: !!draft,
    publishedRevision: profile.published_revision,
    reviewStatus: pending ? 'pending_review' : latestReview?.state || 'draft',
    pendingContentId: pending ? String(pending.id) : null,
    pendingRevision: pending?.revision ?? null,
    reviewNote: latestReview?.review_note || '',
    reviewedAt: latestReview?.reviewed_at || null,
  };
}
export async function publicPortfolio(unit: SqlUnit, owner: string) {
  const profile = await profileRow(unit, owner);
  if (
    !profile ||
    !profile.published ||
    !profile.is_active ||
    profile.role_id !== 3 ||
    !profile.published_content_id
  )
    throw new SqlProblem(404, 'Không tìm thấy hồ sơ.');
  const contents = await contentRow(unit, profile.published_content_id);
  if (
    !contents ||
    String(contents.profile_id) !== String(profile.id) ||
    !['approved', 'legacy_published'].includes(contents.state) ||
    contents.revision !== profile.published_revision
  )
    throw new SqlProblem(404, 'Không tìm thấy hồ sơ.');
  const concepts = (await assignedConcepts(unit, profile.id))
    .filter((value) => value.active)
    .map(({ sqlId: _id, ...value }) => value);
  return {
    ...contents.content,
    _id: await unit.external('users', profile.photographer_id, 'users'),
    name: profile.name || profile.username,
    concepts,
    portfolio: contents.content.portfolio.filter(
      (image: any) => image.permitted && concepts.some((concept) => concept._id === image.concept),
    ),
  };
}
function validateContent(input: any, concepts: { _id: string }[], allowed: Set<string>) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw new SqlProblem(400, 'Nội dung hồ sơ không hợp lệ.');
  const content: Record<string, any> = {};
  for (const [field, max] of Object.entries(limits))
    content[field] = text(input[field] ?? '', max, false);
  for (const field of ['portraitUrl', 'coverUrl']) {
    const value = input[field] || '';
    if (typeof value !== 'string' || (value && !allowed.has(value)))
      throw new SqlProblem(400, 'Ảnh không thuộc hồ sơ của bạn.');
    content[field] = value;
  }
  for (const [field, max] of Object.entries(sections)) {
    const rows = input[field] ?? [];
    if (!Array.isArray(rows) || rows.length > max)
      throw new SqlProblem(400, 'Quá nhiều mục trong hồ sơ.');
    content[field] = rows.map((row: any) => ({
      title: text(row?.title, 120),
      description: text(row?.description ?? '', 600, false),
    }));
  }
  if (!Array.isArray(input.portfolio) || input.portfolio.length > 100)
    throw new SqlProblem(400, 'Tối đa 100 ảnh tác phẩm.');
  const images = input.portfolio.map((image: any) => {
    if (
      typeof image?.concept !== 'string' ||
      !concepts.some((concept) => concept._id === image.concept)
    )
      throw new SqlProblem(400, 'Ảnh phải thuộc concept được studio phân công.');
    if (typeof image.url !== 'string' || !allowed.has(image.url))
      throw new SqlProblem(400, 'Ảnh không thuộc hồ sơ của bạn.');
    return {
      concept: image.concept,
      url: image.url,
      caption: text(image.caption ?? '', 200, false),
      permitted: image.permitted === true,
    };
  });
  return { content, images };
}
function publishable(content: Record<string, any>) {
  if (!content.portraitUrl)
    throw new SqlProblem(400, 'Vui lòng tải lên ảnh đại diện trước khi gửi duyệt.');
}
async function cleanupUploads(owner: string, urls: string[]) {
  // A failed response or uncertain COMMIT must never delete committed snapshot media.
  let referenced: Set<string>;
  try {
    referenced = await readSql(async (unit) => {
      const profile = await profileRow(unit, owner);
      return profile ? allReferencedMedia(unit, profile.id) : new Set<string>();
    });
  } catch {
    return;
  }
  for (const url of urls) {
    const file = url.split('/').pop()!;
    if (fileName(file) && url === mediaUrl(owner, file) && !referenced.has(url))
      await unlink(path.join(directory(), owner, file)).catch(() => undefined);
  }
}

export function portfolioRoutes() {
  const router = Router();
  router.get(
    '/:id/portfolio-media/:file',
    handle(async (req, res) => {
      const file = req.params.file;
      if (!fileName(file)) throw new SqlProblem(404, 'Không tìm thấy ảnh.');
      const found = await readSql(async (unit) => {
        const profile = await profileRow(unit, req.params.id);
        if (!profile) return null;
        const owner = await unit.external('users', profile.photographer_id, 'users');
        const url = mediaUrl(owner, file);
        try {
          const visible = await publicPortfolio(unit, owner);
          if (contentImages(visible).includes(url)) return { owner, public: true };
        } catch (error) {
          if (!(error instanceof SqlProblem) || error.status !== 404) throw error;
        }
        return {
          owner,
          public: false,
          profileId: profile.id,
          photographerId: profile.photographer_id,
          url,
        };
      });
      if (!found) throw new SqlProblem(404, 'Không tìm thấy ảnh.');
      if (!found.public) {
        let user: SqlActor;
        try {
          user = await authenticate(req.headers.authorization);
        } catch (error) {
          if (error instanceof SqlProblem && error.status === 401)
            throw new SqlProblem(404, 'Không tìm thấy ảnh.');
          throw error;
        }
        if (
          !user.roles.some((role) => [0, 1].includes(role)) &&
          (user.sqlId !== found.photographerId || !user.roles.includes(3))
        )
          throw new SqlProblem(404, 'Không tìm thấy ảnh.');
        if (!(await readSql((unit) => allReferencedMedia(unit, found.profileId!))).has(found.url!))
          throw new SqlProblem(404, 'Không tìm thấy ảnh.');
      }
      res.setHeader('Cache-Control', 'no-store');
      res.sendFile(path.join(directory(), found.owner, file), (error) => {
        if (error && !res.headersSent) res.status(404).end();
      });
    }),
  );
  router.get(
    '/me/portfolio',
    sqlProtect,
    roles(3),
    handle(async (req, res) => {
      await transaction((unit) => ensureProfile(unit, actor(req)));
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql((unit) => portfolioState(unit, actor(req)._id)),
      );
    }),
  );
  router.get(
    '/:id/portfolio',
    sqlProtect,
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql((unit) => publicPortfolio(unit, req.params.id)),
      ),
    ),
  );
  const receive = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024, files: 10, fields: 1, fieldSize: 300 * 1024, parts: 11 },
  }).array('images', 10);
  const upload = Router();
  upload.use(
    sqlProtect,
    roles(3),
    createRateLimit({
      limit: 20,
      windowMs: 60000,
      message: 'Bạn đang lưu quá nhanh. Vui lòng thử lại sau một phút.',
    }),
  );
  upload.use((req, res, next) => {
    if (!req.is('multipart/form-data')) {
      sendResponse(res, 400, false, 'Gửi nội dung bằng multipart/form-data.');
      return;
    }
    receive(req, res, (error) => {
      if (error) {
        sendResponse(
          res,
          (error as any).code === 'LIMIT_FILE_SIZE' ? 413 : 400,
          false,
          'Tối đa 10 ảnh mới mỗi lần lưu, 5 MB/ảnh.',
        );
        return;
      }
      next();
    });
  });
  const save = (submit: boolean) =>
    handle(async (req, res) => {
      let body: any;
      try {
        body = JSON.parse(req.body.content);
      } catch {
        throw new SqlProblem(400, 'Nội dung hồ sơ không hợp lệ.');
      }
      const expected = integer(body?.revision, 'Phiên bản hồ sơ'),
        user = actor(req),
        created: string[] = [];
      try {
        const images = (req.files as Express.Multer.File[]) || [];
        for (const file of images) {
          let buffer: Buffer;
          try {
            const image = sharp(file.buffer, { limitInputPixels: 24000000, animated: false });
            const meta = await image.metadata();
            if (!['jpeg', 'png', 'webp'].includes(meta.format || '') || (meta.pages || 1) > 1)
              throw new Error('Unsupported');
            buffer = await image
              .rotate()
              .resize({ width: 2000, height: 2000, fit: 'inside', withoutEnlargement: true })
              .webp({ quality: 82 })
              .toBuffer();
          } catch {
            throw new SqlProblem(400, 'Chỉ nhận ảnh JPEG, PNG, WebP tĩnh, tối đa 24 megapixel.');
          }
          const name = randomUUID() + '.webp';
          await mkdir(path.join(directory(), user._id), { recursive: true });
          await writeFile(path.join(directory(), user._id, name), buffer, { flag: 'wx' });
          created.push(mediaUrl(user._id, name));
        }
        const resolve = (url: any) => {
          if (typeof url === 'string' && url.startsWith('upload:')) {
            const index = Number(url.slice(7));
            if (!Number.isInteger(index) || !created[index])
              throw new SqlProblem(400, 'Ảnh upload không hợp lệ.');
            return created[index];
          }
          return url;
        };
        const input = body.content;
        if (!input || typeof input !== 'object')
          throw new SqlProblem(400, 'Nội dung hồ sơ không hợp lệ.');
        const payload = {
          ...input,
          portraitUrl: resolve(input.portraitUrl),
          coverUrl: resolve(input.coverUrl),
          portfolio: Array.isArray(input.portfolio)
            ? input.portfolio.map((image: any) => ({ ...image, url: resolve(image?.url) }))
            : input.portfolio,
        };
        await transaction(async (unit) => {
          const profile = await ensureProfile(unit, user);
          if (!profile.is_active || profile.role_id !== 3)
            throw new SqlProblem(403, 'Tài khoản thợ không hoạt động.');
          if (profile.revision !== expected)
            throw new SqlProblem(409, 'Hồ sơ đã thay đổi. Hãy tải lại.');
          if (
            submit &&
            (await unit.one(
              "SELECT id FROM photographer_profile_contents WHERE profile_id=? AND state='pending_review'",
              [profile.id],
            ))
          )
            throw new SqlProblem(409, 'Bạn đang có một bản chờ duyệt.');
          const concepts = await assignedConcepts(unit, profile.id),
            allowed = await allReferencedMedia(unit, profile.id);
          created.forEach((url) => allowed.add(url));
          const data = validateContent(payload, concepts, allowed);
          if (submit) publishable(data.content);
          const draft = await unit.one(
            "SELECT id,revision FROM photographer_profile_contents WHERE profile_id=? AND state='draft' FOR UPDATE",
            [profile.id],
          );
          const revision =
            draft?.revision ??
            Number(
              (await unit.one(
                'SELECT COALESCE(MAX(revision),-1)+1 AS revision FROM photographer_profile_contents WHERE profile_id=?',
                [profile.id],
              ))!.revision,
            );
          const row = {
            content: json(data.content),
            state: submit ? 'pending_review' : 'draft',
            submitted_by: submit ? user.sqlId : null,
            submitted_at: submit ? new Date() : null,
            updated_at: new Date(),
          };
          const id =
            draft?.id ||
            (await unit.insert('photographer_profile_contents', {
              profile_id: profile.id,
              revision,
              ...row,
              created_at: new Date(),
            }));
          if (draft) {
            await unit.update('photographer_profile_contents', 'id', id, row);
            await unit.execute('DELETE FROM photographer_portfolio_images WHERE content_id=?', [
              id,
            ]);
          }
          for (const [position, image] of data.images.entries())
            await unit.insert('photographer_portfolio_images', {
              content_id: id,
              concept_id: await unit.resolve('concepts', image.concept, ['concepts']),
              url: image.url,
              caption: image.caption,
              permitted: image.permitted,
              position,
            });
          await unit.update('photographer_profiles', 'id', profile.id, {
            revision: profile.revision + 1,
            updated_at: new Date(),
          });
        });
        await cleanupUploads(user._id, created);
        sendResponse(
          res,
          200,
          true,
          submit ? 'Đã gửi portfolio chờ quản trị viên duyệt.' : 'Đã lưu nháp.',
          await readSql((unit) => portfolioState(unit, user._id)),
        );
      } catch (error) {
        if (!(error instanceof SqlProblem && error.code === 'COMMIT_UNKNOWN'))
          await cleanupUploads(user._id, created);
        throw error;
      }
    });
  upload.put('/', save(false));
  upload.post('/submit', save(true));
  upload.post('/publish', save(true));
  router.use('/me/portfolio', upload);

  const loadPhotographerConcepts = async (unit: SqlUnit, rawId: string) => {
    const photographerSqlId = await unit.resolve('users', rawId, ['users']);
    const person = await unit.one('SELECT id,role_id FROM users WHERE id=? AND role_id=3', [
      photographerSqlId,
    ]);
    if (!person) throw new SqlProblem(404, 'Không tìm thấy tài khoản thợ chụp ảnh.');
    const profile = await unit.one('SELECT id FROM photographer_profiles WHERE photographer_id=?', [
      photographerSqlId,
    ]);
    const allConcepts = await unit.rows(
      'SELECT id,name,active FROM concepts WHERE deleted_at IS NULL ORDER BY active DESC,name,id',
    );
    const assignedRows = profile
      ? await unit.rows(
          'SELECT pc.concept_id FROM photographer_concepts pc JOIN concepts c ON c.id=pc.concept_id WHERE pc.profile_id=? AND c.deleted_at IS NULL',
          [profile.id],
        )
      : [];
    const assignedSet = new Set(assignedRows.map((r) => String(r.concept_id)));
    const concepts = await Promise.all(
      allConcepts.map(async (row) => ({
        _id: await unit.external('concepts', row.id, 'concepts'),
        name: row.name,
        active: !!row.active,
        assigned: assignedSet.has(String(row.id)),
      })),
    );
    return {
      photographer: await unit.external('users', photographerSqlId, 'users'),
      assignedConceptIds: concepts.filter((c) => c.assigned).map((c) => c._id),
      concepts: concepts.map(({ assigned: _assigned, ...rest }) => rest),
    };
  };

  router.get(
    '/:id/concepts',
    sqlProtect,
    roles(0, 1),
    handle(async (req, res) =>
      sendResponse(
        res,
        200,
        true,
        'OK',
        await readSql((unit) => loadPhotographerConcepts(unit, req.params.id)),
      ),
    ),
  );

  router.put(
    '/:id/concepts',
    sqlProtect,
    roles(0, 1),
    handle(async (req, res) => {
      const rawIds = req.body?.conceptIds;
      if (
        !Array.isArray(rawIds) ||
        rawIds.length > 100 ||
        rawIds.some((v) => typeof v !== 'string')
      )
        throw new SqlProblem(400, 'Danh sách concept phân công không hợp lệ.');
      const uniqueInputIds = [...new Set(rawIds.map((v) => v.trim()).filter(Boolean))];
      const data = await transaction(async (unit) => {
        await lockActor(unit, actor(req), [0, 1]);
        const photographerSqlId = await unit.resolve('users', req.params.id, ['users']);
        const person = await unit.one('SELECT id FROM users WHERE id=? AND role_id=3 FOR UPDATE', [
          photographerSqlId,
        ]);
        if (!person) throw new SqlProblem(404, 'Không tìm thấy tài khoản thợ chụp ảnh.');
        let profile = await unit.one(
          'SELECT id FROM photographer_profiles WHERE photographer_id=? FOR UPDATE',
          [photographerSqlId],
        );
        if (!profile) {
          const newId = await unit.insert('photographer_profiles', {
            photographer_id: photographerSqlId,
            published: false,
            created_at: new Date(),
            updated_at: new Date(),
          });
          profile = { id: newId };
        }
        const resolvedConceptIds: string[] = [];
        for (const extId of uniqueInputIds) {
          const sqlConceptId = await unit.resolve('concepts', extId, ['concepts']);
          const foundConcept = await unit.one(
            'SELECT id FROM concepts WHERE id=? AND deleted_at IS NULL',
            [sqlConceptId],
          );
          if (!foundConcept) throw new SqlProblem(400, 'Có concept không tồn tại hoặc đã bị xóa.');
          resolvedConceptIds.push(String(sqlConceptId));
        }
        await unit.execute('DELETE FROM photographer_concepts WHERE profile_id=?', [profile.id]);
        for (const conceptSqlId of [...new Set(resolvedConceptIds)]) {
          await unit.execute(
            'INSERT INTO photographer_concepts(profile_id,concept_id) VALUES (?,?)',
            [profile.id, conceptSqlId],
          );
        }
        return loadPhotographerConcepts(unit, req.params.id);
      }, true);
      sendResponse(res, 200, true, 'Đã cập nhật phân công concept cho thợ.', data);
    }),
  );

  router.get(
    '/portfolio-reviews',
    sqlProtect,
    roles(0, 1),
    handle(async (req, res) => {
      const page = integer(req.query.page ?? 1, 'Trang', 1, 100000),
        limit = integer(req.query.limit ?? 20, 'Số bản ghi', 1, 50),
        status = req.query.status ?? 'pending_review';
      if (!['pending_review', 'approved', 'rejected'].includes(String(status)))
        throw new SqlProblem(400, 'Trạng thái duyệt không hợp lệ.');
      const result = await readSql(async (unit) => {
        const photographer = req.query.photographer
          ? await unit.resolve('users', req.query.photographer, ['users'])
          : null;
        const rows = await unit.rows(
          'SELECT c.id,c.profile_id,c.revision,c.state,c.submitted_at,c.reviewed_at,c.review_note,p.photographer_id,u.name,u.username FROM photographer_profile_contents c JOIN photographer_profiles p ON p.id=c.profile_id JOIN users u ON u.id=p.photographer_id WHERE c.state=? AND (? IS NULL OR p.photographer_id=?) ORDER BY c.submitted_at,c.id LIMIT ? OFFSET ?',
          [status, photographer, photographer, limit, (page - 1) * limit],
        );
        const total = (await unit.one(
          'SELECT COUNT(*) AS total FROM photographer_profile_contents c JOIN photographer_profiles p ON p.id=c.profile_id WHERE c.state=? AND (? IS NULL OR p.photographer_id=?)',
          [status, photographer, photographer],
        ))!.total;
        return {
          rows: await Promise.all(
            rows.map(async (row) => ({
              _id: String(row.id),
              photographer: await unit.external('users', row.photographer_id, 'users'),
              name: row.name || row.username,
              revision: row.revision,
              state: row.state,
              submittedAt: row.submitted_at,
              reviewedAt: row.reviewed_at,
              reviewNote: row.review_note || '',
            })),
          ),
          total,
        };
      });
      sendResponse(res, 200, true, 'OK', result.rows, { total: result.total, page, limit });
    }),
  );
  router.get(
    '/portfolio-reviews/:id',
    sqlProtect,
    roles(0, 1),
    handle(async (req, res) => {
      const result = await readSql(async (unit) => {
        const content = await contentRow(
          unit,
          await unit.resolve('photographer_profile_contents', req.params.id),
        );
        if (!content) throw new SqlProblem(404, 'Không tìm thấy bản gửi.');
        const profile = await unit.one(
          'SELECT p.*,u.name,u.username FROM photographer_profiles p JOIN users u ON u.id=p.photographer_id WHERE p.id=?',
          [content.profile_id],
        );
        if (!profile) throw new SqlProblem(404, 'Không tìm thấy hồ sơ.');
        const concepts = await assignedConcepts(unit, profile.id);
        return {
          _id: String(content.id),
          photographer: await unit.external('users', profile.photographer_id, 'users'),
          name: profile.name || profile.username,
          concepts: concepts.map(({ sqlId: _id, ...value }) => value),
          content: content.content,
          revision: content.revision,
          state: content.state,
          submittedAt: content.submitted_at,
          reviewedAt: content.reviewed_at,
          reviewNote: content.review_note || '',
        };
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  for (const decision of ['approve', 'reject'] as const)
    router.post(
      `/portfolio-reviews/:id/${decision}`,
      sqlProtect,
      roles(0, 1),
      handle(async (req, res) => {
        const note = text(req.body.reviewNote ?? '', 1000, decision === 'reject');
        const owner = await transaction(async (unit) => {
          const id = await unit.resolve('photographer_profile_contents', req.params.id),
            initial = await unit.one(
              'SELECT profile_id FROM photographer_profile_contents WHERE id=?',
              [id],
            );
          if (!initial) throw new SqlProblem(404, 'Không tìm thấy bản gửi.');
          const owner = await unit.one(
            'SELECT photographer_id FROM photographer_profiles WHERE id=?',
            [initial.profile_id],
          );
          if (!owner) throw new SqlProblem(404, 'Không tìm thấy hồ sơ.');
          await lockActor(unit, actor(req), [0, 1], [owner.photographer_id]);
          const profile = await unit.one(
            'SELECT p.*,u.is_active,u.role_id FROM photographer_profiles p JOIN users u ON u.id=p.photographer_id WHERE p.id=? FOR UPDATE',
            [initial.profile_id],
          );
          const content = await contentRow(unit, id);
          if (!profile || !profile.is_active || profile.role_id !== 3)
            throw new SqlProblem(409, 'Tài khoản thợ không còn hoạt động.');
          if (
            !content ||
            content.state !== 'pending_review' ||
            content.revision !== integer(req.body.expectedRevision, 'Phiên bản nội dung')
          )
            throw new SqlProblem(409, 'Bản gửi đã được xử lý hoặc thay đổi.');
          if (decision === 'approve') {
            publishable(content.content);
          }
          await unit.update('photographer_profile_contents', 'id', id, {
            state: decision === 'approve' ? 'approved' : 'rejected',
            reviewed_by: actor(req).sqlId,
            reviewed_at: new Date(),
            review_note: note || null,
            updated_at: new Date(),
          });
          await unit.update('photographer_profiles', 'id', profile.id, {
            revision: profile.revision + 1,
            ...(decision === 'approve'
              ? { published: true, published_content_id: id, published_revision: content.revision }
              : {}),
            updated_at: new Date(),
          });
          return unit.external('users', profile.photographer_id, 'users');
        });
        sendResponse(
          res,
          200,
          true,
          decision === 'approve'
            ? 'Đã duyệt và công khai portfolio.'
            : 'Đã từ chối; bản công khai cũ được giữ nguyên.',
          await readSql((unit) => portfolioState(unit, owner)),
        );
      }),
    );
  return router;
}
