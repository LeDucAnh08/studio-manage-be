import { createHash } from 'node:crypto';
import mysql, { type Pool, type PoolConnection, type RowDataPacket } from 'mysql2/promise';

export class SqlProblem extends Error {
  constructor(
    public status: number,
    message: string,
    public code?: string,
  ) {
    super(message);
    this.name = 'SqlProblem';
  }
}

export const databaseEngine = () => {
  const engine = process.env.DB_ENGINE || 'mongo';
  if (engine !== 'mongo' && engine !== 'mysql') throw new Error('DB_ENGINE must be mongo or mysql');
  return engine;
};
export const identifier = (value: string): string => {
  if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(value)) throw new Error('Invalid SQL identifier');
  return '`' + value + '`';
};
export const json = (value: unknown) =>
  value === undefined || value === null ? null : JSON.stringify(value);
export const readJson = <T>(value: T | string | null, fallback: T): T =>
  value === null || value === undefined
    ? fallback
    : typeof value === 'string'
      ? JSON.parse(value)
      : value;
export function integer(
  value: unknown,
  label = 'Giá trị',
  min = 0,
  max = Number.MAX_SAFE_INTEGER,
): number {
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    // DECIMAL and SUM results retain their scale even when mathematically integral.
    (typeof value === 'string' && !/^-?\d+(?:\.0+)?$/.test(value))
  )
    throw new SqlProblem(400, `${label} phải là số nguyên.`);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
    throw new SqlProblem(400, `${label} nằm ngoài giới hạn cho phép.`);
  return parsed;
}
export function entityId(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !(/^[a-f0-9]{24}$/i.test(value) || /^[1-9]\d{0,19}$/.test(value))
  )
    throw new SqlProblem(400, 'Mã không hợp lệ.');
  if (value.length <= 20 && BigInt(value) > 18446744073709551615n)
    throw new SqlProblem(400, 'Mã nằm ngoài giới hạn cho phép.');
  return value.length === 24 ? value.toLowerCase() : value;
}
function sqlValues(values: unknown[]) {
  return values.map((value) => {
    if (typeof value === 'bigint') return value.toString();
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'boolean' ||
      Buffer.isBuffer(value)
    )
      return value;
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (value instanceof Date && Number.isFinite(+value)) return value;
    throw new Error('SQL values must be finite scalar values; serialize JSON explicitly');
  });
}

export async function sqlCommand<T>(
  connection: PoolConnection,
  work: () => Promise<T>,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          connection.destroy();
          reject(
            new SqlProblem(503, 'Kết nối database bị gián đoạn. Vui lòng thử lại.', 'SQL_TIMEOUT'),
          );
        }, 30000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export class SqlUnit {
  constructor(readonly connection: PoolConnection) {}
  async rows<T extends object = Record<string, any>>(
    statement: string,
    values: unknown[] = [],
  ): Promise<T[]> {
    const [rows] = await sqlCommand(this.connection, () =>
      this.connection.execute<RowDataPacket[]>(statement, sqlValues(values)),
    );
    return rows as T[];
  }
  async one<T extends object = Record<string, any>>(
    statement: string,
    values: unknown[] = [],
  ): Promise<T | null> {
    return (await this.rows<T>(statement, values))[0] || null;
  }
  async execute(statement: string, values: unknown[] = []): Promise<number> {
    const [result] = await sqlCommand(this.connection, () =>
      this.connection.execute<mysql.ResultSetHeader>(statement, sqlValues(values)),
    );
    return result.affectedRows;
  }
  async insert(table: string, row: Record<string, unknown>): Promise<string> {
    const fields = Object.keys(row).filter((key) => row[key] !== undefined);
    if (!fields.length) throw new Error('Empty SQL insert');
    await this.execute(
      `INSERT INTO ${identifier(table)} (${fields.map(identifier).join(',')}) VALUES (${fields.map(() => '?').join(',')})`,
      fields.map((key) => row[key]),
    );
    const result = await this.one<{ id: string }>('SELECT CAST(LAST_INSERT_ID() AS CHAR) AS id');
    if (!result || result.id === '0') throw new Error('Insert did not produce an identity');
    return result.id;
  }
  async update(
    table: string,
    key: string,
    value: string,
    row: Record<string, unknown>,
  ): Promise<number> {
    const fields = Object.keys(row).filter((name) => row[name] !== undefined);
    if (!fields.length) return 0;
    return this.execute(
      `UPDATE ${identifier(table)} SET ${fields.map((name) => `${identifier(name)}=?`).join(',')} WHERE ${identifier(key)}=?`,
      [...fields.map((name) => row[name]), value],
    );
  }
  async resolve(table: string, value: unknown, collections: string[] = []): Promise<string> {
    const external = entityId(value);
    if (/^[1-9]\d{0,19}$/.test(external)) return external;
    const rows = await this.rows<{ target_id: string }>(
      `SELECT DISTINCT CAST(target_id AS CHAR) AS target_id FROM legacy_id_map WHERE target_table=? AND source_id=? AND source_path=''${collections.length ? ` AND source_collection IN (${collections.map(() => '?').join(',')})` : ''}`,
      [table, external, ...collections],
    );
    if (rows.length !== 1)
      throw new SqlProblem(
        rows.length ? 409 : 404,
        rows.length ? 'Mã cũ có nhiều ngữ cảnh. Vui lòng tải lại.' : 'Không tìm thấy dữ liệu.',
      );
    return rows[0].target_id;
  }
  async external(table: string, id: string, collection?: string, sourcePath = ''): Promise<string> {
    const row = await this.one<{ source_id: string }>(
      `SELECT source_id FROM legacy_id_map WHERE target_table=? AND target_id=? AND source_path=?${collection ? ' AND source_collection=?' : ''} ORDER BY id LIMIT 1`,
      [table, id, sourcePath, ...(collection ? [collection] : [])],
    );
    return row?.source_id || String(id);
  }
  async remember(
    collection: string,
    sourceId: string,
    table: string,
    targetId: string,
    sourcePath = '',
  ) {
    const existing = await this.one<{ target_id: string }>(
      'SELECT CAST(target_id AS CHAR) AS target_id FROM legacy_id_map WHERE source_collection=? AND source_id=? AND source_path=? AND target_table=?',
      [collection, sourceId, sourcePath, table],
    );
    if (existing) {
      if (existing.target_id !== targetId)
        throw new SqlProblem(409, 'Ánh xạ dữ liệu nguồn bị xung đột.');
      return;
    }
    await this.insert('legacy_id_map', {
      source_collection: collection,
      source_id: sourceId,
      source_path: sourcePath,
      target_table: table,
      target_id: targetId,
    });
  }
  async lockResources() {
    const row = await this.one('SELECT name FROM resource_locks WHERE name=? FOR UPDATE', [
      'studio-resources',
    ]);
    if (!row) throw new SqlProblem(503, 'Chưa khởi tạo khóa tài nguyên MySQL.');
    await this.execute(
      'UPDATE resource_locks SET version=version+1,updated_at=UTC_TIMESTAMP(3) WHERE name=?',
      ['studio-resources'],
    );
  }
}

let pool: Pool | undefined;
let identity: { serverUuid: string; database: string; fingerprint: string } | undefined;
export function sqlPool(): Pool {
  if (pool) return pool;
  const env = process.env;
  for (const key of ['MYSQL_HOST', 'MYSQL_DATABASE', 'MYSQL_USER', 'MYSQL_PASSWORD'])
    if (!env[key]) throw new Error(`Missing ${key}`);
  const port = Number(env.MYSQL_PORT || 3306);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid MYSQL_PORT');
  if (env.MYSQL_SSL !== 'true') throw new Error('MySQL requires MYSQL_SSL=true');
  const ca = env.MYSQL_SSL_CA?.replace(/\\n/g, '\n');
  pool = mysql.createPool({
    host: env.MYSQL_HOST,
    port,
    database: env.MYSQL_DATABASE,
    user: env.MYSQL_USER,
    password: env.MYSQL_PASSWORD,
    charset: 'utf8mb4',
    timezone: 'Z',
    dateStrings: ['DATE'],
    supportBigNumbers: true,
    bigNumberStrings: true,
    decimalNumbers: false,
    multipleStatements: false,
    connectionLimit: env.PROCESS_ROLE === 'worker' ? 3 : 5,
    // mysql2 starts its idle reaper only when maxIdle < connectionLimit.
    // Retire unused proxy sockets before a later request reuses a stale one.
    maxIdle: env.PROCESS_ROLE === 'worker' ? 1 : 2,
    idleTimeout: 30000,
    waitForConnections: true,
    queueLimit: 50,
    connectTimeout: 10000,
    enableKeepAlive: true,
    ssl: { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
  });
  return pool;
}
export async function readSql<T>(work: (unit: SqlUnit) => Promise<T>): Promise<T> {
  const connection = await sqlPool().getConnection();
  try {
    await sqlCommand(connection, () => connection.query("SET SESSION time_zone = '+00:00'"));
    return await work(new SqlUnit(connection));
  } finally {
    connection.release();
  }
}

export async function externalAliases(
  unit: SqlUnit,
  table: string,
  ids: string[],
  collection?: string,
) {
  const keys = [...new Set(ids.map(String))],
    result = new Map(keys.map((id) => [id, id]));
  if (!keys.length) return result;
  const rows = await unit.rows(
      `SELECT CAST(target_id AS CHAR) AS target_id,source_id FROM legacy_id_map WHERE target_table=? AND source_path='' AND target_id IN (${keys.map(() => '?').join(',')})${collection ? ' AND source_collection=?' : ''} ORDER BY id`,
      [table, ...keys, ...(collection ? [collection] : [])],
    ),
    seen = new Set<string>();
  for (const row of rows)
    if (!seen.has(String(row.target_id))) {
      seen.add(String(row.target_id));
      result.set(String(row.target_id), row.source_id);
    }
  return result;
}
export async function transaction<T>(
  work: (unit: SqlUnit) => Promise<T>,
  resources = false,
  existingUnit?: SqlUnit,
): Promise<T> {
  // Proposal acceptance and the normal checkout must commit or roll back together.
  if (existingUnit) {
    if (resources) await existingUnit.lockResources();
    return work(existingUnit);
  }
  for (let attempt = 0; ; attempt++) {
    const connection = await sqlPool().getConnection();
    let committing = false;
    try {
      await sqlCommand(connection, () => connection.query("SET SESSION time_zone = '+00:00'"));
      await sqlCommand(connection, () =>
        connection.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED'),
      );
      await sqlCommand(connection, () => connection.beginTransaction());
      const unit = new SqlUnit(connection);
      if (resources) await unit.lockResources();
      const result = await work(unit);
      committing = true;
      await sqlCommand(connection, () => connection.commit());
      return result;
    } catch (error) {
      await sqlCommand(connection, () => connection.rollback()).catch(() => undefined);
      const code = (error as { code?: string }).code;
      if (!committing && code === 'ER_LOCK_DEADLOCK' && attempt < 2) {
        await new Promise((resolve) => setTimeout(resolve, 50 * 3 ** attempt));
        continue;
      }
      if (committing && code !== 'ER_LOCK_DEADLOCK')
        throw new SqlProblem(
          503,
          'Chưa xác định được kết quả. Hãy kiểm tra đơn và thử lại với cùng mã yêu cầu.',
          'COMMIT_UNKNOWN',
        );
      throw error;
    } finally {
      connection.release();
    }
  }
}
export async function initializeSql() {
  identity = await readSql(async (unit) => {
    const row = await unit.one<{ uuid: string; name: string }>(
      'SELECT @@server_uuid AS uuid,DATABASE() AS name',
    );
    if (!row?.uuid || !row.name) throw new Error('MySQL identity unavailable');
    const expected = [
      'roles',
      'users',
      'orders',
      'yearbook_orders',
      'concept_orders',
      'rental_orders',
      'studentYearbook',
      'classYearbook',
      'job_runtime',
    ];
    const tables = await unit.rows<{ table_name: string }>(
      'SELECT TABLE_NAME AS table_name FROM information_schema.tables WHERE table_schema=DATABASE()',
    );
    const lowerCase = Number(
      (await unit.one<{ value: number }>('SELECT @@lower_case_table_names AS value'))!.value,
    );
    if (
      !expected.every((name) =>
        tables.some((table) =>
          lowerCase
            ? table.table_name.toLowerCase() === name.toLowerCase()
            : table.table_name === name,
        ),
      )
    )
      throw new Error('MySQL schema is incomplete; run migrations first');
    return {
      serverUuid: row.uuid,
      database: row.name,
      fingerprint: createHash('sha256').update(`mysql/${row.uuid}/${row.name}`).digest('hex'),
    };
  });
  return identity;
}
export function sqlIdentity() {
  if (!identity) throw new Error('MySQL has not initialized');
  return identity;
}
export async function closeSql() {
  const current = pool;
  pool = undefined;
  identity = undefined;
  await current?.end();
}
