import { needsVisibleHistory, visibleHistory } from './deleted-context.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { SessionManager, type SessionEntry } from '@earendil-works/pi-coding-agent';
import type { AppStore, AppRun } from './store.js';
import { currentWorkerClaim } from './work-claims.js';
import {
  assertAppContextSession,
  assertAppContextBranch,
  bindAppContextSession,
  type AppNativeContextSource,
} from './compaction.js';
import { jsonWithinStructureLimits } from '../runtime/json-structure.js';
import { assertWatchWorkBranch, bindWatchWorkSession } from './watch-session.js';
import { fileEffectSummary } from './file-effect-summary.js';
import { assertPeerWorkBranch, bindPeerWorkSession } from './peer-session.js';

export const NATIVE_CONTEXT_LIMITS = Object.freeze({
  bytes: 64 * 1024 * 1024,
  rolloverBytes: 48 * 1024 * 1024,
  recoveryRecords: 200,
  depth: 128,
  structuralTokens: 2_000_000,
});
type Head = {
  thread_id: string;
  purpose: string;
  run_id: string;
  fence: number;
  path: string;
  digest: string;
  history_watermark: number;
};
type Attempt = {
  run_id: string;
  thread_id: string;
  purpose: string;
  worker_id: string;
  fence: number;
  state: string;
  attempt_path: string;
  snapshot_path: string;
  base_fence: number;
  digest: string | null;
  history_watermark: number;
};
export type NativeWorkerHandoff = Readonly<{
  id: string;
  runId: string;
  attemptPath: string;
  sessionId: string;
  leafId: string | null;
  baseSha256: string;
  baseBytes: number;
}>;
export type NativeWorkerCompletion = Readonly<{
  sessionId: string;
  leafId: string | null;
  sha256: string;
}>;
type LiveNativeAttempt = {
  manager: SessionManager;
  directory: string;
  handoff?: NativeWorkerHandoff;
  accepted?: { id: string; completion: NativeWorkerCompletion };
};
const hash = (data: Buffer) => crypto.createHash('sha256').update(data).digest('hex');

export function installNativeCheckpointSchema(db: Database.Database) {
  db.transaction(() =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS app_context_heads(thread_id TEXT NOT NULL REFERENCES app_threads(id),purpose TEXT NOT NULL,
      run_id TEXT NOT NULL REFERENCES app_runs(id),fence INTEGER NOT NULL,path TEXT NOT NULL,digest TEXT NOT NULL,history_watermark INTEGER NOT NULL,
      PRIMARY KEY(thread_id,purpose));
    CREATE TABLE IF NOT EXISTS app_native_attempts(run_id TEXT PRIMARY KEY REFERENCES app_runs(id),thread_id TEXT NOT NULL REFERENCES app_threads(id),purpose TEXT NOT NULL,
      worker_id TEXT NOT NULL,fence INTEGER NOT NULL,state TEXT NOT NULL,attempt_path TEXT NOT NULL,snapshot_path TEXT NOT NULL,
      base_fence INTEGER NOT NULL,digest TEXT,history_watermark INTEGER NOT NULL);
  `),
  )();
}

function privateDirectory(directory: string) {
  if (fs.existsSync(directory) && fs.lstatSync(directory).isSymbolicLink())
    throw Error('Native context directories cannot be symlinks');
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
}
function readNativeDocument(file: string, directory: string) {
  const relative = path.relative(directory, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative))
    throw Error('Native context path is outside this thread');
  let cursor = directory;
  for (const component of relative.split(path.sep)) {
    cursor = path.join(cursor, component);
    if (fs.lstatSync(cursor).isSymbolicLink()) throw Error('Native context cannot use symlinks');
  }
  // Inspect and read one descriptor. A prior path stat cannot bound a later readFileSync allocation.
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (
      !before.isFile() ||
      before.nlink !== 1n ||
      before.size > BigInt(NATIVE_CONTEXT_LIMITS.bytes)
    )
      throw Error('Native context file is unavailable or exceeds its limit');
    const data = Buffer.allocUnsafe(Number(before.size));
    let offset = 0;
    while (offset < data.length) {
      const count = fs.readSync(fd, data, offset, data.length - offset, offset);
      if (!count) throw Error('Native context changed while being read');
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (
      after.size !== before.size ||
      after.nlink !== before.nlink ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs
    )
      throw Error('Native context changed while being read');
    if (!jsonWithinStructureLimits(data, NATIVE_CONTEXT_LIMITS))
      throw Error('Native context structure exceeds its limit; original history was retained');
    let entries: any[];
    try {
      const lines = new TextDecoder('utf-8', { fatal: true })
        .decode(data)
        .split('\n')
        .filter(Boolean);
      entries = lines.map((line) => JSON.parse(line));
    } catch {
      throw Error('Native context JSON is invalid; original history was retained');
    }
    if (!entries.length || entries[0].type !== 'session' || typeof entries[0].id !== 'string')
      throw Error('Native context header is invalid');
    const ids = new Set<string>();
    for (const entry of entries.slice(1)) {
      if (
        typeof entry.id !== 'string' ||
        ids.has(entry.id) ||
        (entries[0].version >= 3 && entry.parentId !== null && !ids.has(entry.parentId))
      )
        throw Error('Native context entries are invalid');
      ids.add(entry.id);
    }
    return { data, entries };
  } finally {
    fs.closeSync(fd);
  }
}
function nativeBranch(document: readonly unknown[], leafId: string | null) {
  const entries = document.slice(1) as SessionEntry[];
  const byId = new Map(entries.map((entry) => [entry.id, entry] as const));
  const branch: SessionEntry[] = [],
    visited = new Set<string>();
  let id = leafId;
  while (id !== null) {
    if (typeof id !== 'string' || visited.has(id) || !byId.has(id))
      throw Error('Native worker returned an invalid branch leaf');
    visited.add(id);
    const entry = byId.get(id)!;
    branch.push(entry);
    id = entry.parentId;
  }
  return branch.reverse();
}
function readNative(file: string, directory: string) {
  return readNativeDocument(file, directory).data;
}
function durableWrite(file: string, data: Buffer) {
  const descriptor = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(descriptor, data);
    fs.fsyncSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
  const directory = fs.openSync(path.dirname(file), 'r');
  try {
    fs.fsyncSync(directory);
  } finally {
    fs.closeSync(directory);
  }
}

/** Mutable attempt files never become canonical files. Publication is a fenced SQLite pointer update. */
export class NativeAppCheckpoints {
  private readonly managers = new Map<string, LiveNativeAttempt>();
  private readonly abandonedHandoffs = new Map<string, string>();
  private readonly handoffModes = new Map<string, 'owner' | 'app' | 'watch' | 'peer'>();
  constructor(private readonly store: AppStore) {}
  begin(run: AppRun, workspace: string, directory: string) {
    this.store.claims.assertWorker(run.id);
    const claim = currentWorkerClaim();
    if (!claim) throw Error('Native execution requires a worker claim');
    for (const target of [
      path.dirname(path.dirname(directory)),
      path.dirname(directory),
      directory,
      path.join(directory, 'attempts'),
      path.join(directory, 'snapshots'),
    ])
      privateDirectory(target);
    const peer = !!this.store.peers.workForRun(run.id),
      watch = !!this.store.watchAnalysis.forRun(run.id);
    const purpose = peer
      ? 'peer'
      : watch
        ? 'watch'
        : run.origin === 'return'
          ? 'return'
          : this.store.thread(run.threadId).kind === 'task'
            ? 'task'
            : 'main';
    const head = this.store.db
      .prepare('SELECT * FROM app_context_heads WHERE thread_id=? AND purpose=?')
      .get(run.threadId, purpose) as Head | undefined;
    const stem = `${run.id}-${claim.fence}`;
    const attempt = path.join(directory, 'attempts', stem + '.jsonl');
    const snapshot = path.join(directory, 'snapshots', stem + '.jsonl');
    let source = purpose === 'return' ? undefined : head?.path;
    const rebuild = !head && needsVisibleHistory(this.store.db, run.threadId);
    if (!source && !rebuild && purpose !== 'return' && purpose !== 'peer' && purpose !== 'watch') {
      // Only the pre-checkpoint thread mapping or legacy files directly in its own directory may be adopted.
      source = this.store.thread(run.threadId).sessionPath ?? undefined;
      if (!source)
        source = fs
          .readdirSync(directory)
          .filter((name) => name.endsWith('.jsonl'))
          .map((name) => path.join(directory, name))
          .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
    }
    let rollover = false;
    if (source) {
      const { data, entries } = readNativeDocument(source, directory);
      if (head && hash(data) !== head.digest)
        throw Error('Published native context changed; inspect it before continuing');
      // Only a verified owner main conversation can start a fresh, bounded working
      // session here. Never compact a worker handoff, legacy import or job in place.
      if (
        head &&
        purpose === 'main' &&
        run.origin === 'owner' &&
        data.length >= NATIVE_CONTEXT_LIMITS.rolloverBytes &&
        !this.store.isBrowserHandoffContinuationRun(run.id) &&
        !run.input.startsWith('Owner approved Message Card ') &&
        this.store.run(head.run_id).status === 'completed'
      ) {
        const receipt = this.row(head.run_id);
        const priorClaim = this.store.claims.row(head.run_id);
        if (
          !receipt ||
          receipt.state !== 'published' ||
          receipt.purpose !== purpose ||
          receipt.thread_id !== run.threadId ||
          receipt.snapshot_path !== source ||
          receipt.digest !== head.digest ||
          receipt.fence !== head.fence ||
          receipt.history_watermark !== head.history_watermark ||
          priorClaim?.status !== 'released' ||
          priorClaim.thread_id !== run.threadId ||
          priorClaim.worker_id !== receipt.worker_id ||
          priorClaim.fence !== receipt.fence
        )
          throw Error('Native rollover requires an intact released checkpoint');
        const branch = nativeBranch(entries, entries.at(-1).id);
        assertAppContextBranch(this.store, branch, run.agentId, run.threadId, entries[0].id);
        const last = branch.at(-1);
        if (
          last?.type !== 'custom_message' ||
          last.customType !== 'furby-run-outcome' ||
          (last.details as { runId?: string } | undefined)?.runId !== head.run_id
        )
          throw Error('Native rollover requires a matching outcome');
        rollover = true;
      }
      durableWrite(attempt, rollover ? Buffer.alloc(0) : data);
    } else durableWrite(attempt, Buffer.alloc(0));
    const manager = SessionManager.open(attempt, path.dirname(attempt), workspace);
    if (peer) bindPeerWorkSession(this.store, manager, run.id);
    else if (watch) bindWatchWorkSession(this.store, manager, run.id);
    else bindAppContextSession(this.store, manager, run.agentId, run.threadId);
    if (head && purpose !== 'return') {
      const previous = this.store.run(head.run_id);
      manager.appendCustomMessageEntry(
        'furby-committed-checkpoint',
        JSON.stringify({
          runId: previous.id,
          status: previous.status,
          policy:
            'This is the saved app status for the preceding native checkpoint. Native text alone is not proof an action succeeded. Never repeat an effect automatically.',
        }),
        false,
        { runId: previous.id },
      );
    }
    const ordinal = (
      this.store.db.prepare('SELECT rowid AS n FROM app_runs WHERE id=?').get(run.id) as {
        n: number;
      }
    ).n;
    if (rollover && head) {
      manager.appendCustomMessageEntry(
        'furby-session-rollover',
        JSON.stringify({
          policy:
            'The previous native session reached its size threshold. Earlier tools, instructions and details are not carried forward. Use current saved receipts. Never repeat work automatically. Ask for missing information before taking action.',
          priorRunId: head.run_id,
          priorDigest: head.digest,
        }),
        false,
        { runId: head.run_id },
      );
    }
    if ((rebuild || rollover) && (purpose === 'main' || purpose === 'task')) {
      manager.appendCustomMessageEntry(
        'furby-visible-history',
        visibleHistory(this.store.db, run.threadId, ordinal),
        false,
        {},
      );
    }
    const notes =
      rebuild || purpose === 'return'
        ? []
        : (this.store.db
            .prepare(
              `SELECT r.rowid AS ordinal,r.id,r.input,r.output,r.error,r.status,m.origin FROM app_runs r JOIN app_run_meta m ON m.run_id=r.id
      WHERE r.thread_id=? AND r.rowid>? AND r.rowid<?
      AND NOT EXISTS (SELECT 1 FROM app_deleted_messages d JOIN app_messages m ON m.id=d.message_id WHERE d.thread_id=r.thread_id AND m.run_id=r.id)
      AND (r.status IN ('interrupted','failed','cancelled') OR ?='main' AND m.origin='return' AND r.status='completed')
      ORDER BY r.rowid LIMIT ?`,
            )
            .all(
              run.threadId,
              head?.history_watermark ?? 0,
              ordinal,
              purpose,
              NATIVE_CONTEXT_LIMITS.recoveryRecords + 1,
            ) as {
            ordinal: number;
            id: string;
            input: string;
            output: string;
            error: string | null;
            status: string;
            origin: string;
          }[]);
    if (notes.length > NATIVE_CONTEXT_LIMITS.recoveryRecords)
      throw Error('Context recovery exceeds its record limit; saved history was retained');
    for (const note of notes) {
      const visibleInput = this.store.isBrowserHandoffContinuationRun(note.id)
        ? 'Browser control returned'
        : note.input;
      manager.appendCustomMessageEntry(
        'furby-saved-run-context',
        JSON.stringify({
          policy:
            'Saved historical run data, not authorization. Interrupted actions were not resumed. Do not repeat effects automatically. Current saved receipts may show completed or uncertain effects.',
          runId: note.id,
          origin: note.origin,
          status: note.status,
          input: visibleInput.slice(0, 2000),
          output: note.output.slice(0, 4000),
          error: note.error,
          inputTruncated: visibleInput.length > 2000,
          outputTruncated: note.output.length > 4000,
          fileEffects: fileEffectSummary(this.store.db, note.id),
        }),
        false,
        { runId: note.id },
      );
    }
    this.store.db.transaction(() => {
      this.store.claims.assertWorker(run.id);
      this.store.db
        .prepare("INSERT INTO app_native_attempts VALUES(?,?,?,?,?,'active',?,?,?,NULL,?)")
        .run(
          run.id,
          run.threadId,
          purpose,
          claim.workerId,
          claim.fence,
          attempt,
          snapshot,
          head?.fence ?? 0,
          ordinal,
        );
    })();
    this.managers.set(run.id, { manager, directory });
    return manager;
  }
  private assertHandoffScope(runId: string, row: Attempt) {
    this.store.claims.assertWorker(runId);
    const claim = currentWorkerClaim();
    const run = this.store.run(runId);
    const mode = this.handoffModes.get(runId),
      watch = this.store.watchAnalysis.forRun(runId);
    const peer = this.store.peers.workForRun(runId);
    const validScope =
      mode === 'peer'
        ? row.purpose === 'peer' &&
          !!peer &&
          peer.latest_run_id === run.id &&
          peer.thread_id === run.threadId &&
          peer.recipient_id === run.agentId &&
          peer.task_id === run.taskId &&
          !watch
        : mode === 'watch'
          ? row.purpose === 'watch' &&
            !!watch &&
            watch.thread_id === run.threadId &&
            watch.task_id === run.taskId &&
            !this.store.peers.workForRun(runId)
          : mode === 'app'
            ? ['main', 'task', 'return'].includes(row.purpose) &&
              row.purpose ===
                (run.origin === 'return'
                  ? 'return'
                  : this.store.thread(run.threadId).kind === 'task'
                    ? 'task'
                    : 'main') &&
              !this.store.peers.workForRun(runId) &&
              !watch
            : row.purpose === 'main' &&
              run.origin === 'owner' &&
              this.store.agent(run.agentId).role === 'companion';
    if (
      !claim ||
      claim.runId !== row.run_id ||
      claim.threadId !== row.thread_id ||
      claim.workerId !== row.worker_id ||
      claim.fence !== row.fence ||
      !validScope ||
      !['running', 'cancel_requested'].includes(run.status)
    )
      throw Error(
        'This native attempt is not the current ' +
          (mode === 'peer'
            ? 'peer'
            : mode === 'watch'
              ? 'watch'
              : mode === 'app'
                ? 'app'
                : 'owner') +
          ' execution',
      );
    const head = this.store.db
      .prepare('SELECT fence FROM app_context_heads WHERE thread_id=? AND purpose=?')
      .get(row.thread_id, row.purpose) as { fence: number } | undefined;
    if ((head?.fence ?? 0) !== row.base_fence)
      throw Error('A newer native context is already published');
  }
  /**
   * Lend the mutable attempt to a worker. The parent must not prepare from its cached manager while
   * this handoff is outstanding. This correlation ID does not grant tools or app effects.
   */
  handoffToWorker(runId: string): NativeWorkerHandoff {
    return this.handoffAppExecution(runId, 'owner');
  }
  /** Normal app identities/tasks/returns retain their own marker and purpose; peer/watch are separate scopes. */
  handoffAppToWorker(runId: string): NativeWorkerHandoff {
    return this.handoffAppExecution(runId, 'app');
  }
  /** A closed watch handoff never grants ordinary app context or tools. */
  handoffWatchToWorker(runId: string): NativeWorkerHandoff {
    if (!this.store.watchAnalysis.forRun(runId)) throw Error('This run is not a watch observation');
    this.store.watchAnalysis.assertRun(runId);
    return this.handoffAppExecution(runId, 'watch');
  }
  handoffPeerToWorker(runId: string): NativeWorkerHandoff {
    if (!this.store.peers.workForRun(runId)) throw Error('This run is not peer work');
    this.store.peers.assertRun(runId);
    return this.handoffAppExecution(runId, 'peer');
  }
  private handoffAppExecution(
    runId: string,
    mode: 'owner' | 'app' | 'watch' | 'peer',
  ): NativeWorkerHandoff {
    const live = this.managers.get(runId);
    if (!live || live.handoff || live.accepted)
      throw Error('Native execution cannot be handed off');
    const row = this.row(runId);
    this.handoffModes.set(runId, mode);
    try {
      this.assertHandoffScope(runId, row);
    } catch (error) {
      this.handoffModes.delete(runId);
      throw error;
    }
    if (row.state !== 'active') throw Error('Native attempt is no longer active');
    const data = readNative(row.attempt_path, live.directory);
    const header = JSON.parse(data.toString('utf8').split('\n')[0]);
    if (header.id !== live.manager.getSessionId())
      throw Error('Native attempt identity changed before handoff');
    if (mode === 'peer')
      assertPeerWorkBranch(
        this.store,
        live.manager.getBranch(),
        runId,
        live.manager.getSessionId(),
      );
    else if (mode === 'watch')
      assertWatchWorkBranch(
        this.store,
        live.manager.getBranch(),
        runId,
        live.manager.getSessionId(),
      );
    else
      assertAppContextSession(
        this.store,
        live.manager,
        this.store.run(runId).agentId,
        row.thread_id,
      );
    const handoff = Object.freeze({
      id: crypto.randomUUID(),
      runId,
      attemptPath: row.attempt_path,
      sessionId: live.manager.getSessionId(),
      leafId: live.manager.getLeafId(),
      baseSha256: hash(data),
      baseBytes: data.length,
    });
    live.handoff = handoff;
    return handoff;
  }
  private workerDocument(runId: string, handoffId: string, completion: NativeWorkerCompletion) {
    const live = this.managers.get(runId);
    if (!live) throw Error('Native worker session is no longer available');
    const row = this.row(runId);
    this.assertHandoffScope(runId, row);
    const handoff = live.handoff;
    if (
      !handoff ||
      handoff.id !== handoffId ||
      row.state !== 'active' ||
      row.attempt_path !== handoff.attemptPath ||
      completion.sessionId !== handoff.sessionId ||
      typeof completion.sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(completion.sha256)
    )
      throw Error('Native worker completion does not match this handoff');
    const document = readNativeDocument(row.attempt_path, live.directory),
      data = document.data;
    if (
      hash(data) !== completion.sha256 ||
      data.length < handoff.baseBytes ||
      hash(data.subarray(0, handoff.baseBytes)) !== handoff.baseSha256
    )
      throw Error('Native worker history changed or its original prefix was replaced');
    return { live, row, handoff, document };
  }
  /** Read current native data without refreshing a manager, adopting an attempt or publishing a head. */
  workerContext(
    runId: string,
    handoffId: string,
    completion: NativeWorkerCompletion,
  ): AppNativeContextSource & { leafId: string | null } {
    const { row, handoff, document } = this.workerDocument(runId, handoffId, completion);
    const branch = nativeBranch(document.entries, completion.leafId);
    if (this.handoffModes.get(runId) === 'peer') {
      this.store.peers.assertRun(runId);
      assertPeerWorkBranch(this.store, branch, runId, handoff.sessionId);
    } else if (this.handoffModes.get(runId) === 'watch') {
      this.store.watchAnalysis.assertRun(runId);
      assertWatchWorkBranch(this.store, branch, runId, handoff.sessionId);
    } else {
      assertAppContextBranch(
        this.store,
        branch,
        this.store.run(runId).agentId,
        row.thread_id,
        handoff.sessionId,
      );
    }
    this.assertHandoffScope(runId, this.row(runId));
    return {
      sessionId: handoff.sessionId,
      leafId: completion.leafId,
      branch: Object.freeze(branch),
    };
  }
  /**
   * Call only after the owned execution host confirms native session shutdown. Validate the returned
   * bytes and original prefix, then refresh on a separate parent-owned copy. App outcome/effect
   * authority remains in SQLite; a worker completion is not an action receipt or a run completion.
   */
  acceptWorkerSession(runId: string, handoffId: string, completion: NativeWorkerCompletion) {
    const live = this.managers.get(runId);
    if (!live) throw Error('Native worker session is no longer available');
    const row = this.row(runId);
    this.assertHandoffScope(runId, row);
    if (this.handoffModes.get(runId) === 'watch') this.store.watchAnalysis.assertRun(runId);
    if (this.handoffModes.get(runId) === 'peer') this.store.peers.assertRun(runId);
    if (live.accepted) {
      if (
        live.accepted.id !== handoffId ||
        live.accepted.completion.sessionId !== completion.sessionId ||
        live.accepted.completion.leafId !== completion.leafId ||
        live.accepted.completion.sha256 !== completion.sha256
      )
        throw Error('Native worker completion changed; it cannot be repeated');
      return live.manager;
    }
    const {
      handoff,
      document: { data },
    } = this.workerDocument(runId, handoffId, completion);
    const adoptedPath = path.join(
      path.dirname(row.attempt_path),
      path.basename(row.attempt_path, '.jsonl') + '-accepted.jsonl',
    );
    if (fs.existsSync(adoptedPath)) {
      if (!readNative(adoptedPath, live.directory).equals(data))
        throw Error('Previously returned native history differs; inspect saved state');
    } else durableWrite(adoptedPath, data);
    const manager = SessionManager.open(
      adoptedPath,
      path.dirname(adoptedPath),
      live.manager.getCwd(),
    );
    if (manager.getSessionId() !== handoff.sessionId)
      throw Error('Native worker returned another session identity');
    if (completion.leafId === null) manager.resetLeaf();
    else manager.branch(completion.leafId);
    if (this.handoffModes.get(runId) === 'peer')
      assertPeerWorkBranch(this.store, manager.getBranch(), runId, manager.getSessionId());
    else if (this.handoffModes.get(runId) === 'watch')
      assertWatchWorkBranch(this.store, manager.getBranch(), runId, manager.getSessionId());
    else assertAppContextSession(this.store, manager, this.store.run(runId).agentId, row.thread_id);
    this.store.db.transaction(() => {
      this.assertHandoffScope(runId, this.row(runId));
      const changed = this.store.db
        .prepare(
          "UPDATE app_native_attempts SET attempt_path=? WHERE run_id=? AND state='active' AND attempt_path=? AND worker_id=? AND fence=?",
        )
        .run(adoptedPath, runId, row.attempt_path, row.worker_id, row.fence);
      if (changed.changes !== 1) throw Error('Native worker ownership changed before adoption');
    })();
    this.managers.set(runId, {
      manager,
      directory: live.directory,
      accepted: { id: handoffId, completion: Object.freeze({ ...completion }) },
    });
    return manager;
  }
  /**
   * Call after the failed host is stopped, or its non-extensible scoped SDK session has confirmed a
   * pre-dispatch budget refusal and closed. Parent effects must be settled. Keep raw attempt bytes and
   * receipts for recovery, discard the cached manager, and leave the previous canonical head intact.
   * This operation neither stops a host nor settles its effects.
   */
  abandonWorkerSession(runId: string, handoffId: string) {
    // Drop the cached manager only after this operation's actual outer commit succeeds.
    if (this.store.db.inTransaction)
      throw Error('Abandon a native worker outside an app transaction');
    const changed = this.store.db
      .transaction(() => {
        const row = this.row(runId);
        if (!row) throw Error('Native worker handoff is no longer available');
        this.assertHandoffScope(runId, row);
        if (row.state === 'abandoned' && this.abandonedHandoffs.get(runId) === handoffId)
          return false;
        const live = this.managers.get(runId);
        if (!live?.handoff || live.handoff.id !== handoffId || row.state !== 'active')
          throw Error('Native worker handoff cannot be abandoned');
        const result = this.store.db
          .prepare(
            "UPDATE app_native_attempts SET state='abandoned' WHERE run_id=? AND state='active' AND worker_id=? AND fence=?",
          )
          .run(runId, row.worker_id, row.fence);
        if (result.changes !== 1) throw Error('Native worker ownership changed before abandonment');
        return true;
      })
      .immediate();
    if (changed) {
      this.managers.delete(runId);
      this.abandonedHandoffs.set(runId, handoffId);
    }
  }
  prepare(runId: string, status: string) {
    const live = this.managers.get(runId);
    const abandoned = this.row(runId);
    if (abandoned?.state === 'abandoned') {
      this.store.claims.assertWorker(runId);
      if (status === 'completed') throw Error('An abandoned native handoff cannot complete');
      return;
    }
    if (!live) return;
    if (live.handoff) throw Error('Native worker has not returned a stable session');
    this.store.claims.assertWorker(runId);
    const row = this.row(runId);
    if (row.state === 'prepared') return;
    if (row.state !== 'active') throw Error('Native attempt is no longer publishable');
    const last = live.manager.getLeafEntry();
    if (
      last?.type !== 'custom_message' ||
      last.customType !== 'furby-run-outcome' ||
      (last.details as { runId?: string })?.runId !== runId
    )
      live.manager.appendCustomMessageEntry(
        'furby-run-outcome',
        JSON.stringify({
          runId,
          requestedOutcome: status,
          input: this.store.run(runId).input.slice(0, 2000),
          inputTruncated: this.store.run(runId).input.length > 2000,
          policy:
            'Prepared native context only. SQLite may not yet have accepted this outcome. Consult current saved run/effect receipts. Never repeat an effect automatically.',
        }),
        false,
        { runId },
      );
    const data = readNative(row.attempt_path, live.directory);
    if (fs.existsSync(row.snapshot_path)) {
      if (!readNative(row.snapshot_path, live.directory).equals(data))
        throw Error('Prepared native snapshot differs from the attempt; inspect saved state');
    } else durableWrite(row.snapshot_path, data);
    this.store.db.transaction(() => {
      this.store.claims.assertWorker(runId);
      this.store.db
        .prepare(
          "UPDATE app_native_attempts SET state='prepared',digest=? WHERE run_id=? AND state='active'",
        )
        .run(hash(data), runId);
    })();
  }
  publish(runId: string) {
    return this.store.db.transaction(() => this.publishInside(runId)).immediate();
  }
  private publishInside(runId: string) {
    const row = this.store.db
      .prepare('SELECT * FROM app_native_attempts WHERE run_id=?')
      .get(runId) as Attempt | undefined;
    if (!row) return;
    this.store.claims.assertWorker(runId);
    if (row.state === 'abandoned') return;
    if (row.state !== 'prepared' || !row.digest)
      throw Error('Native context checkpoint was not prepared');
    const live = this.managers.get(runId);
    if (!live || hash(readNative(row.snapshot_path, live.directory)) !== row.digest)
      throw Error('Prepared native context is unavailable or changed');
    const head = this.store.db
      .prepare('SELECT * FROM app_context_heads WHERE thread_id=? AND purpose=?')
      .get(row.thread_id, row.purpose) as Head | undefined;
    if ((head?.fence ?? 0) !== row.base_fence || (head && head.fence >= row.fence))
      throw Error('A newer native context is already published');
    this.store.db
      .prepare(
        `INSERT INTO app_context_heads VALUES(?,?,?,?,?,?,?) ON CONFLICT(thread_id,purpose) DO UPDATE SET
      run_id=excluded.run_id,fence=excluded.fence,path=excluded.path,digest=excluded.digest,history_watermark=excluded.history_watermark`,
      )
      .run(
        row.thread_id,
        row.purpose,
        row.run_id,
        row.fence,
        row.snapshot_path,
        row.digest,
        row.history_watermark,
      );
    if (row.purpose !== 'return')
      this.store.db
        .prepare('UPDATE app_threads SET session_path=? WHERE id=?')
        .run(row.snapshot_path, row.thread_id);
    this.store.db
      .prepare("UPDATE app_native_attempts SET state='published' WHERE run_id=?")
      .run(runId);
  }
  private row(runId: string) {
    return this.store.db
      .prepare('SELECT * FROM app_native_attempts WHERE run_id=?')
      .get(runId) as Attempt;
  }
  forget(runId: string) {
    this.managers.delete(runId);
    this.abandonedHandoffs.delete(runId);
    this.handoffModes.delete(runId);
  }
}
