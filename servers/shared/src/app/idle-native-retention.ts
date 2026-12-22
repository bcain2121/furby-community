import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { setImmediate as yieldToApp } from 'node:timers/promises';
import { logEvent } from '../observability/logger.js';
import { syncDirectory } from '../operations/app-snapshot-files.js';
import { assertNoRecoveryHold } from '../operations/recovery-hold.js';
import { NATIVE_CONTEXT_LIMITS } from './native-checkpoints.js';
import type { AppStore } from './store.js';
import type { WorkerClaim } from './work-claims.js';

// Scope is a release notification from the current executor, never a backlog query.
const maxQueued = 32,
  maxEntries = 8_192,
  headerBytes = 65_536;
const readFlags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const stat = (file: string) => fs.lstatSync(file, { bigint: true });
const stamp = (s: fs.BigIntStats) => `${s.dev}:${s.ino}:${s.size}:${s.ctimeNs}:${s.mtimeNs}`;
const owned = (s: fs.BigIntStats) =>
  typeof process.getuid === 'function' && s.uid === BigInt(process.getuid());
function check(ok: unknown): asserts ok {
  if (!ok) throw Error('Keep native working copy');
}

// Check branch headers even for legacy sessions with no database row. Record directory
// identities too, so adding a new parent reference during an idle yield invalidates the scan.
async function inventory(root: string, signal: AbortSignal) {
  const seen = new Map<string, string>(),
    parents = new Set<string>();
  const pending = [path.join(root, '.data/sessions')];
  check(fs.realpathSync(pending[0]) === pending[0]);
  const buffer = Buffer.alloc(headerBytes);
  while (pending.length) {
    if (seen.size % 16 === 0) {
      await yieldToApp();
      signal.throwIfAborted();
    }
    const file = pending.pop()!,
      s = stat(file);
    check(owned(s) && !s.isSymbolicLink() && !(s.mode & 0o022n));
    check(fs.realpathSync.native(file) === file);
    seen.set(file, stamp(s));
    if (s.isDirectory()) {
      const dir = fs.opendirSync(file);
      try {
        for (let entry; (entry = dir.readSync());) {
          check(seen.size + pending.length < maxEntries);
          pending.push(path.join(file, entry.name));
        }
      } finally {
        dir.closeSync();
      }
      continue;
    }
    check(s.isFile() && s.nlink === 1n);
    if (!file.endsWith('.jsonl')) continue;
    const fd = fs.openSync(file, readFlags);
    try {
      check(stamp(fs.fstatSync(fd, { bigint: true })) === stamp(s));
      const limit = Number(s.size < BigInt(headerBytes) ? s.size : BigInt(headerBytes));
      let used = 0,
        end = -1;
      while (end < 0 && used < limit) {
        const n = fs.readSync(fd, buffer, used, Math.min(4096, limit - used), used);
        check(n > 0);
        used += n;
        end = buffer.subarray(0, used).indexOf(10);
      }
      check(used > 0 && (end >= 0 || used < headerBytes));
      const line = buffer.subarray(0, end < 0 ? used : end);
      const header = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(line));
      check(header.type === 'session' && typeof header.id === 'string');
      if (header.parentSession !== undefined) {
        check(typeof header.parentSession === 'string' && header.parentSession.length);
        parents.add(path.resolve(path.dirname(file), header.parentSession));
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return { seen, parents };
}

async function compare(
  attempt: string,
  snapshot: string,
  digest: string,
  seen: Map<string, string>,
  signal: AbortSignal,
) {
  const pair = [attempt, snapshot];
  const fds: number[] = [];
  try {
    let size = -1;
    for (const file of pair) {
      check(seen.has(file) && fs.realpathSync(file) === file);
      const fd = fs.openSync(file, readFlags);
      fds.push(fd);
      const s = fs.fstatSync(fd, { bigint: true });
      check(s.isFile() && owned(s) && s.nlink === 1n && !(s.mode & 0o077n));
      check(
        stamp(s) === seen.get(file) && s.size > 0n && s.size <= BigInt(NATIVE_CONTEXT_LIMITS.bytes),
      );
      if (size < 0) size = Number(s.size);
      check(Number(s.size) === size);
    }
    const hash = crypto.createHash('sha256');
    const blocks = pair.map(() => Buffer.allocUnsafe(256 * 1024));
    for (let offset = 0; offset < size; offset += blocks[0].length) {
      await yieldToApp();
      signal.throwIfAborted();
      const n = Math.min(blocks[0].length, size - offset);
      for (let i = 0; i < 2; i++) check(fs.readSync(fds[i], blocks[i], 0, n, offset) === n);
      const chunk = blocks[0].subarray(0, n);
      check(chunk.equals(blocks[1].subarray(0, n)));
      hash.update(chunk);
    }
    check(hash.digest('hex') === digest);
    return size;
  } finally {
    for (const fd of fds) fs.closeSync(fd);
  }
}

export class IdleNativeRetention {
  private readonly queue = new Map<string, WorkerClaim>();
  private job?: { controller: AbortController; done: Promise<void> };
  private closed = false;
  constructor(private readonly store: AppStore) {}

  offer(claim: WorkerClaim) {
    if (this.closed) return;
    if (this.queue.size >= maxQueued) this.queue.delete(this.queue.keys().next().value!);
    this.queue.set(claim.runId, { ...claim });
  }

  maintain(idle: boolean) {
    if (!idle || this.closed) this.job?.controller.abort();
    if (this.job || !idle || this.closed || !this.queue.size) return this.job?.done;
    const controller = new AbortController();
    const done = this.drain(controller.signal).finally(() => {
      this.job = undefined;
    });
    this.job = { controller, done };
    return done;
  }

  async close() {
    this.closed = true;
    this.queue.clear();
    this.job?.controller.abort();
    await this.job?.done;
  }

  private async drain(signal: AbortSignal) {
    for (const claim of [...this.queue.values()]) {
      if (signal.aborted) return;
      try {
        await this.retire(claim, signal);
      } catch {
        if (signal.aborted) return;
        // A missed optimization is not a failed run. Do not expose paths or transcript data.
        logEvent('warn', 'native_copy_retained');
      }
      this.queue.delete(claim.runId);
    }
  }

  private candidate(claim: WorkerClaim, aliased = false) {
    const { db, root } = this.store;
    assertNoRecoveryHold(root);
    const row = db
      .prepare(
        `SELECT r.agent_id, n.attempt_path, n.snapshot_path, n.digest
      FROM app_native_attempts n JOIN app_runs r ON r.id=n.run_id
      JOIN app_threads t ON t.id=n.thread_id AND t.agent_id=r.agent_id
      JOIN app_work_claims c ON c.run_id=r.id AND c.thread_id=t.id
      WHERE n.run_id=? AND n.thread_id=? AND r.thread_id=t.id AND n.state='published'
        AND r.status IN ('completed','cancelled','failed','interrupted')
        AND c.status='released' AND c.worker_id=? AND c.fence=?
        AND n.worker_id=c.worker_id AND n.fence=c.fence
        AND NOT EXISTS(SELECT 1 FROM app_deleted_minions WHERE agent_id=r.agent_id)
        AND NOT EXISTS(SELECT 1 FROM app_work_claims WHERE status='active')
        AND NOT EXISTS(SELECT 1 FROM app_runs WHERE status IN ('queued','running','cancel_requested'))
        AND NOT EXISTS(SELECT 1 FROM app_minion_deletions WHERE status='pending')
        AND NOT EXISTS(SELECT 1 FROM app_minion_deletion_reviews WHERE json_extract(review_json,'$.expiresAt')>?)`,
      )
      .get(claim.runId, claim.threadId, claim.workerId, claim.fence, new Date().toISOString()) as
      { agent_id: string; attempt_path: string; snapshot_path: string; digest: string } | undefined;
    check(row && /^[0-9a-f]{64}$/.test(row.digest));
    for (const id of [row.agent_id, claim.threadId, claim.runId])
      check(/^[a-f0-9-]{36}$/i.test(id));
    const dir = path.join(root, '.data/sessions/app', row.agent_id, claim.threadId);
    const name = `${claim.runId}-${claim.fence}.jsonl`;
    const attempt = path.join(dir, 'attempts', name),
      snapshot = path.join(dir, 'snapshots', name);
    check(row.attempt_path === (aliased ? snapshot : attempt) && row.snapshot_path === snapshot);
    const references = db
      .prepare(
        `SELECT path FROM app_context_heads UNION ALL
      SELECT session_path FROM app_threads WHERE session_path IS NOT NULL UNION ALL
      SELECT attempt_path FROM app_native_attempts WHERE run_id != ? UNION ALL
      SELECT snapshot_path FROM app_native_attempts`,
      )
      .iterate(claim.runId) as Iterable<{ path: string }>;
    for (const ref of references)
      if (ref.path) {
        check(path.resolve(root, ref.path) !== attempt && path.resolve(ref.path) !== attempt);
      }
    return { attempt, snapshot, digest: row.digest };
  }

  private async retire(claim: WorkerClaim, signal: AbortSignal) {
    const { root, db } = this.store;
    check(!db.inTransaction);
    // Local-only answers and refused requests may never open a native session.
    if (!db.prepare('SELECT 1 FROM app_native_attempts WHERE run_id=?').get(claim.runId)) return;
    const { attempt, snapshot, digest } = this.candidate(claim);
    const { seen, parents } = await inventory(root, signal);
    check(!parents.has(attempt));
    const bytes = await compare(attempt, snapshot, digest, seen, signal);
    signal.throwIfAborted();
    // No asynchronous boundary from here to unlink. Only the service writer owns this tree.
    check(!db.inTransaction && db.pragma('journal_mode', { simple: true }) === 'wal');
    const prior = db.pragma('synchronous', { simple: true });
    check(typeof prior === 'number' && prior >= 1);
    const validate = (aliased: boolean) => {
      const now = this.candidate(claim, aliased);
      check(now.attempt === attempt && now.snapshot === snapshot && now.digest === digest);
      for (const [file, identity] of seen) check(stamp(stat(file)) === identity);
    };
    try {
      if (prior < 2) db.pragma('synchronous=FULL');
      check(Number(db.pragma('synchronous', { simple: true })) >= 2);
      db.transaction(() => {
        validate(false);
        check(
          db
            .prepare(
              `UPDATE app_native_attempts SET attempt_path=snapshot_path
          WHERE run_id=? AND state='published' AND attempt_path=? AND snapshot_path=? AND digest=?`,
            )
            .run(claim.runId, attempt, snapshot, digest).changes === 1,
        );
      }).immediate();
    } finally {
      if (prior === 1) db.pragma('synchronous=NORMAL');
    }
    // A crash between these transactions leaves an extra copy, never a missing DB reference.
    check(!db.inTransaction);
    db.transaction(() => {
      validate(true);
      fs.unlinkSync(attempt);
      syncDirectory(path.dirname(attempt));
    }).immediate();
    logEvent('info', 'native_copy_retired', { logicalBytes: bytes });
  }
}
