import path from 'node:path';
import dotenv from 'dotenv';
import type { Express } from 'express';
import { databaseEngine } from './mysql/database';

dotenv.config({ path: path.resolve(__dirname, '../.env') });
// An existing configured instance keeps Mongo until cutover explicitly sets DB_ENGINE.
const app: Express = (
  databaseEngine() === 'mysql' ? require('./mysql/entry') : require('./legacyApp')
).default;
export default app;
