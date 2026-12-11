import { Router } from 'express';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { randomUUID, createHash } from 'node:crypto';
import {
  SqlProblem,
  sqlIdentity,
  readSql,
  transaction,
  json,
  readJson,
  integer,
  type SqlUnit,
} from './database';
import { sqlProtect, lockActor, loadUser, userDto } from './accounts';
import { actor, handle, roles, type SqlActor } from './http';
import { albumAccess, type AlbumService } from './albumStore';
import { executeAlbumCommand } from './albums';
import { listDriveFolders, parseDriveFolder } from './albumTransport';
import { commandKey } from './commands';
import { text } from './catalog';
import { sendResponse } from '../utils/response';

export function sqlJobConfig() {
  const mode = process.env.BACKGROUND_JOBS_MODE || 'legacy';
  if (!['legacy', 'bullmq'].includes(mode)) throw new Error('Invalid BACKGROUND_JOBS_MODE');
  const namespace = 'studio:mysql:' + sqlIdentity().fingerprint;
  if (mode === 'legacy') return { mode: 'legacy' as const, namespace };
  let redis: URL;
  try {
    redis = new URL(process.env.REDIS_URL || '');
  } catch {
    throw new Error('MySQL jobs require Redis configuration');
  }
  if (
    !['redis:', 'rediss:'].includes(redis.protocol) ||
    redis.search ||
    redis.hash ||
    (redis.pathname && !/^\/\d{1,2}$/.test(redis.pathname)) ||
    (process.env.NODE_ENV !== 'production' &&
      !['localhost', '127.0.0.1', '[::1]'].includes(redis.hostname))
  )
    throw new Error('Invalid local Redis configuration');
  return { mode: 'bullmq' as const, namespace, url: redis.toString() };
}
let workerInstance: string | undefined;
export const setSqlWorkerInstance = (value: string | undefined) => {
  workerInstance = value;
};
export async function assertSqlRuntime(unit?: SqlUnit) {
  const check = async (u: SqlUnit) => {
    const config = sqlJobConfig(),
      row = await u.one('SELECT * FROM job_runtime WHERE id=?' + (unit ? ' FOR UPDATE' : ''), [
        'background-jobs',
      ]);
    if (!row || row.mode !== config.mode || row.namespace !== config.namespace)
      throw new SqlProblem(503, 'API và worker chưa cùng chế độ/database MySQL.');
    if (workerInstance && row.worker_id !== workerInstance)
      throw new SqlProblem(503, 'Worker đã mất quyền xử lý.', 'WORKER_FENCED');
    return row;
  };
  return unit ? check(unit) : readSql(check);
}
export async function initializeSqlRuntime() {
  const config = sqlJobConfig();
  await transaction(async (unit) => {
    await unit.execute(
      'INSERT IGNORE INTO job_runtime (id,mode,namespace,updated_at) VALUES (?,?,?,UTC_TIMESTAMP(3))',
      ['background-jobs', config.mode, config.namespace],
    );
    await assertSqlRuntime(unit);
  });
}
export function sqlRedis(worker = false) {
  const config = sqlJobConfig();
  if (config.mode !== 'bullmq') throw new Error('BullMQ is disabled');
  const connection = new Redis(config.url, {
    maxRetriesPerRequest: worker ? null : 1,
    enableOfflineQueue: worker,
    connectTimeout: 2000,
    commandTimeout: worker ? undefined : 3000,
    retryStrategy: (n) => Math.min(250 * n, 3000),
  });
  connection.on('error', () => console.error('[MySQL jobs] Redis unavailable'));
  return connection;
}
const queues = new Map<string, Queue>();
let connection: Redis | undefined;
export function sqlQueue(name: 'album-sync' | 'maintenance' | 'email') {
  const config = sqlJobConfig();
  if (config.mode !== 'bullmq') throw new Error('BullMQ is disabled');
  if (!queues.has(name)) {
    connection ||= sqlRedis();
    const queue = new Queue(name, {
      connection,
      prefix: config.namespace,
      defaultJobOptions: {
        attempts: 5,
        backoff: { type: 'exponential', delay: 10000 },
        removeOnComplete: { age: 86400, count: 1000 },
        removeOnFail: { age: 604800, count: 2000 },
      },
    });
    queue.on('error', () => console.error('[MySQL jobs] Queue unavailable'));
    queues.set(name, queue);
  }
  return queues.get(name)!;
}
export async function closeSqlQueues() {
  await Promise.allSettled([...queues.values()].map((queue) => queue.close()));
  queues.clear();
  connection?.disconnect();
  connection = undefined;
}
async function operationAccess(
  unit: SqlUnit,
  service: AlbumService,
  id: string,
  user: SqlActor,
  write = false,
) {
  const access = await albumAccess(unit, service, id, user, write);
  if (!access.staff || !user.roles.some((role) => [0, 1, 3].includes(role)))
    throw new SqlProblem(404, 'Không tìm thấy tác vụ đồng bộ.');
  if (service === 'concept' && !['shot', 'completed'].includes(access.order.status))
    throw new SqlProblem(409, 'Buổi chụp chưa hoàn tất.');
  return access;
}
async function operationDto(unit: SqlUnit, row: Record<string, any>) {
  const order = await unit.one('SELECT service_type FROM orders WHERE id=?', [row.order_id]);
  return {
    id: await unit.external('background_operations', row.id, 'backgroundoperations'),
    service: order!.service_type,
    orderId: await unit.external(
      'orders',
      row.order_id,
      order!.service_type === 'yearbook' ? 'bookings' : 'conceptorders',
    ),
    status: row.status,
    message: row.message || '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
  };
}
export async function submitSqlAlbumOperation(
  service: AlbumService,
  id: string,
  user: SqlActor,
  command: string,
  input: any,
  key: string,
) {
  commandKey(key);
  const config = sqlJobConfig();
  if (config.mode !== 'bullmq') throw new SqlProblem(409, 'Xử lý nền chưa được bật.');
  if (
    !['configure', 'sync', 'delivery-sync'].includes(command) ||
    (service === 'concept' && command !== 'sync') ||
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !['expectedVersion', 'title', 'limit', 'folders'].includes(k))
  )
    throw new SqlProblem(400, 'Thao tác đồng bộ không hợp lệ.');
  const payload: Record<string, any> = {
    expectedVersion: integer(input.expectedVersion, 'Phiên bản', 0),
  };
  if (input.title !== undefined) payload.title = text(input.title, 160);
  if (command === 'configure') {
    payload.title = text(input.title, 160);
    payload.limit = integer(input.limit, 'Giới hạn chọn', 0, 10000);
  }
  if (service === 'concept' || command !== 'sync') {
    if (!Array.isArray(input.folders) || !input.folders.length || input.folders.length > 10)
      throw new SqlProblem(400, 'Thêm từ 1 đến 10 thư mục.');
    const parsed = input.folders.map(parseDriveFolder);
    if (new Set(parsed.map((folder: any) => folder.id)).size !== parsed.length)
      throw new SqlProblem(400, 'Thư mục bị trùng.');
    payload.folders = input.folders.map((folder: string) => folder.trim());
  }
  return transaction(async (unit) => {
    await assertSqlRuntime(unit);
    const fresh = await lockActor(unit, user, [0, 1, 3]),
      access = await operationAccess(unit, service, id, fresh, true);
    const external = await unit.external(
      'orders',
      access.orderId,
      service === 'yearbook' ? 'bookings' : 'conceptorders',
    );
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([service, external, command, payload]))
      .digest('hex');
    const previous = await unit.one(
      'SELECT * FROM background_operations WHERE actor_id=? AND command_key=? FOR UPDATE',
      [fresh.sqlId, key],
    );
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new SqlProblem(409, 'Mã gửi đã dùng cho nội dung khác.');
      return operationDto(unit, previous);
    }
    const album = await unit.one('SELECT version FROM albums WHERE order_id=? FOR UPDATE', [
      access.orderId,
    ]);
    if ((album?.version || 0) !== payload.expectedVersion)
      throw new SqlProblem(409, 'Album đã thay đổi. Tải lại trước khi đồng bộ.');
    if (
      await unit.one('SELECT id FROM background_operations WHERE order_id=? AND active=1', [
        access.orderId,
      ])
    )
      throw new SqlProblem(409, 'Album đang có yêu cầu đồng bộ khác.');
    const now = new Date(),
      row = {
        order_id: access.orderId,
        actor_id: fresh.sqlId,
        command_key: key,
        fingerprint,
        command,
        payload: json(payload),
        namespace: config.namespace,
        status: 'pending',
        attempts: 0,
        active: true,
        next_attempt_at: now,
        created_at: now,
        updated_at: now,
      };
    const operationId = await unit.insert('background_operations', row);
    return operationDto(unit, { id: operationId, ...row });
  }, true);
}
export function queuedAlbumRoutes(service: AlbumService) {
  const router = Router({ mergeParams: true });
  router.use(sqlProtect);
  router.post('/:operation', (req, res, next) => {
    if (
      sqlJobConfig().mode !== 'bullmq' ||
      !['configure', 'sync', 'delivery-sync'].includes(req.params.operation) ||
      (service === 'concept' && req.params.operation !== 'sync')
    )
      return next();
    return handle(async (req, res) => {
      const result = await submitSqlAlbumOperation(
        service,
        req.params.id,
        actor(req),
        req.params.operation,
        req.body,
        req.get('Idempotency-Key') || '',
      );
      sendResponse(res, 202, true, 'Đã nhận yêu cầu đồng bộ.', { backgroundOperation: result });
    })(req, res, next);
  });
  return router;
}
export async function dispatchSqlOperations() {
  await assertSqlRuntime();
  const config = sqlJobConfig();
  if (config.mode !== 'bullmq' || process.env.MYSQL_MAINTENANCE_MODE === 'true') return;
  const rows = await readSql((unit) =>
    unit.rows(
      "SELECT id,status,lease_token FROM background_operations WHERE namespace=? AND active=1 AND ((status='pending' AND next_attempt_at<=UTC_TIMESTAMP(3)) OR (status='running' AND locked_until<=UTC_TIMESTAMP(3))) ORDER BY next_attempt_at,id LIMIT 100",
      [config.namespace],
    ),
  );
  const queue = sqlQueue('album-sync');
  for (const row of rows) {
    const jobId = 'mysql-album-' + row.id,
      existing = await queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state === 'failed') {
        await transaction((unit) =>
          unit.execute(
            "UPDATE background_operations SET status='failed',active=0,message=?,completed_at=UTC_TIMESTAMP(3),lease_token=NULL,locked_until=NULL,updated_at=UTC_TIMESTAMP(3) WHERE id=? AND status=? AND lease_token<=>?",
            [
              'Tác vụ đã dừng sau nhiều lần lỗi. Vui lòng gửi yêu cầu mới.',
              row.id,
              row.status,
              row.lease_token,
            ],
          ),
        );
        continue;
      }
      if (!['completed', 'unknown'].includes(state)) continue;
      await existing.remove();
    }
    await queue.add(
      'album-sync',
      { schemaVersion: 2, namespace: config.namespace, operationId: String(row.id) },
      { jobId },
    );
  }
}
export async function executeSqlAlbumOperation(
  value: string,
  suppliedSource?: Awaited<ReturnType<typeof listDriveFolders>>,
) {
  await assertSqlRuntime();
  if (process.env.MYSQL_MAINTENANCE_MODE === 'true') return 'idle';
  const token = randomUUID(),
    config = sqlJobConfig();
  const row = await transaction<Record<string, any> | null>(async (unit) => {
    const id = await unit.resolve('background_operations', value, ['backgroundoperations']);
    const current = await unit.one(
      "SELECT b.*,o.service_type FROM background_operations b JOIN orders o ON o.id=b.order_id WHERE b.id=? AND b.namespace=? AND b.active=1 AND ((b.status='pending' AND b.next_attempt_at<=UTC_TIMESTAMP(3)) OR (b.status='running' AND b.locked_until<=UTC_TIMESTAMP(3))) FOR UPDATE",
      [id, config.namespace],
    );
    if (!current) return null;
    await unit.update('background_operations', 'id', id, {
      status: 'running',
      lease_token: token,
      locked_until: new Date(Date.now() + 120000),
      attempts: current.attempts + 1,
      updated_at: new Date(),
    });
    return { ...current, id, attempts: current.attempts + 1 };
  });
  if (!row) return 'idle';
  const timer = setInterval(
    () =>
      void transaction((unit) =>
        unit.execute(
          "UPDATE background_operations SET locked_until=DATE_ADD(UTC_TIMESTAMP(3),INTERVAL 120 SECOND) WHERE id=? AND lease_token=? AND status='running' AND locked_until>UTC_TIMESTAMP(3)",
          [row.id, token],
        ),
      ).catch(() => console.error('[MySQL jobs] Lease renewal unavailable')),
    30000,
  );
  timer.unref();
  try {
    if (row.attempts > 5)
      throw new SqlProblem(409, 'Tác vụ đã vượt số lần thử. Vui lòng gửi yêu cầu mới.');
    const user = await readSql(async (unit) => {
      const source = await loadUser(unit, String(row.actor_id));
      if (!source?.is_active) throw new SqlProblem(403, 'Tài khoản không còn hoạt động.');
      return userDto(unit, source);
    });
    const payload = readJson<Record<string, any>>(row.payload, {});
    let source = suppliedSource;
    await readSql((unit) => operationAccess(unit, row.service_type, String(row.order_id), user));
    if (!source) {
      let folders = payload.folders;
      if (!folders) {
        folders = await readSql(async (unit) => {
          const album = await unit.one('SELECT id FROM albums WHERE order_id=?', [row.order_id]);
          if (!album) throw new SqlProblem(404, 'Chưa có album để đồng bộ.');
          return (
            await unit.rows(
              'SELECT drive_folder_id,resource_key FROM album_folders WHERE album_id=? ORDER BY position',
              [album.id],
            )
          ).map(
            (folder) =>
              `https://drive.google.com/drive/folders/${folder.drive_folder_id}${folder.resource_key ? '?resourcekey=' + encodeURIComponent(folder.resource_key) : ''}`,
          );
        });
      }
      source = await listDriveFolders(folders);
    }
    await executeAlbumCommand(
      row.service_type,
      String(row.order_id),
      user,
      row.command,
      payload,
      row.command_key,
      source,
      async (unit) => {
        await assertSqlRuntime(unit);
        if (
          process.env.MYSQL_MAINTENANCE_MODE === 'true' ||
          !(await unit.execute(
            "UPDATE background_operations SET status='succeeded',active=0,message=?,completed_at=UTC_TIMESTAMP(3),updated_at=UTC_TIMESTAMP(3),lease_token=NULL,locked_until=NULL WHERE id=? AND namespace=? AND status='running' AND lease_token=? AND locked_until>UTC_TIMESTAMP(3)",
            ['Đã đồng bộ ảnh.', row.id, config.namespace, token],
          ))
        )
          throw new SqlProblem(409, 'Tác vụ đã mất quyền xử lý.');
      },
    );
    return 'done';
  } catch (error) {
    if (error instanceof SqlProblem && error.code === 'COMMIT_UNKNOWN') throw error;
    const terminal = (error instanceof SqlProblem && error.status < 500) || row.attempts >= 5;
    await transaction((unit) =>
      unit.execute(
        "UPDATE background_operations SET status=?,active=?,message=?,next_attempt_at=?,lease_token=NULL,locked_until=NULL,completed_at=?,updated_at=UTC_TIMESTAMP(3) WHERE id=? AND lease_token=? AND status='running'",
        [
          terminal ? 'failed' : 'pending',
          !terminal,
          error instanceof SqlProblem ? error.message : 'Chưa thể đồng bộ. Tác vụ sẽ tự thử lại.',
          new Date(Date.now() + Math.min(600000, 10000 * 2 ** row.attempts)),
          terminal ? new Date() : null,
          row.id,
          token,
        ],
      ),
    );
    if (!terminal) throw new Error('SQL album operation will retry');
    return 'done';
  } finally {
    clearInterval(timer);
  }
}
export function backgroundRoutes() {
  const router = Router();
  router.use(sqlProtect);
  router.get(
    '/operations/latest',
    handle(async (req, res) => {
      const service = String(req.query.service);
      if (!['yearbook', 'concept'].includes(service))
        throw new SqlProblem(400, 'Dịch vụ không hợp lệ.');
      const result = await readSql(async (unit) => {
        const access = await operationAccess(
            unit,
            service as AlbumService,
            String(req.query.orderId || ''),
            actor(req),
          ),
          row = await unit.one(
            'SELECT * FROM background_operations WHERE order_id=? ORDER BY created_at DESC,id DESC LIMIT 1',
            [access.orderId],
          );
        return row ? operationDto(unit, row) : null;
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  router.get(
    '/operations/:id',
    handle(async (req, res) => {
      const result = await readSql(async (unit) => {
        const id = await unit.resolve('background_operations', req.params.id, [
            'backgroundoperations',
          ]),
          row = await unit.one(
            'SELECT b.*,o.service_type FROM background_operations b JOIN orders o ON o.id=b.order_id WHERE b.id=?',
            [id],
          );
        if (!row) throw new SqlProblem(404, 'Không tìm thấy tác vụ.');
        await operationAccess(unit, row.service_type, String(row.order_id), actor(req));
        return operationDto(unit, row);
      });
      sendResponse(res, 200, true, 'OK', result);
    }),
  );
  router.get(
    '/health',
    roles(0, 1),
    handle(async (_req, res) => {
      const runtime = await assertSqlRuntime(),
        config = sqlJobConfig(),
        counts = [];
      if (config.mode === 'bullmq')
        for (const name of ['email', 'maintenance', 'album-sync'] as const)
          counts.push({
            name,
            counts: await sqlQueue(name).getJobCounts('waiting', 'active', 'delayed', 'failed'),
          });
      sendResponse(res, 200, true, 'OK', {
        mode: config.mode,
        workerSeenAt: runtime.worker_heartbeat_at,
        queues: counts,
      });
    }),
  );
  return router;
}
