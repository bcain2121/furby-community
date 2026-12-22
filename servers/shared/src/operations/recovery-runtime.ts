import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { readPrivate } from './app-snapshot-files.js';
import { recoveryOriginSchema } from './recovery-contracts.js';

export const recoveryOriginPath = (root: string) => path.join(root, '.data/recovery-origin.json');
export function recoveryOrigin(root: string) {
  const file = recoveryOriginPath(root);
  try {
    fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw Error('Recovery binding is unavailable');
  }
  try {
    const origin = recoveryOriginSchema.parse(
      JSON.parse(readPrivate(file, 65536).toString('utf8')),
    );
    if (origin.physicalRoot !== fs.realpathSync(root)) throw Error();
    return origin;
  } catch {
    throw Error('This recovered installation has an invalid root binding. Startup was blocked');
  }
}
function retainedRecovery(root: string) {
  const data = path.join(root, '.data'),
    file = path.join(data, 'furby-assistant.db');
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
  if (
    fs.lstatSync(data).isSymbolicLink() ||
    stat.isSymbolicLink() ||
    !stat.isFile() ||
    stat.nlink !== 1
  )
    throw Error('Recovery database binding could not be inspected');
  const db = new Database(file, { readonly: true, fileMustExist: true });
  try {
    return (
      !!db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_recovery_activations'",
        )
        .get() && !!db.prepare('SELECT 1 FROM app_recovery_activations LIMIT 1').get()
    );
  } finally {
    db.close();
  }
}
export function assertRecoveryTransport(root: string, appOnly: boolean) {
  const origin = recoveryOrigin(root);
  if (!appOnly && (origin || retainedRecovery(root)))
    throw Error(
      'This recovered installation is app-only. Telegram and legacy background transports require a separate reviewed migration',
    );
}
export function installRecoverySchema(db: Database.Database) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS app_recovery_activations(id TEXT PRIMARY KEY,review_id TEXT NOT NULL UNIQUE,review_sha256 TEXT NOT NULL,policy TEXT NOT NULL,applied_at TEXT NOT NULL,state_sha256 TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS app_recovery_changes(recovery_id TEXT NOT NULL REFERENCES app_recovery_activations(id),operation TEXT NOT NULL,table_name TEXT NOT NULL,row_number INTEGER NOT NULL,before_json TEXT NOT NULL,PRIMARY KEY(recovery_id,operation,table_name,row_number));
  CREATE TABLE IF NOT EXISTS app_recovery_runs(run_id TEXT PRIMARY KEY REFERENCES app_runs(id),recovery_id TEXT NOT NULL REFERENCES app_recovery_activations(id));
`);
}
export function assertRecoveryReceipt(root: string, db: Database.Database, installationId: string) {
  const origin = recoveryOrigin(root);
  if (!origin) {
    if (db.prepare('SELECT 1 FROM app_recovery_activations LIMIT 1').get())
      throw Error('Recovery root binding is missing. Startup was blocked');
    return;
  }
  const receipt = db
    .prepare(
      'SELECT review_id,review_sha256,policy,applied_at FROM app_recovery_activations WHERE id=?',
    )
    .get(origin.recoveryId) as
    { review_id: string; review_sha256: string; policy: string; applied_at: string } | undefined;
  if (
    installationId !== origin.installationId ||
    !receipt ||
    receipt.review_id !== origin.reviewId ||
    receipt.review_sha256 !== origin.reviewSha256 ||
    receipt.policy !== origin.policy ||
    receipt.applied_at !== origin.appliedAt
  )
    throw Error('Recovery activation receipt is unavailable. Startup was blocked');
}
