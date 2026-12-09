import { Router, type RequestHandler } from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';
import { readSql, transaction, SqlProblem, type SqlUnit } from './database';
import { actor, handle, roles, type SqlActor } from './http';
import { normalizeUsername, trimmedText } from '../utils/input';
import { sendResponse } from '../utils/response';
import { authRateLimit } from '../middleware/authRateLimit';
import { requireClientPortal } from '../middleware/featureFlags';
import { requestSqlEmailVerification } from './email';

type UserRow = {
  id: string;
  role_id: 0 | 1 | 3 | 6 | 7;
  username: string;
  name: string | null;
  email: string | null;
  password_hash: string;
  is_active: number;
  email_verified_at: Date | null;
  notification_read_at: Date | null;
  created_at: Date;
  updated_at: Date;
};
const publicColumns =
  'CAST(id AS CHAR) AS id,role_id,username,name,email,is_active,email_verified_at,notification_read_at,created_at,updated_at';
export const ACTIVE_ROLES = [0, 1, 3, 6, 7] as const;
export function oneRole(value: unknown): 0 | 1 | 3 | 6 | 7 {
  if (!Array.isArray(value) || value.length !== 1 || !ACTIVE_ROLES.includes(value[0]))
    throw new SqlProblem(400, 'Chọn đúng một vai trò hợp lệ cho tài khoản.');
  return value[0];
}
export function passwordInput(value: unknown): string {
  if (typeof value !== 'string' || value.length < 8 || Buffer.byteLength(value, 'utf8') > 72)
    throw new SqlProblem(400, 'Mật khẩu từ 8 ký tự và tối đa 72 byte.');
  return value;
}
export function normalizedEmail(value: unknown): string | null {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string') throw new SqlProblem(400, 'Nhập địa chỉ email hợp lệ.');
  const email = value.trim().toLowerCase();
  if (
    email.length > 254 ||
    !/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/.test(email) ||
    email.includes('..') ||
    email.startsWith('.') ||
    email.includes('.@')
  )
    throw new SqlProblem(400, 'Nhập địa chỉ email hợp lệ.');
  return email;
}
export async function userDto(
  unit: SqlUnit,
  row: UserRow,
): Promise<SqlActor & { createdAt: Date; updatedAt: Date }> {
  return {
    _id: await unit.external('users', String(row.id), 'users'),
    sqlId: String(row.id),
    username: row.username,
    name: row.name || undefined,
    roles: [row.role_id],
    isActive: !!row.is_active,
    email: row.email || undefined,
    emailVerifiedAt: row.email_verified_at || undefined,
    notificationReadAt: row.notification_read_at || undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
export const publicUser = (user: SqlActor) => {
  const { sqlId: _internal, ...result } = user;
  return result;
};
export async function loadUser(
  unit: SqlUnit,
  id: string,
  options: { lock?: boolean; password?: boolean } = {},
): Promise<UserRow | null> {
  const resolved = await unit.resolve('users', id, ['users']);
  return unit.one<UserRow>(
    `SELECT ${publicColumns}${options.password ? ',password_hash' : ''} FROM users WHERE id=?${options.lock ? ' FOR UPDATE' : ''}`,
    [resolved],
  );
}
export async function lockActor(
  unit: SqlUnit,
  current: SqlActor,
  allowed: readonly number[] = ACTIVE_ROLES,
  otherUsers: string[] = [],
): Promise<SqlActor> {
  const ids = [...new Set([current.sqlId, ...otherUsers])].sort((a, b) =>
    BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0,
  );
  let row: Record<string, any> | null = null;
  for (const id of ids) {
    const locked = await unit.one('SELECT id,role_id,is_active FROM users WHERE id=? FOR UPDATE', [
      id,
    ]);
    if (id === current.sqlId) row = locked;
  }
  if (!row || !row.is_active || !allowed.includes(row.role_id))
    throw new SqlProblem(403, 'Quyền tài khoản đã thay đổi. Vui lòng đăng nhập lại.');
  return { ...current, roles: [row.role_id] };
}
const signToken = (id: string) =>
  jwt.sign({ id }, process.env.JWT_SECRET as string, {
    expiresIn: (process.env.JWT_EXPIRES_IN || '7d') as jwt.SignOptions['expiresIn'],
  });
export async function authenticate(header?: string): Promise<SqlActor> {
  if (!header?.startsWith('Bearer ')) throw new SqlProblem(401, 'Not authenticated');
  try {
    const payload = jwt.verify(header.slice(7), process.env.JWT_SECRET as string);
    if (typeof payload === 'string' || typeof payload.id !== 'string')
      throw new SqlProblem(401, 'Phiên đăng nhập không hợp lệ.');
    const user = await readSql(async (unit) => {
      const row = await loadUser(unit, payload.id);
      if (!row || !row.is_active || !ACTIVE_ROLES.includes(row.role_id)) return null;
      return userDto(unit, row);
    });
    if (!user) throw new SqlProblem(401, 'Tài khoản không tồn tại hoặc không hoạt động.');
    return user;
  } catch (error) {
    if (
      error instanceof jwt.JsonWebTokenError ||
      error instanceof jwt.TokenExpiredError ||
      (error instanceof SqlProblem && [400, 401, 404].includes(error.status))
    )
      throw new SqlProblem(401, 'Invalid or expired token');
    throw error;
  }
}
export const sqlProtect: RequestHandler = (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  const token = req.headers.authorization;
  if (!token?.startsWith('Bearer ')) {
    res.status(401).json({ message: 'Not authenticated' });
    return;
  }
  authenticate(token)
    .then((user) => {
      (req as typeof req & { actor: SqlActor }).actor = user;
      next();
    })
    .catch((error) => {
      if (error instanceof SqlProblem && error.status === 401) {
        res.status(401).json({ message: 'Invalid or expired token' });
        return;
      }
      next(error);
    });
};

export function accountsRoutes() {
  const auth = Router();
  auth.post(
    '/register',
    requireClientPortal,
    authRateLimit,
    handle(async (req, res) => {
      const username = normalizeUsername(req.body.username),
        name = trimmedText(req.body.name, 100);
      if (!username) throw new SqlProblem(400, 'Tên đăng nhập gồm 3–40 chữ, số hoặc ._-.');
      if (!name)
        throw new SqlProblem(
          400,
          'Họ tên phải có từ 1 đến 100 ký tự và không chỉ gồm khoảng trắng.',
        );
      const hash = await bcrypt.hash(passwordInput(req.body.password), 12),
        email = normalizedEmail(req.body.email);
      await transaction((unit) =>
        unit.insert('users', {
          username,
          name,
          password_hash: hash,
          email,
          role_id: 6,
          is_active: 1,
          created_at: new Date(),
          updated_at: new Date(),
        }),
      );
      sendResponse(res, 201, true, 'Đăng ký thành công. Bạn có thể đăng nhập ngay.');
    }),
  );
  auth.post(
    '/login',
    authRateLimit,
    handle(async (req, res) => {
      const username = normalizeUsername(req.body.username);
      if (
        !username ||
        typeof req.body.password !== 'string' ||
        Buffer.byteLength(req.body.password, 'utf8') > 72
      )
        throw new SqlProblem(401, 'Invalid credentials');
      const found = await readSql(async (unit) => {
        const row = await unit.one<UserRow>(
          `SELECT ${publicColumns},password_hash FROM users WHERE username=?`,
          [username],
        );
        if (
          !row ||
          !row.is_active ||
          !ACTIVE_ROLES.includes(row.role_id) ||
          !(await bcrypt.compare(req.body.password, row.password_hash))
        )
          return null;
        return userDto(unit, row);
      });
      if (!found) throw new SqlProblem(401, 'Invalid credentials');
      sendResponse(res, 200, true, 'Login successful', {
        token: signToken(found._id),
        user: publicUser(found),
      });
    }),
  );
  auth.get(
    '/me',
    sqlProtect,
    handle(async (req, res) =>
      sendResponse(res, 200, true, 'OK', { user: publicUser(actor(req)) }),
    ),
  );
  auth.post(
    '/refresh',
    sqlProtect,
    handle(async (req, res) => {
      const user = actor(req);
      sendResponse(res, 200, true, 'OK', { token: signToken(user._id), user: publicUser(user) });
    }),
  );
  auth.patch(
    '/change-password',
    sqlProtect,
    handle(async (req, res) => {
      const next = passwordInput(req.body.newPassword);
      if (typeof req.body.currentPassword !== 'string')
        throw new SqlProblem(400, 'Nhập mật khẩu hiện tại.');
      await transaction(async (unit) => {
        const row = await loadUser(unit, actor(req)._id, { lock: true, password: true });
        if (
          !row ||
          !row.is_active ||
          !(await bcrypt.compare(req.body.currentPassword, row.password_hash))
        )
          throw new SqlProblem(400, 'Mật khẩu hiện tại không đúng');
        await unit.update('users', 'id', row.id, {
          password_hash: await bcrypt.hash(next, 12),
          updated_at: new Date(),
        });
      });
      sendResponse(res, 200, true, 'Đổi mật khẩu thành công');
    }),
  );
  auth.patch(
    '/profile',
    sqlProtect,
    handle(async (req, res) => {
      const name = trimmedText(req.body.name, 100);
      if (!name) throw new SqlProblem(400, 'Họ tên phải có từ 1 đến 100 ký tự');
      const user = await transaction(async (unit) => {
        await lockActor(unit, actor(req));
        await unit.update('users', 'id', actor(req).sqlId, { name, updated_at: new Date() });
        return userDto(unit, (await loadUser(unit, actor(req)._id))!);
      });
      sendResponse(res, 200, true, 'Cập nhật thành công', publicUser(user));
    }),
  );
  auth.post(
    '/email/request',
    requireClientPortal,
    sqlProtect,
    roles(6),
    authRateLimit,
    handle(async (req, res) => {
      const result = await transaction((unit) =>
        requestSqlEmailVerification(unit, actor(req).sqlId, req.body.email),
      );
      sendResponse(res, 202, true, 'Đã tiếp nhận yêu cầu xác minh email.', result);
    }),
  );
  auth.post(
    '/email/confirm',
    requireClientPortal,
    sqlProtect,
    roles(6),
    authRateLimit,
    handle(async (req, res) => {
      if (typeof req.body.token !== 'string' || !/^[a-f0-9]{64}$/.test(req.body.token))
        throw new SqlProblem(400, 'Đường dẫn xác minh không hợp lệ.');
      const user = await transaction(async (unit) => {
        const changed = await unit.execute(
          'UPDATE users SET email_verified_at=UTC_TIMESTAMP(3),verification_token_hash=NULL,updated_at=UTC_TIMESTAMP(3) WHERE id=? AND is_active=1 AND verification_token_hash=? AND verification_expires_at>UTC_TIMESTAMP(3)',
          [actor(req).sqlId, createHash('sha256').update(req.body.token).digest('hex')],
        );
        if (!changed)
          throw new SqlProblem(
            400,
            'Đường dẫn đã hết hạn, đã sử dụng hoặc không thuộc tài khoản đang đăng nhập.',
          );
        return userDto(unit, (await loadUser(unit, actor(req)._id))!);
      });
      sendResponse(res, 200, true, 'Đã xác minh email nhận thông báo.', {
        email: user.email,
        emailVerifiedAt: user.emailVerifiedAt,
      });
    }),
  );

  const users = Router();
  users.use(sqlProtect);
  const list = (filter: string, values: unknown[] = []) =>
    handle(async (_req, res) => {
      const rows = await readSql(async (unit) =>
        Promise.all(
          (
            await unit.rows<UserRow>(
              `SELECT ${publicColumns} FROM users ${filter} ORDER BY username,id`,
              values,
            )
          ).map(async (row) => publicUser(await userDto(unit, row))),
        ),
      );
      sendResponse(res, 200, true, 'OK', rows);
    });
  users.get('/photographers', roles(0, 1, 3, 7), list('WHERE role_id=3 AND is_active=1'));
  users.get(
    '/photographers/manage',
    roles(0, 1),
    handle(async (_req, res) => {
      const day = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10);
      const result = await readSql(async (unit) => {
        const people = await unit.rows<UserRow>(
          `SELECT ${publicColumns} FROM users WHERE role_id=3 ORDER BY is_active DESC,name,username,id`,
        );
        const stats = await unit.rows<{
          user_id: string;
          total: number;
          upcoming: number;
          completed: number;
        }>(
          "SELECT sc.user_id,COUNT(DISTINCT s.id) AS total,COUNT(DISTINCT CASE WHEN s.status<>'completed' AND s.shoot_date>=? THEN s.id END) AS upcoming,COUNT(DISTINCT CASE WHEN s.status='completed' THEN s.id END) AS completed FROM schedule_crew sc JOIN schedules s ON s.id=sc.schedule_id WHERE s.status<>'cancelled' GROUP BY sc.user_id",
          [day],
        );
        const pendingReviews = await unit.rows<{ photographer_id: string }>(
          "SELECT DISTINCT CAST(p.photographer_id AS CHAR) AS photographer_id FROM photographer_profiles p JOIN photographer_profile_contents c ON c.profile_id=p.id WHERE c.state='pending_review'",
        );
        const pendingSet = new Set(pendingReviews.map((row) => String(row.photographer_id)));
        const byId = new Map(stats.map((row) => [String(row.user_id), row]));
        return Promise.all(
          people.map(async (person) => {
            const value = byId.get(String(person.id));
            return {
              ...publicUser(await userDto(unit, person)),
              portfolioPendingReview: pendingSet.has(String(person.id)),
              scheduleStats: {
                total: Number(value?.total || 0),
                upcoming: Number(value?.upcoming || 0),
                completed: Number(value?.completed || 0),
              },
            };
          }),
        );
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  users.get('/coordinators', roles(0, 1, 7), list('WHERE role_id IN (0,1,7) AND is_active=1'));
  users.use(roles(0, 1));
  users.get('/', list(''));
  users.get(
    '/:id',
    handle(async (req, res) => {
      const user = await readSql(async (unit) => {
        const row = await loadUser(unit, req.params.id);
        if (!row) throw new SqlProblem(404, 'Not found');
        return publicUser(await userDto(unit, row));
      });
      sendResponse(res, 200, true, 'OK', user);
    }),
  );
  const save = (editing: boolean) =>
    handle(async (req, res) => {
      const username = normalizeUsername(req.body.username),
        name = trimmedText(req.body.name ?? '', 100, false),
        role = oneRole(req.body.roles);
      if (!username || name === null || typeof (req.body.isActive ?? true) !== 'boolean')
        throw new SqlProblem(400, 'Thông tin tài khoản hoặc vai trò không hợp lệ');
      const hash =
        req.body.password !== undefined && req.body.password !== ''
          ? await bcrypt.hash(passwordInput(req.body.password), 12)
          : undefined;
      if (!editing && !hash) throw new SqlProblem(400, 'Nhập mật khẩu cho tài khoản mới.');
      const user = await transaction(async (unit) => {
        const targetId = editing ? await unit.resolve('users', req.params.id, ['users']) : null;
        const current = await lockActor(unit, actor(req), [0, 1], targetId ? [targetId] : []);
        if (role === 0 && !current.roles.includes(0))
          throw new SqlProblem(403, 'Chỉ Superadmin mới có thể cấp vai trò Superadmin');
        const row = targetId ? await loadUser(unit, targetId) : null;
        if (editing && !row) throw new SqlProblem(404, 'Not found');
        if (row?.role_id === 0 && !current.roles.includes(0))
          throw new SqlProblem(403, 'Bạn không có quyền sửa tài khoản Superadmin');
        const values = {
          username,
          name: name || null,
          role_id: role,
          is_active: req.body.isActive ?? true,
          password_hash: hash,
          updated_at: new Date(),
        };
        const id = row?.id || (await unit.insert('users', { ...values, created_at: new Date() }));
        if (row) await unit.update('users', 'id', id, values);
        return publicUser(await userDto(unit, (await loadUser(unit, id))!));
      });
      sendResponse(
        res,
        editing ? 200 : 201,
        true,
        editing ? 'Cập nhật thành công' : 'Tạo người dùng thành công',
        user,
      );
    });
  users.post('/', save(false));
  users.put('/:id', save(true));
  users.delete(
    '/:id',
    handle(async (req, res) => {
      await transaction(async (unit) => {
        const target = await unit.resolve('users', req.params.id, ['users']);
        const current = await lockActor(unit, actor(req), [0, 1], [target]);
        const row = await loadUser(unit, target);
        if (!row) throw new SqlProblem(404, 'Not found');
        if (row.id === actor(req).sqlId)
          throw new SqlProblem(409, 'Không thể xoá tài khoản đang đăng nhập');
        if (row.role_id === 0 && !current.roles.includes(0))
          throw new SqlProblem(403, 'Bạn không có quyền xoá tài khoản Superadmin');
        await unit.execute('DELETE FROM users WHERE id=?', [row.id]);
      });
      sendResponse(res, 200, true, 'Đã xóa người dùng');
    }),
  );
  const roleRouter = Router();
  roleRouter.get(
    '/',
    sqlProtect,
    roles(0, 1),
    handle(async (_req, res) => {
      const rows = await readSql((unit) =>
        unit.rows('SELECT id AS _id,name,description FROM roles ORDER BY id'),
      );
      sendResponse(res, 200, true, 'OK', rows);
    }),
  );
  const retiredRequests = Router();
  retiredRequests.use((_req, res) =>
    sendResponse(res, 410, false, 'Tài khoản thợ do quản trị viên tạo trực tiếp.'),
  );
  return { auth, users, roles: roleRouter, accountRequests: retiredRequests };
}
