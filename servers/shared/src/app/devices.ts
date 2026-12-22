import type Database from 'better-sqlite3';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { DEVICE_PAGE_SIZE, type deviceSchema } from './device-contracts.js';
import type { z } from 'zod';

type Device = z.infer<typeof deviceSchema>;
type Row = Device & { rowid: number };
const columns =
  'rowid,id,name,status,created_at AS createdAt,approved_at AS approvedAt,revoked_at AS revokedAt,expires_at AS expiresAt,last_seen_at AS lastSeenAt';
const project = (row: Row): Device => {
  const { rowid, ...value } = row;
  return {
    ...value,
    status:
      row.status === 'revoked'
        ? 'revoked'
        : row.expiresAt <= Date.now()
          ? 'expired'
          : (row.status as Device['status']),
  };
};

export function installDeviceSchema(db: Database.Database) {
  const columns = db.prepare('PRAGMA table_info(app_devices)').all() as { name: string }[];
  if (!columns.some((column) => column.name === 'last_seen_at'))
    db.exec('ALTER TABLE app_devices ADD COLUMN last_seen_at TEXT');
}
export function getDevice(store: AppStore, id: string) {
  const row = store.db.prepare(`SELECT ${columns} FROM app_devices WHERE id=?`).get(id) as
    Row | undefined;
  if (!row) throw new AppError(404, 'Device access was not found');
  const device = project(row);
  if (device.status === 'pending') {
    const pending = store.db
      .prepare('SELECT approval_code FROM app_devices WHERE id=?')
      .get(id) as { approval_code: string | null };
    return { ...device, pairingChallenge: pending.approval_code };
  }
  return device;
}
export function devicePage(store: AppStore, currentDeviceId: string, before?: string) {
  let rowid = Number.MAX_SAFE_INTEGER;
  if (before) {
    const cursor = store.db.prepare('SELECT rowid FROM app_devices WHERE id=?').get(before) as
      { rowid: number } | undefined;
    if (!cursor) throw new AppError(400, 'Device page expired. Refresh the list.');
    rowid = cursor.rowid;
  }
  const rows = store.db
    .prepare(`SELECT ${columns} FROM app_devices WHERE rowid<? ORDER BY rowid DESC LIMIT ?`)
    .all(rowid, DEVICE_PAGE_SIZE + 1) as Row[];
  return {
    devices: rows.slice(0, DEVICE_PAGE_SIZE).map(project),
    currentDeviceId,
    installationId: store.installationId,
    nextBefore: rows.length > DEVICE_PAGE_SIZE ? rows[DEVICE_PAGE_SIZE - 1].id : null,
    serverTime: new Date().toISOString(),
  };
}
/** Credentials cannot be reactivated: repeating this immutable credential revocation is safe. */
export function revokeDevice(store: AppStore, id: string) {
  return store.db.transaction(() => {
    getDevice(store, id);
    const changed = store.db
      .prepare(
        "UPDATE app_devices SET status='revoked',revoked_at=?,approval_code=NULL WHERE id=? AND status!='revoked'",
      )
      .run(new Date().toISOString(), id);
    if (changed.changes) store.event('device.updated', { id, status: 'revoked' });
  })();
}
