import path from 'node:path';
import dotenv from 'dotenv';
import type { Job } from 'bullmq';
import { databaseEngine } from '../mysql/database';
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

// Preserve the testable legacy entry without loading its Mongo models in SQL mode.
export async function processAlbumJob(job: Job, token?: string) {
  return (await import('./legacyMain')).processAlbumJob(job, token);
}
async function run() {
  if (databaseEngine() === 'mysql') await (await import('../mysql/worker')).runSqlWorker();
  else await (await import('./legacyMain')).runLegacyWorker();
}
if (require.main === module)
  void run().catch(async () => {
    console.error('[Jobs] Worker startup failed; verify engine, database and namespace');
    if (databaseEngine() === 'mysql') {
      await (await import('../mysql/jobs')).closeSqlQueues();
      await (await import('../mysql/database')).closeSql();
    } else {
      await (await import('../services/jobQueue')).closeQueues();
      await (await import('mongoose')).default.disconnect();
    }
    process.exitCode = 1;
  });
