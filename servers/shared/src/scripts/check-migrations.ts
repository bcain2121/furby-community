import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { initializeSchema } from '../db/schema.js';
const sourcePath = process.argv[2];
if (!sourcePath)
  throw Error('Supply source database path; source is opened read-only and never migrated.');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'furby-migration-check-'));
const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
try {
  const file = path.join(root, 'copy.db');
  await source.backup(file);
  const copy = new Database(file);
  try {
    const tables = ['users', 'memories', 'research_jobs', 'fieldy_jobs', 'scheduled_tasks'];
    const counts = () =>
      tables.map(
        (table) => (copy.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n,
      );
    const before = counts();
    initializeSchema(copy);
    initializeSchema(copy);
    if (JSON.stringify(before) !== JSON.stringify(counts()))
      throw Error('Migration changed existing row counts.');
    if (copy.pragma('quick_check', { simple: true }) !== 'ok')
      throw Error('Integrity check failed.');
    console.log(
      JSON.stringify({
        schema: (
          copy.prepare('SELECT max(version) version FROM schema_migrations').get() as {
            version: number;
          }
        ).version,
        integrity: 'ok',
        idempotent: true,
        existingRowCountsPreserved: true,
        productionModified: false,
      }),
    );
  } finally {
    copy.close();
  }
} finally {
  source.close();
  fs.rmSync(root, { recursive: true, force: true });
}
