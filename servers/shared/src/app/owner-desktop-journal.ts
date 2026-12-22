import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { requireBackendGeneration, assertBackendGeneration } from '../operations/backend-state-compatibility.js';

// Reserved internal namespace, separate from user-addressable preferences. The
// latest record is a fence, NOT a viewer credential or evidence of disconnection.
const key = 'internal:owner-desktop:v1';
const uuid = z.string().uuid();
const base = z.object({ installation: uuid, sessionId: uuid, device: uuid }).strict();
const state = z.discriminatedUnion('phase', [
  base.extend({ phase: z.literal('held') }),
  base.extend({ phase: z.literal('released'), resumeId: uuid }),
]);
type RecordState = z.infer<typeof state>;
type Store = Pick<AppStore, 'db' | 'installationId' | 'root'>;
const spentKey = (value: string) => `${key}:used:${createHash('sha256').update(value, 'ascii').digest('hex')}`;
function refused(): never {
  throw new AppError(409, 'Desktop state could not be confirmed', 'desktop_unavailable');
}

function read(store: Store) {
  const row = store.db.prepare('SELECT value_json FROM app_preferences WHERE key=?').get(key) as
    { value_json: string } | undefined;
  if (!row) {
    if (store.db.prepare('SELECT 1 FROM app_preferences WHERE key GLOB ? LIMIT 1').get(`${key}:used:*`)) refused();
    return undefined;
  }
  const saved = state.parse(JSON.parse(row.value_json));
  if (saved.installation !== store.installationId ||
      (assertBackendGeneration(store.root, store.installationId)?.minimumReaderGeneration ?? 1) < 10) refused();
  const used = store.db.prepare('SELECT 1 FROM app_preferences WHERE key=?');
  if (!used.get(spentKey(saved.sessionId)) ||
      (saved.phase === 'released' && !used.get(spentKey(saved.resumeId)))) refused();
  return { saved, raw: row.value_json };
}

export function hasOwnerDesktopHold(store: Store) {
  return read(store)?.saved.phase === 'held';
}

// A disabled host must not silently forget a parked controller on restart.
export function assertOwnerDesktopReleased(store: Store) {
  if (read(store)?.saved.phase === 'held') refused();
}

export class OwnerDesktopJournal {
  private latest: ReturnType<typeof read>;
  constructor(private readonly store: Store) {
    const db = store.db;
    if (db.inTransaction) refused();
    db.pragma('synchronous = FULL');
    if (db.pragma('synchronous', { simple: true }) !== 2) refused();
    this.latest = read(store);
  }

  prior() { return this.latest && { ...this.latest.saved }; }

  // Advance BEFORE closing admission: even a chat admitted while draining can
  // carry the tool-free marker which a generation-9 runner would ignore.
  requireReader() {
    if (this.store.db.inTransaction) refused();
    requireBackendGeneration(this.store.root, this.store.installationId, 10);
  }

  assertFresh(keys: readonly string[]) {
    const used = this.store.db.prepare('SELECT 1 FROM app_preferences WHERE key=?');
    if (new Set(keys).size !== keys.length || keys.some(k => used.get(spentKey(k)))) refused();
  }

  hold(device: string, sessionId: string, requestId: string, proof: string) {
    this.commit({ phase: 'held', device, sessionId, installation: this.store.installationId },
      [sessionId, requestId, proof]);
  }

  release(device: string, sessionId: string, resumeId: string) {
    const prior = this.latest?.saved;
    if (prior?.phase !== 'held' || prior.device !== device || prior.sessionId !== sessionId) refused();
    this.commit({ ...prior, phase: 'released', resumeId }, [resumeId]);
  }

  private commit(next: RecordState, keys: readonly string[]) {
    const db = this.store.db;
    // Never publish access or lift a pause inside a transaction another caller can roll back.
    if (db.inTransaction || db.pragma('synchronous', { simple: true }) !== 2) refused();
    this.requireReader();
    const saved = state.parse(next);
    const raw = JSON.stringify(saved);
    db.transaction(() => {
      if (read(this.store)?.raw !== this.latest?.raw) refused();
      this.assertFresh(keys);
      const spend = db.prepare("INSERT INTO app_preferences(key,value_json) VALUES(?, 'true')");
      for (const k of keys) if (spend.run(spentKey(k)).changes !== 1) refused();
      if (db.prepare(`INSERT INTO app_preferences(key,value_json) VALUES(?,?)
        ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json, updated_at=CURRENT_TIMESTAMP`)
        .run(key, raw).changes !== 1) refused();
    }).immediate();
    this.latest = { saved, raw };
  }
}
