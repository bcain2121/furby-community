import { requireBackendGeneration } from '../operations/backend-state-compatibility.js';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';

export const PAIRING_WINDOW_MS = 300_000;
type WindowRow = {
  id: string;
  opened_at: number;
  expires_at: number;
  observed_at: number;
  closed: number;
};

export function installPairingEnrollment(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS app_pairing_windows(
    id TEXT PRIMARY KEY, opened_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
    observed_at INTEGER NOT NULL, closed INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS app_pairing_approvals(
      device_id TEXT PRIMARY KEY REFERENCES app_devices(id), challenge_hash TEXT NOT NULL,
      challenge_expires_at INTEGER NOT NULL);`);
  const columns = db.prepare('PRAGMA table_info(app_devices)').all() as { name: string }[];
  if (!columns.some((column) => column.name === 'pairing_window_id'))
    db.exec('ALTER TABLE app_devices ADD COLUMN pairing_window_id TEXT');
}

function invalidate(store: AppStore, row: WindowRow) {
  store.db.prepare('UPDATE app_pairing_windows SET closed=1 WHERE id=?').run(row.id);
  const pending = store.db
    .prepare("SELECT id FROM app_devices WHERE pairing_window_id=? AND status='pending'")
    .all(row.id) as { id: string }[];
  store.db
    .prepare(
      "UPDATE app_devices SET status='revoked',approval_code=NULL,revoked_at=? WHERE pairing_window_id=? AND status='pending'",
    )
    .run(new Date().toISOString(), row.id);
  for (const device of pending) store.event('device.updated', { id: device.id, status: 'revoked' });
}

/** Durable absolute expiry survives restart. A backwards clock jump closes admission. */
export function pairingWindow(store: AppStore, at?: number) {
  return store.db
    .transaction(() => {
      const checkedAt = at ?? Date.now();
      const row = store.db
        .prepare('SELECT * FROM app_pairing_windows ORDER BY rowid DESC LIMIT 1')
        .get() as WindowRow | undefined;
      if (!row)
        return {
          open: false,
          windowId: null,
          openedAt: null,
          expiresAt: null,
          serverTime: checkedAt,
        };
      if (!row.closed && (checkedAt >= row.expires_at || checkedAt < row.observed_at - 2000)) {
        invalidate(store, row);
        row.closed = 1;
      }
      if (!row.closed && checkedAt - row.observed_at >= 1000)
        store.db
          .prepare('UPDATE app_pairing_windows SET observed_at=? WHERE id=?')
          .run(checkedAt, row.id);
      return {
        open: !row.closed,
        windowId: row.id,
        openedAt: row.opened_at,
        expiresAt: row.expires_at,
        serverTime: checkedAt,
      };
    })
    .immediate();
}

/** requestKey is the window identity: retrying an old open never extends/reopens it. */
export function openPairingWindow(store: AppStore, requestKey: string, at?: number) {
  requireBackendGeneration(store.root, store.installationId, 6);
  pairingWindow(store, at);
  return store.db
    .transaction(() => {
      const openedAt = at ?? Date.now();
      const previous = store.db
        .prepare('SELECT * FROM app_pairing_windows WHERE id=?')
        .get(requestKey) as WindowRow | undefined;
      const current = pairingWindow(store, openedAt);
      if (previous) {
        if (current.windowId !== previous.id)
          throw new AppError(
            409,
            'This pairing window was superseded. Refresh device access.',
            'pairing_window_stale',
          );
        return current;
      }
      if (current.open)
        throw new AppError(
          409,
          'A pairing window is already open. Refresh device access.',
          'pairing_window_open',
        );
      store.db
        .prepare(
          'INSERT INTO app_pairing_windows(id,opened_at,expires_at,observed_at) VALUES(?,?,?,?)',
        )
        .run(requestKey, openedAt, openedAt + PAIRING_WINDOW_MS, openedAt);
      store.event('pairing-window.updated', { id: requestKey, open: true });
      return pairingWindow(store, openedAt);
    })
    .immediate();
}
export function closePairingWindow(store: AppStore, windowId: string) {
  pairingWindow(store);
  return store.db
    .transaction(() => {
      const current = pairingWindow(store);
      if (current.windowId !== windowId)
        throw new AppError(
          409,
          'The pairing window changed. Refresh before closing it.',
          'pairing_window_stale',
        );
      if (current.open) {
        const row = store.db
          .prepare('SELECT * FROM app_pairing_windows WHERE id=?')
          .get(windowId) as WindowRow;
        invalidate(store, row);
        store.event('pairing-window.updated', { id: windowId, open: false });
      }
      return pairingWindow(store);
    })
    .immediate();
}
export function requirePairingWindow(store: AppStore) {
  const current = pairingWindow(store);
  if (!current.open)
    throw new AppError(
      403,
      'Pairing is closed. Open a five-minute window in an already-paired Furby app under Device access, or use the server’s local --open-pairing command.',
      'pairing_closed',
    );
  return current as typeof current & { windowId: string; expiresAt: number };
}
const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** Compare exact immutable request + challenge + expiry; no bearer is ever returned. */
export function approvePairingRequest(
  store: AppStore,
  id: string,
  code: string,
  expiresAt: number,
) {
  pairingWindow(store);
  return store.db
    .transaction(() => {
      const receipt = store.db
        .prepare(
          'SELECT challenge_hash,challenge_expires_at FROM app_pairing_approvals WHERE device_id=?',
        )
        .get(id) as { challenge_hash: string; challenge_expires_at: number } | undefined;
      const device = store.device(id);
      if (receipt) {
        if (receipt.challenge_hash !== hash(code) || receipt.challenge_expires_at !== expiresAt)
          throw new AppError(409, 'The pairing request does not match. Refresh device access.');
        if (device.status !== 'active')
          throw new AppError(
            409,
            'This device no longer has approved access. It must request a new pairing.',
          );
        return device;
      }
      const row = store.db
        .prepare("SELECT approval_code,expires_at FROM app_devices WHERE id=? AND status='pending'")
        .get(id) as { approval_code: string; expires_at: number } | undefined;
      if (
        !row ||
        row.approval_code !== code ||
        row.expires_at !== expiresAt ||
        expiresAt <= Date.now()
      )
        throw new AppError(409, 'This pairing request changed or expired. Refresh device access.');
      store.approve(code);
      store.db
        .prepare(
          'INSERT INTO app_pairing_approvals(device_id,challenge_hash,challenge_expires_at) VALUES(?,?,?)',
        )
        .run(id, hash(code), expiresAt);
      return store.device(id);
    })
    .immediate();
}
