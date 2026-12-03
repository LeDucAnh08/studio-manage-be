import { MongoClient, BSON } from 'mongodb';
import ConnectionString from 'mongodb-connection-string-url';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
const { EJSON } = BSON;

export interface SourceSnapshot {
  format: 'studio-mongo-snapshot/v1';
  capturedAt: string;
  database: string;
  sourceFingerprint: string;
  collections: Record<string, Record<string, any>[]>;
}
export function privateDirectory(directory: string) {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    const identity = spawnSync('whoami.exe', [], { encoding: 'utf8', windowsHide: true });
    if (identity.status !== 0) throw new Error('Cannot identify snapshot owner');
    const acl = spawnSync(
      'icacls.exe',
      [directory, '/inheritance:r', '/grant:r', `${identity.stdout.trim()}:(OI)(CI)F`],
      { encoding: 'utf8', windowsHide: true },
    );
    if (acl.status !== 0) throw new Error('Cannot restrict snapshot directory ACL');
  }
}
export async function captureSource(
  uri: string,
  directory: string,
): Promise<{ file: string; sha256: string; counts: Record<string, number> }> {
  // URI is intentionally never interpolated into an exception or report.
  let parsed: ConnectionString;
  try {
    parsed = new ConnectionString(uri);
  } catch {
    throw new Error('Invalid Mongo source URI');
  }
  const database = decodeURIComponent(parsed.pathname.slice(1));
  if (database !== 'studio_db')
    throw new Error('Migration snapshot requires explicitly selected studio_db source');
  privateDirectory(directory);
  const client = new MongoClient(uri, {
    serverSelectionTimeoutMS: 10000,
    readPreference: 'primary',
  });
  try {
    await client.connect();
    const db = client.db(database);
    const names = (await db.listCollections({}, { nameOnly: true }).toArray())
      .map((row) => row.name)
      .filter((name) => !name.startsWith('system.'))
      .sort();
    const session = client.startSession();
    const collections: SourceSnapshot['collections'] = {};
    try {
      session.startTransaction({ readConcern: { level: 'snapshot' } });
      for (const name of names)
        collections[name] = await db
          .collection(name)
          .find({}, { session })
          .sort({ _id: 1 })
          .toArray();
      await session.abortTransaction();
    } finally {
      await session.endSession();
    }
    const snapshot: SourceSnapshot = {
      format: 'studio-mongo-snapshot/v1',
      capturedAt: new Date().toISOString(),
      database,
      sourceFingerprint: createHash('sha256')
        .update(parsed.hosts.join(',') + '/' + database)
        .digest('hex'),
      collections,
    };
    const bytes = JSON.stringify(EJSON.serialize(snapshot, { relaxed: false }));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const file = path.join(directory, `snapshot-${sha256.slice(0, 16)}.json`);
    if (!fs.existsSync(file)) fs.writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
    const counts = Object.fromEntries(
      Object.entries(collections).map(([name, rows]) => [name, rows.length]),
    );
    fs.writeFileSync(
      path.join(directory, `snapshot-${sha256.slice(0, 16)}.manifest.json`),
      JSON.stringify(
        {
          format: snapshot.format,
          capturedAt: snapshot.capturedAt,
          database,
          sourceFingerprint: snapshot.sourceFingerprint,
          sha256,
          counts,
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
    return { file, sha256, counts };
  } catch (error) {
    throw new Error(
      `Read-only source snapshot failed (${(error as Error).name}); credentials and source values omitted`,
    );
  } finally {
    await client.close();
  }
}
export function readSnapshot(
  file: string,
  expectedHash?: string,
): { snapshot: SourceSnapshot; sha256: string } {
  const bytes = fs.readFileSync(file, 'utf8'),
    sha256 = createHash('sha256').update(bytes).digest('hex');
  if (expectedHash && expectedHash !== sha256) throw new Error('Snapshot checksum differs');
  const snapshot = EJSON.deserialize(JSON.parse(bytes), { relaxed: true }) as SourceSnapshot;
  if (
    snapshot.format !== 'studio-mongo-snapshot/v1' ||
    snapshot.database !== 'studio_db' ||
    !snapshot.collections ||
    Array.isArray(snapshot.collections)
  )
    throw new Error('Invalid source snapshot');
  return { snapshot, sha256 };
}
