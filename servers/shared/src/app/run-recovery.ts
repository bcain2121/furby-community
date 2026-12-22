import { hasRemovedContent } from './deleted-context.js';
import type { AppRun, AppStore } from './store.js';
import { getDevice } from './devices.js';
import { AppError } from './errors.js';
import { stableOperationId } from './access.js';
import {
  RUN_RECOVERY_LIMITS,
  runRetryRequestSchema,
  type RunRecoveryView,
} from './run-recovery-contracts.js';
type Safety = { covered: number; unknown: number; settled: number };
type Link = { original_run_id: string; retry_run_id: string };
type Request = Link & { request_key: string };
const uncertain = new Set([
  'preparing',
  'dispatching',
  'uncertain',
  'committing',
  'started',
  'running',
  'ready-read',
  'ready-granted',
]);
const confirmed = new Set(['committed', 'accepted', 'confirmed', 'succeeded']);
/** Prospective proof only. Absence of old/pruned events is never evidence of no effects. */
export class AppRunRecovery {
  private readonly unpersistedUnknown = new Set<string>();
  constructor(private readonly store: AppStore) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS app_run_retry_safety(run_id TEXT PRIMARY KEY REFERENCES app_runs(id),covered INTEGER NOT NULL DEFAULT 0,unknown INTEGER NOT NULL DEFAULT 0,settled INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS app_run_retries(original_run_id TEXT PRIMARY KEY REFERENCES app_runs(id),retry_run_id TEXT NOT NULL UNIQUE REFERENCES app_runs(id),created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_run_retry_requests(request_key TEXT PRIMARY KEY,original_run_id TEXT NOT NULL REFERENCES app_runs(id),retry_run_id TEXT NOT NULL REFERENCES app_runs(id),device_id TEXT NOT NULL REFERENCES app_devices(id),created_at TEXT NOT NULL);`);
  }
  begin(runId: string) {
    this.store.claims.assertWorker(runId);
    this.store.db
      .prepare('INSERT OR IGNORE INTO app_run_retry_safety(run_id) VALUES(?)')
      .run(runId);
  }
  observe(runId: string, state: 'no-effects' | 'unknown') {
    if (state === 'unknown') {
      this.unpersistedUnknown.add(runId);
      // An old/aborted callback may only make its own run more conservative, never widen another run.
      const changed = this.store.db
        .prepare(
          `INSERT INTO app_run_retry_safety(run_id,unknown) VALUES(?,1)
        ON CONFLICT(run_id) DO UPDATE SET unknown=1 WHERE unknown=0`,
        )
        .run(runId);
      this.unpersistedUnknown.delete(runId);
      const source = this.store.db.prepare('SELECT status FROM app_runs WHERE id=?').get(runId) as {
        status: string;
      };
      if (changed.changes && ['failed', 'interrupted'].includes(source.status)) {
        const run = this.store.run(runId);
        this.store.event('run.updated', run, run.agentId, run.threadId, run.id);
      }
      return;
    }
    this.store.claims.assertWorker(runId);
    if (this.unpersistedUnknown.has(runId)) return;
    if (this.store.run(runId).status !== 'running')
      throw new AppError(409, 'This execution is no longer running');
    this.store.db
      .prepare(
        'UPDATE app_run_retry_safety SET covered=1 WHERE run_id=? AND unknown=0 AND settled=0',
      )
      .run(runId);
  }
  seal(runId: string) {
    this.store.claims.assertWorker(runId);
    if (!['running', 'cancel_requested'].includes(this.store.run(runId).status))
      throw new AppError(409, 'A completed execution cannot acquire a new retry proof');
    this.store.db
      .prepare('UPDATE app_run_retry_safety SET settled=1,unknown=max(unknown,?) WHERE run_id=?')
      .run(this.unpersistedUnknown.has(runId) ? 1 : 0, runId);
    this.unpersistedUnknown.delete(runId);
  }
  retryOf(runId: string) {
    return (
      (
        this.store.db
          .prepare('SELECT original_run_id FROM app_run_retries WHERE retry_run_id=?')
          .get(runId) as { original_run_id: string } | undefined
      )?.original_run_id ?? null
    );
  }
  private has(table: string) {
    return !!this.store.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
      .get(table);
  }
  private classification(runId: string): RunRecoveryView['classification'] {
    const safety = this.store.db
      .prepare('SELECT * FROM app_run_retry_safety WHERE run_id=?')
      .get(runId) as Safety | undefined;
    if (!safety || this.unpersistedUnknown.has(runId)) return 'unknown';
    const operations: { status: string }[] = [];
    if (this.has('app_file_effects'))
      operations.push(
        ...(this.store.db
          .prepare('SELECT status FROM app_file_effects WHERE run_id=?')
          .all(runId) as { status: string }[]),
      );
    if (this.has('app_gmail_actions'))
      operations.push(
        ...(this.store.db
          .prepare(
            'SELECT a.status FROM app_gmail_actions a JOIN app_gmail_drafts d ON d.id=a.draft_id WHERE d.run_id=?',
          )
          .all(runId) as { status: string }[]),
      );
    if (this.has('app_composio_actions'))
      operations.push(
        ...(this.store.db
          .prepare('SELECT status FROM app_composio_actions WHERE source_run=?')
          .all(runId) as { status: string }[]),
      );
    if (this.has('app_connection_calls'))
      operations.push(
        ...(this.store.db
          .prepare('SELECT status FROM app_connection_calls WHERE run_id=?')
          .all(runId) as { status: string }[]),
      );
    if (operations.some((o) => uncertain.has(o.status))) return 'uncertain';
    if (operations.some((o) => confirmed.has(o.status))) return 'confirmed';
    const saved = [
      ['app_artifact_versions', 'run_id'],
      ['app_gmail_drafts', 'run_id'],
      ['app_chat_questions', 'run_id'],
      ['app_directory_requests', 'run_id'],
      ['app_learning', 'source_run_id'],
      ['app_environment_setups', 'run_id'],
      ['app_tasks', 'source_run_id'],
      ['app_rule_drafts', 'run_id'],
    ];
    if (
      saved.some(
        ([table, column]) =>
          this.has(table) &&
          !!this.store.db.prepare(`SELECT 1 FROM ${table} WHERE ${column}=? LIMIT 1`).get(runId),
      )
    )
      return 'confirmed';
    return safety?.covered && safety.settled && !safety.unknown && !operations.length
      ? 'none'
      : 'unknown';
  }
  view(run: AppRun): RunRecoveryView | undefined {
    if (
      !['failed', 'interrupted'].includes(run.status) ||
      run.origin !== 'owner' ||
      this.store.thread(run.threadId).kind !== 'main' ||
      run.taskId ||
      this.store.isBrowserHandoffContinuationRun(run.id)
    )
      return undefined;
    const link = this.store.db
      .prepare('SELECT * FROM app_run_retries WHERE original_run_id=?')
      .get(run.id) as Link | undefined;
    const classification = this.classification(run.id);
    if (link)
      return {
        state: 'already-retried',
        classification,
        reason: 'A retry of this saved message is already accepted.',
        retryRunId: link.retry_run_id,
      };
    const block = (reason: string): RunRecoveryView => ({
      state: 'blocked',
      classification,
      reason,
      retryRunId: null,
    });

    if (hasRemovedContent(this.store.db, run.id))
      return block('This conversation item was deleted. Write a new message instead.');
    if (this.store.agent(run.agentId).status !== 'active')
      return block('This identity is paused or archived. Its saved work is kept.');
    if (classification === 'uncertain')
      return block(
        'An earlier action may still have happened. Check its saved result before repeating work.',
      );
    if (classification === 'confirmed')
      return block(
        'Saved work or an action already exists. Inspect it before repeating this request.',
      );
    if (classification !== 'none')
      return block(
        'Couldn’t confirm whether this request already changed anything. Check its saved work before trying again.',
      );
    const count = (
      this.store.db
        .prepare('SELECT count(*) AS n FROM app_run_attachments WHERE run_id=?')
        .get(run.id) as { n: number }
    ).n;
    const files = this.store.attachments.forRun(run.id);
    if (
      files.length !== count ||
      files.some((f) => f.referenceStatus !== 'active' || f.availability !== 'available')
    )
      return block(
        'An original attachment is unavailable or its sharing changed. Review the saved files first.',
      );
    if (
      (
        this.store.db.prepare('SELECT count(*) AS n FROM app_run_retry_requests').get() as {
          n: number;
        }
      ).n >= RUN_RECOVERY_LIMITS.requests
    )
      return block('Retry history is full. Your saved work is kept.');
    return {
      state: 'eligible',
      classification: 'none',
      reason: 'This reply stopped before starting any work. Try the same saved message again.',
      retryRunId: null,
    };
  }
  private device(deviceId: string) {
    if (getDevice(this.store, deviceId).status !== 'active')
      throw new AppError(401, 'Pair this device again before retrying work');
  }
  receipt(originalRunId: string, requestKey: string, deviceId: string) {
    this.device(deviceId);
    const row = this.store.db
      .prepare('SELECT * FROM app_run_retry_requests WHERE request_key=? AND original_run_id=?')
      .get(requestKey, originalRunId) as Request | undefined;
    if (!row) throw new AppError(404, 'No accepted retry was found for this saved request');
    return { requestKey, originalRunId, run: this.store.run(row.retry_run_id), created: false };
  }
  retry(originalRunId: string, raw: unknown, deviceId: string) {
    const { requestKey } = runRetryRequestSchema.parse(raw);
    return this.store.db.transaction(() => {
      this.device(deviceId);
      const prior = this.store.db
        .prepare('SELECT * FROM app_run_retry_requests WHERE request_key=?')
        .get(requestKey) as Request | undefined;
      if (prior) {
        if (prior.original_run_id !== originalRunId)
          throw new AppError(409, 'This retry key belongs to another saved message');
        return this.receipt(originalRunId, requestKey, deviceId);
      }
      if (
        (
          this.store.db.prepare('SELECT count(*) AS n FROM app_run_retry_requests').get() as {
            n: number;
          }
        ).n >= RUN_RECOVERY_LIMITS.requests
      )
        throw new AppError(429, 'Retry history is full. Your saved work is kept.');
      const original = this.store.run(originalRunId);
      let link = this.store.db
        .prepare('SELECT * FROM app_run_retries WHERE original_run_id=?')
        .get(originalRunId) as Link | undefined;
      let created = false;
      if (!link) {
        const eligibility = this.view(original);
        if (eligibility?.state !== 'eligible')
          throw new AppError(409, eligibility?.reason ?? 'This saved message cannot be retried');
        const files = this.store.attachments.forRun(originalRunId).map((f) => f.id);
        const replyToMessageId = this.store.chatInteractions.replyToMessageIdForRun(originalRunId);
        const admitted = this.store.admit(
          original.threadId,
          original.input,
          stableOperationId('owner-run-retry:' + originalRunId + ':' + requestKey),
          {
            ...(files.length ? { attachmentVersionIds: files } : {}),
            ...(replyToMessageId ? { replyToMessageId } : {}),
          },
        );
        if (!admitted.created || admitted.run.id === originalRunId)
          throw new AppError(409, 'This retry key conflicts with another saved request');
        link = { original_run_id: originalRunId, retry_run_id: admitted.run.id };
        this.store.db
          .prepare('INSERT INTO app_run_retries VALUES(?,?,?)')
          .run(originalRunId, link.retry_run_id, new Date().toISOString());
        created = admitted.created;
      }
      this.store.db
        .prepare('INSERT INTO app_run_retry_requests VALUES(?,?,?,?,?)')
        .run(requestKey, originalRunId, link.retry_run_id, deviceId, new Date().toISOString());
      this.store.event(
        'run.updated',
        this.store.run(originalRunId),
        original.agentId,
        original.threadId,
        originalRunId,
      );
      return { requestKey, originalRunId, run: this.store.run(link.retry_run_id), created };
    })();
  }
}
