import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { currentWorkerClaim } from './work-claims.js';
import {
  TASK_CAPABILITY_LIMITS as LIMITS, createTaskCapabilitySchema,
  taskCapabilityDecisionSchema, taskCapabilityRequestSchema,
  type CreateTaskCapability, type TaskCapabilityDependencies, type TaskCapabilityRequest,
  type TaskCapabilityDecision, type TaskCapabilityDriverContext, type TaskCapabilityGrantOutcome,
} from './task-capability-contracts.js';

const unsettledDrivers = new Map<string, Promise<unknown>>();
const active = ['pending', 'approved', 'applying', 'uncertain', 'granted', 'resuming'];
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return '{' + Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}';
  return JSON.stringify(value);
};
export const taskCapabilityHash = (value: unknown) =>
  crypto.createHash('sha256').update(canonical(value)).digest('hex');
type Row = {
  id: string; task_id: string; agent_id: string; companion_thread_id: string;
  request_key: string; payload_hash: string; request_json: string; status: string;
  revision: number; resume_status: string; grant_key: string; continuation_key: string;
  grant_receipt_json: string | null; continuation_run_id: string | null;
  decision_key: string | null; decision_hash: string | null; decision_actor_id: string | null; decision_choice: string | null;
  lease_id: string | null; lease_until: number | null; custody_blocked: number; integrity_blocked: number; created_at: string; updated_at: string;
};

/** Integrator must install its reader-generation guard before writing this additive ledger. */
export function installTaskCapabilitySchema(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS app_task_capability_requests(
    id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES app_tasks(id),
    agent_id TEXT NOT NULL REFERENCES app_agents(id),companion_thread_id TEXT NOT NULL REFERENCES app_threads(id),
    request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,request_json TEXT NOT NULL,
    status TEXT NOT NULL,revision INTEGER NOT NULL,resume_status TEXT NOT NULL,expires_at INTEGER NOT NULL,
    grant_key TEXT NOT NULL UNIQUE,continuation_key TEXT NOT NULL UNIQUE,
    grant_receipt_json TEXT,continuation_run_id TEXT REFERENCES app_runs(id),
    decision_key TEXT UNIQUE,decision_hash TEXT,decision_actor_id TEXT,decision_choice TEXT,lease_id TEXT,lease_until INTEGER,custody_blocked INTEGER NOT NULL DEFAULT 0,integrity_blocked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS app_task_capability_one_waiting ON app_task_capability_requests(task_id)
      WHERE status IN ('pending','approved','applying','uncertain','granted','resuming')
      OR (status IN ('denied','failed','expired') AND resume_status='pending');
    CREATE INDEX IF NOT EXISTS app_task_capability_owner ON app_task_capability_requests(companion_thread_id,status,created_at);
    CREATE INDEX IF NOT EXISTS app_task_capability_recovery ON app_task_capability_requests(status,lease_until);
    CREATE INDEX IF NOT EXISTS app_task_capability_expiry ON app_task_capability_requests(status,expires_at);
    CREATE INDEX IF NOT EXISTS app_task_capability_agent ON app_task_capability_requests(agent_id);`);
}

/** Durable owner decisions and effect receipts. No model approval, provider or runner implementation. */
export class TaskCapabilityRequests {
  private stopped = false;
  private controllers = new Set<AbortController>();
  private clock: () => number;
  constructor(private store: AppStore, private deps: TaskCapabilityDependencies) {
    this.clock = deps.clock ?? Date.now;
  }
  private outside() {
    if (this.stopped || !this.store.db.open) throw new AppError(503, 'Capability worker is stopped');
    if (this.store.db.inTransaction)
      throw new AppError(409, 'Capability work must start outside an outer transaction');
  }
  private row(id: string): Row {
    const row = this.store.db.prepare('SELECT * FROM app_task_capability_requests WHERE id=?').get(id) as Row | undefined;
    if (!row) throw new AppError(404, 'Capability request not found');
    return row;
  }
  private view(row: Row): TaskCapabilityRequest {
    return taskCapabilityRequestSchema.parse({
      ...JSON.parse(row.request_json), status: row.status, revision: row.revision,
      resumeStatus: row.resume_status,
      grantReceipt: row.grant_receipt_json ? JSON.parse(row.grant_receipt_json) : null,
      continuationRunId: row.continuation_run_id, updatedAt: row.updated_at,
    });
  }
  get(id: string) { return this.view(this.row(id)); }
  getForOwner(id: string, actorId: string) {
    const request = this.get(id);
    this.deps.assertOwner(actorId, request.companionThreadId);
    return request;
  }
  getForChat(threadId: string, id: string) {
    const request = this.get(id);
    if (request.companionThreadId !== threadId) throw new AppError(404, 'Permission belongs to Companion');
    return request;
  }
  listCompanionEntries(companionThreadId: string): { id: string; createdAt: string }[] {
    return this.store.db.prepare(
      'SELECT id,created_at AS createdAt FROM app_task_capability_requests WHERE companion_thread_id=? ORDER BY rowid DESC LIMIT ?',
    ).all(companionThreadId, LIMITS.retained) as { id: string; createdAt: string }[];
  }
  hasPendingForTask(taskId: string) {
    return !!this.store.db.prepare(`SELECT 1 FROM app_task_capability_requests WHERE task_id=? AND
      (status IN ('pending','approved','applying','uncertain','granted','resuming') OR
      (status IN ('denied','failed','expired') AND resume_status='pending')) LIMIT 1`).get(taskId);
  }
  private input(row: Row): CreateTaskCapability {
    const request = this.view(row);
    return createTaskCapabilitySchema.parse({
      requestKey: row.request_key, binding: request.binding, resource: request.resource,
      argsHash: request.argsHash, reason: request.reason, expiresAt: request.expiresAt,
    });
  }
  private assertCurrent(input: CreateTaskCapability, checkExpiry = false) {
    const b = input.binding;
    if (b.source.installationId !== this.store.installationId)
      throw new AppError(409, 'Capability source belongs to another installation');
    if (checkExpiry && Date.parse(input.expiresAt) <= this.clock()) throw new AppError(409, 'Capability request expired');
    if (this.store.minionDeletions.isDeleted(b.executorId))
      throw new AppError(410, 'The requesting Minion was deleted');
    const agent = this.store.agent(b.executorId);
    if (agent.role !== 'minion' || agent.status !== 'active')
      throw new AppError(403, 'The requesting Minion is not active');
    const task = this.store.db.prepare('SELECT executor_id,thread_id,latest_run_id FROM app_tasks WHERE id=?').get(b.taskId) as
      { executor_id: string; thread_id: string; latest_run_id: string } | undefined;
    const run = this.store.run(b.runId);
    const thread = this.store.thread(b.threadId);
    const generation = this.store.db.prepare('SELECT generation FROM app_thread_fences WHERE thread_id=?').get(b.threadId) as
      { generation: number } | undefined;
    if (!task || task.executor_id !== b.executorId || task.thread_id !== b.threadId ||
      task.latest_run_id !== b.latestRunId || b.latestRunId !== b.runId ||
      run.taskId !== b.taskId || run.agentId !== b.executorId || run.threadId !== b.threadId ||
      run.origin !== 'task' || ['cancel_requested', 'cancelled'].includes(run.status) || thread.kind !== 'task' || thread.agentId !== b.executorId ||
      generation?.generation !== b.fence ||
      this.store.peers.workForRun(run.id) || this.store.peers.isPeerThread(b.threadId) ||
      this.store.watchAnalysis.forRun(run.id) || this.store.watchAnalysis.forThread(b.threadId))
      throw new AppError(409, 'Task, turn or execution scope changed', 'capability_stale');
    const driver = this.deps.drivers[input.resource.driver];
    if (!driver) throw new AppError(422, 'This capability driver is not supported');
    this.deps.assertCurrent(input); // Durable custody, NOT an old live worker lease.
  }
  private notify(row: Row) {
    const request = this.view(row);
    this.deps.onChange?.(request);
    this.deps.wake?.();
    return request;
  }
  create(value: CreateTaskCapability) {
    this.outside();
    const input = createTaskCapabilitySchema.parse(value);
    const payloadHash = taskCapabilityHash(input);
    const row = this.store.db.transaction(() => {
      this.assertCurrent(input, true);
      this.deps.drivers[input.resource.driver]!.validate(input);
      const claim = currentWorkerClaim();
      if (!claim || claim.runId !== input.binding.runId || claim.fence !== input.binding.fence ||
          !this.store.claims.current(claim) || this.store.run(claim.runId).status !== 'running')
        throw new AppError(409, 'A live task worker is required', 'worker_lease_lost');
      const prior = this.store.db.prepare('SELECT * FROM app_task_capability_requests WHERE request_key=?')
        .get(input.requestKey) as Row | undefined;
      if (prior) {
        if (prior.payload_hash !== payloadHash) throw new AppError(409, 'Capability request key conflict');
        return prior;
      }
      if (this.hasPendingForTask(input.binding.taskId)) throw new AppError(409, 'Task already has a waiting permission', 'capability_busy');
      const count = this.store.db.prepare('SELECT count(*) AS n FROM app_task_capability_requests').get() as { n: number };
      if (count.n >= LIMITS.retained) throw new AppError(429, 'Capability request ledger is full');
      const expires = Date.parse(input.expiresAt);
      if (expires > this.clock() + LIMITS.maxLifetimeMs) throw new AppError(400, 'Capability expiry is too far away');
      const companion = this.store.agents().find(a => a.role === 'companion' && a.status === 'active');
      if (!companion || this.store.agent(input.binding.executorId).parentId !== companion.id)
        throw new AppError(403, 'Permission must be routed to the actual Companion');
      const id = crypto.randomUUID(), at = new Date(this.clock()).toISOString();
      const request = {
        id, kind: 'capability-request' as const, taskId: input.binding.taskId,
        threadId: input.binding.threadId, companionThreadId: companion.mainThreadId, agentId: input.binding.executorId,
        binding: input.binding, resource: input.resource, argsHash: input.argsHash, reason: input.reason,
        expiresAt: input.expiresAt, revision: 1, reviewHash: '', status: 'pending' as const,
        resumeStatus: 'blocked' as const, grantReceipt: null, continuationRunId: null, createdAt: at, updatedAt: at,
      };
      request.reviewHash = taskCapabilityHash(request);
      this.store.db.prepare(`INSERT INTO app_task_capability_requests(
        id,task_id,agent_id,companion_thread_id,request_key,payload_hash,request_json,status,revision,resume_status,
        grant_key,continuation_key,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,'pending',1,'blocked',?,?,?,?,?)`)
        .run(id, request.taskId, request.agentId, request.companionThreadId, input.requestKey, payloadHash,
          JSON.stringify(request), crypto.randomUUID(), crypto.randomUUID(), at, at, expires);
      return this.row(id);
    }).immediate();
    return this.notify(row);
  }
  decide(id: string, value: TaskCapabilityDecision, actorId: string) {
    this.outside();
    const input = taskCapabilityDecisionSchema.parse(value), decisionHash = taskCapabilityHash(input);
    let accepted = false;
    const initial = this.row(id);
    this.deps.assertOwner(actorId, this.view(initial).companionThreadId);
    // Persist expiry/revocation before rejecting a stale decision; do not leave an unanswerable
    // pending card holding the task busy. No grant or continuation is admitted by this refresh.
    if (initial.status === 'pending') {
      const fresh = this.refresh(initial);
      if (fresh.status !== initial.status) this.notify(fresh);
    }
    const row = this.store.db.transaction(() => {
      const row = this.row(id), request = this.view(row);
      this.deps.assertOwner(actorId, request.companionThreadId);
      if (row.decision_key === input.requestKey) {
        if (row.decision_hash !== decisionHash) throw new AppError(409, 'Decision request key conflict');
        return row;
      }
      if (row.status !== 'pending' || row.revision !== input.revision || request.reviewHash !== input.reviewHash)
        throw new AppError(409, 'Permission review changed', 'capability_conflict');
      this.assertCurrent(this.input(row));
      if (input.decision === 'approve') this.deps.drivers[request.resource.driver]!.validate(this.input(row));
      if (this.store.db.prepare('SELECT 1 FROM app_task_capability_requests WHERE decision_key=?').get(input.requestKey))
        throw new AppError(409, 'Decision key already belongs to another request');
      this.store.db.prepare(`UPDATE app_task_capability_requests SET status=?,resume_status=?,revision=revision+1,
        decision_key=?,decision_hash=?,decision_actor_id=?,decision_choice=?,updated_at=? WHERE id=? AND status='pending' AND revision=?`)
        .run(input.decision === 'approve' ? 'approved' : 'denied', input.decision === 'approve' ? 'blocked' : 'pending',
          input.requestKey, decisionHash, actorId, input.decision, new Date(this.clock()).toISOString(), id, input.revision);
      accepted = true;
      return this.row(id);
    }).immediate();
    return { request: this.notify(row), accepted };
  }
  /** Cancel/scrub callers are trusted lifecycle hooks, never model tools. Already applied grants are not undone. */
  cancelForTask(taskId: string) {
    this.outside();
    const ids = this.store.db.prepare(`SELECT id FROM app_task_capability_requests WHERE task_id=? AND
      (status IN ('pending','approved','applying','uncertain','granted','resuming') OR (status IN ('denied','failed','expired') AND resume_status='pending'))`)
      .all(taskId) as { id: string }[];
    for (const { id } of ids) {
      const row = this.row(id);
      // Pending/approved have not dispatched. Once dispatched, cancellation blocks custody
      // independently; unknown effects and already committed receipts must remain recoverable.
      this.notify(['pending', 'approved'].includes(row.status)
        ? this.setStatus(id, 'cancelled') : this.blockCustody(row));
    }
    return ids.length;
  }
  deleteForAgent(agentId: string) {
    this.outside();
    // A captured in-flight row can no longer settle after deletion (lease CAS checks existence).
    return this.store.db.prepare('DELETE FROM app_task_capability_requests WHERE agent_id=?').run(agentId).changes;
  }
  scrubForAgent(agentId: string) { return this.deleteForAgent(agentId); }
  private setStatus(id: string, status: string, receipt?: TaskCapabilityRequest['grantReceipt']) {
    this.store.db.prepare(`UPDATE app_task_capability_requests SET status=?,revision=revision+1,
      resume_status=CASE WHEN custody_blocked=0 AND ? IN ('granted','failed','expired') THEN 'pending' ELSE 'blocked' END,
      grant_receipt_json=COALESCE(?,grant_receipt_json),lease_id=NULL,lease_until=NULL,updated_at=? WHERE id=?`)
      .run(status, status, receipt ? JSON.stringify(receipt) : null, new Date(this.clock()).toISOString(), id);
    return this.row(id);
  }
  private blockCustody(row: Row) {
    if (row.custody_blocked) return row;
    this.store.db.prepare(`UPDATE app_task_capability_requests SET custody_blocked=1,
      resume_status='blocked',revision=revision+1,updated_at=? WHERE id=?`)
      .run(new Date(this.clock()).toISOString(), row.id);
    return this.row(row.id);
  }
  blockingReason(id: string): 'integrity' | 'custody' | null {
    const row = this.row(id);
    return row.integrity_blocked ? 'integrity' : row.custody_blocked ? 'custody' : null;
  }
  private blockIntegrity(row: Row) {
    this.store.db.prepare(`UPDATE app_task_capability_requests SET integrity_blocked=1,
      custody_blocked=1,resume_status='blocked',revision=revision+1,updated_at=? WHERE id=?`)
      .run(new Date(this.clock()).toISOString(), row.id);
    return this.row(row.id);
  }
  private refresh(row: Row) {
    const continuing = ['denied', 'failed', 'expired'].includes(row.status) && row.resume_status === 'pending';
    if (row.integrity_blocked || (!active.includes(row.status) && !continuing)) return row;
    // expiresAt bounds the OWNER DECISION WINDOW, not already authorized effects or continuation.
    if (row.status === 'pending' && Date.parse(this.view(row).expiresAt) <= this.clock())
      row = this.setStatus(row.id, 'expired');
    try {
      this.assertCurrent(this.input(row));
      if (row.status === 'approved') this.deps.drivers[this.view(row).resource.driver]!.validate(this.input(row));
    } catch {
      return ['pending', 'approved'].includes(row.status)
        ? this.setStatus(row.id, 'stale') : this.blockCustody(row);
    }
    return row;
  }
  private lease(id: string, resume = false) {
    return this.store.db.transaction(() => {
      const row = this.refresh(this.row(id));
      const eligible = resume
        ? row.status === 'granted' || row.status === 'resuming' || (['denied', 'failed', 'expired'].includes(row.status) && row.resume_status === 'pending')
        : ['approved', 'applying', 'uncertain'].includes(row.status);
      if (row.integrity_blocked || (row.custody_blocked && (resume || row.status === 'approved')) || !eligible || (row.lease_until !== null && row.lease_until > this.clock())) return null;
      const leaseId = crypto.randomUUID();
      const next = resume ? (['denied', 'failed', 'expired'].includes(row.status) ? row.status : 'resuming') :
        (row.status === 'approved' ? 'applying' : 'uncertain');
      // Every apply/reconcile/resume lease outlives its configured deadline and cleanup.
      const leaseMs = Math.max(LIMITS.leaseMs, (this.deps.operationTimeoutMs ?? LIMITS.operationTimeoutMs) + 5_000);
      this.store.db.prepare('UPDATE app_task_capability_requests SET status=?,lease_id=?,lease_until=?,revision=revision+1,updated_at=? WHERE id=?')
        .run(next, leaseId, this.clock() + leaseMs, new Date(this.clock()).toISOString(), id);
      return { row: this.row(id), leaseId, apply: row.status === 'approved' };
    }).immediate();
  }
  private owns(id: string, leaseId: string) {
    if (this.stopped || !this.store.db.open) return false;
    const row = this.store.db.prepare('SELECT * FROM app_task_capability_requests WHERE id=?').get(id) as Row | undefined;
    return !!row && row.lease_id === leaseId && row.lease_until! > this.clock();
  }
  private workKey(id: string) { return this.store.db.name + ':' + id; }
  private async bounded<T>(id: string, controller: AbortController, work: () => Promise<T>) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let abort: (() => void) | undefined;
    const key = this.workKey(id);
    const start = () => Promise.resolve().then(() => {
      if (controller.signal.aborted) throw new Error('Capability operation stopped');
      return work();
    });
    // Count the real operation, not the timeout race (including owner shell and MCP).
    const gate = this.store.desktopWork;
    const actual = gate ? gate.run(start) : start();
    unsettledDrivers.set(key, actual);
    const settled = () => { if (unsettledDrivers.get(key) === actual) unsettledDrivers.delete(key); };
    // Keep tracking the actual adapter after timeout/stop. Abort is not evidence of non-commit.
    actual.then(settled, settled);
    try {
      return await Promise.race([actual, new Promise<never>((_, reject) => {
        abort = () => reject(new Error('Capability operation stopped or timed out'));
        controller.signal.addEventListener('abort', abort, { once: true });
        timer = setTimeout(() => controller.abort(), this.deps.operationTimeoutMs ?? LIMITS.operationTimeoutMs);
        timer.unref();
      })]);
    } finally {
      if (timer) clearTimeout(timer);
      if (abort) controller.signal.removeEventListener('abort', abort);
    }
  }
  async process(id: string): Promise<TaskCapabilityRequest> {
    this.outside();
    let row = this.row(id);
    // Don't lease, validate files, dispatch, or consume a decision while parked.
    if (this.store.desktopWork?.blocked) return this.view(row);
    const recovered = this.recoverContinuation(row);
    if (recovered) return this.notify(recovered);
    row = this.refresh(row);
    let request = this.view(row);
    if (row.integrity_blocked || unsettledDrivers.has(this.workKey(id))) return request;
    if (['approved', 'applying', 'uncertain'].includes(row.status)) {
      const lease = this.lease(id);
      if (!lease) return this.get(id);
      row = lease.row; request = this.view(row);
      if (row.decision_choice !== 'approve' || !row.decision_actor_id || !row.decision_key)
        return this.notify(this.blockIntegrity(row));
      const controller = new AbortController(); this.controllers.add(controller);
      const context: TaskCapabilityDriverContext = {
        request, operationKey: row.grant_key, resourceHash: taskCapabilityHash(request.resource),
        ownerDecision: { actorId: row.decision_actor_id!, requestKey: row.decision_key!, decision: 'approve' }, signal: controller.signal,
        assertCurrent: () => {
          if (this.stopped || !this.store.db.open) throw new AppError(503, 'Capability worker stopped');
          if (!this.owns(id, lease.leaseId)) throw new AppError(409, 'Capability operation lease lost');
          if (lease.apply) {
            if (this.row(id).custody_blocked) throw new AppError(409, 'Capability custody cancelled');
            this.assertCurrent(this.input(this.row(id)));
            this.deps.drivers[request.resource.driver]!.validate(this.input(this.row(id)));
          }
        },
      };
      let outcome: TaskCapabilityGrantOutcome;
      try {
        context.assertCurrent();
        const driver = this.deps.drivers[request.resource.driver]!;
        outcome = await this.bounded(id, controller, () => { this.outside(); return lease.apply ? driver.apply(context) : driver.reconcile(context); });
      } catch { outcome = { status: 'uncertain' }; }
      finally { this.controllers.delete(controller); }
      if (!this.owns(id, lease.leaseId) || this.store.db.inTransaction) return request;
      row = this.store.db.transaction(() => {
        const current = this.refresh(this.row(id));
        if (current.lease_id !== lease.leaseId) return current;
        if (outcome.status === 'applied' || outcome.status === 'failed') {
          const receipt = outcome.receipt;
          if (receipt.operationKey !== row.grant_key || receipt.resourceHash !== context.resourceHash ||
              typeof receipt.receiptId !== 'string' || !receipt.receiptId.length || receipt.receiptId.length > 200)
            return this.setStatus(id, 'uncertain');
          return this.setStatus(id, outcome.status === 'failed' ? 'failed' : 'granted', receipt);
        }
        // Absence proven by reconciliation may become retryable; apply's nonreceipt remains uncertain.
        return this.setStatus(id, !lease.apply && outcome.status === 'not-applied'
          ? (current.custody_blocked ? 'stale' : 'approved') : 'uncertain');
      }).immediate();
      request = this.notify(row);
    }
    if (row.status === 'granted' || row.status === 'resuming' || (['denied', 'failed', 'expired'].includes(row.status) && row.resume_status === 'pending')) {
      const lease = this.lease(id, true);
      if (!lease) return this.get(id);
      row = lease.row; request = this.view(row);
      const controller = new AbortController(); this.controllers.add(controller);
      try {
        this.assertCurrent(this.input(row));
        const result = await this.bounded(id, controller, () => this.deps.resume(request, row.continuation_key, () => {
          if (this.stopped || !this.store.db.open) throw new AppError(503, 'Capability worker stopped');
          if (!this.owns(id, lease.leaseId) || this.row(id).custody_blocked) throw new AppError(409, 'Continuation lease or custody lost');
          this.assertCurrent(this.input(this.row(id)));
        }));
        if (!this.owns(id, lease.leaseId) || this.store.db.inTransaction) return request;
        const run = this.store.run(result.runId);
        if (run.taskId !== request.taskId || run.threadId !== request.threadId || run.agentId !== request.agentId)
          throw new AppError(409, 'Continuation belongs to another task');
        // Callback atomically rechecks custody with admission. Its OWN latestRunId change is expected.
        row = this.store.db.transaction(() => {
          if (!this.owns(id, lease.leaseId)) return this.row(id);
          this.store.db.prepare(`UPDATE app_task_capability_requests SET status=?,resume_status='resumed',
            continuation_run_id=?,lease_id=NULL,lease_until=NULL,revision=revision+1,updated_at=? WHERE id=?`)
            .run(['denied', 'failed', 'expired'].includes(row.status) ? row.status : 'resumed', result.runId, new Date(this.clock()).toISOString(), id);
          return this.row(id);
        }).immediate();
        request = this.notify(row);
      } catch {
        // Keep the durable continuation key and lease. Recovery repeats only idempotent admission.
      } finally { this.controllers.delete(controller); }
    }
    return request;
  }
  private recoverContinuation(row: Row): Row | null {
    if (!(row.status === 'resuming' || (['denied', 'failed', 'expired'].includes(row.status) && row.resume_status === 'pending'))) return null;
    const run = this.store.db.prepare('SELECT id FROM app_runs WHERE request_key=?').get(row.continuation_key) as { id: string } | undefined;
    if (!run) return null;
    const request = this.view(row), admitted = this.store.run(run.id);
    if (admitted.taskId !== request.taskId || admitted.threadId !== request.threadId || admitted.agentId !== request.agentId)
      throw new AppError(409, 'Continuation receipt is not bound to this task');
    this.store.db.prepare(`UPDATE app_task_capability_requests SET status=?,resume_status='resumed',
      continuation_run_id=?,lease_id=NULL,lease_until=NULL,revision=revision+1,updated_at=? WHERE id=?`)
      .run(['denied', 'failed', 'expired'].includes(row.status) ? row.status : 'resumed', run.id, new Date(this.clock()).toISOString(), row.id);
    return this.row(row.id);
  }
  async recover() {
    this.outside();
    const ids = this.store.db.prepare(`SELECT id FROM app_task_capability_requests WHERE integrity_blocked=0
      AND (custody_blocked=0 OR status IN ('applying','uncertain'))
      AND (lease_until IS NULL OR lease_until<=?) AND (
      (status='pending' AND expires_at<=?) OR status IN ('approved','applying','uncertain','granted','resuming') OR
      (status IN ('denied','failed','expired') AND resume_status='pending')) ORDER BY updated_at,rowid LIMIT ?`)
      .all(this.clock(), this.clock(), LIMITS.retained) as { id: string }[];
    // Scan only bounded ledger IDs, then skip still-unsettled local effects BEFORE the batch cap.
    const ready = ids.filter(({ id }) => !unsettledDrivers.has(this.workKey(id))).slice(0, LIMITS.recoveryBatch);
    for (const { id } of ready) {
      if (this.stopped || !this.store.db.open) break;
      await this.process(id);
    }
    return ready.length;
  }
  stop() {
    this.stopped = true;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
  }
}
