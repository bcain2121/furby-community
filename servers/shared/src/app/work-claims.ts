import { AsyncLocalStorage } from 'node:async_hooks';
import type Database from 'better-sqlite3';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { APP_LIMITS } from './contracts.js';

export const APP_WORKER_LIMITS = Object.freeze({ leaseMs: 30_000, heartbeatMs: 5_000 });
export type WorkerClaim = { runId: string; threadId: string; workerId: string; fence: number };
type ClaimRow = {
  run_id: string;
  thread_id: string;
  worker_id: string;
  fence: number;
  lease_until: number;
  status: string;
};
const execution = new AsyncLocalStorage<WorkerClaim | null>();
export const withWorkerClaim = <T>(claim: WorkerClaim, work: () => T): T =>
  execution.run(claim, work);
export const currentWorkerClaim = () => execution.getStore() ?? undefined;
/** Explicit model/catalog origin: captured owner brokers must not restore tool authority here. */
export const withUnclaimedWorkerInvocation = <T>(work: () => T): T => execution.run(null, work);
export const isUnclaimedWorkerInvocation = () => execution.getStore() === null;
export const withoutWorkerClaim = <T>(work: () => T): T => execution.exit(work);

export function installWorkClaimSchema(db: Database.Database) {
  db.transaction(() =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS app_thread_fences(thread_id TEXT PRIMARY KEY REFERENCES app_threads(id),generation INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS app_work_claims(run_id TEXT PRIMARY KEY REFERENCES app_runs(id),thread_id TEXT NOT NULL REFERENCES app_threads(id),
      worker_id TEXT NOT NULL,fence INTEGER NOT NULL,lease_until INTEGER NOT NULL,status TEXT NOT NULL,updated_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS app_work_claim_expiry ON app_work_claims(status,lease_until);
  `),
  )();
}

/** App worker ownership, separate from admission keys and from effect/delivery receipts. */
export class AppWorkClaims {
  constructor(
    private readonly store: AppStore,
    readonly clock: () => number = Date.now,
  ) {}
  row(runId: string) {
    return this.store.db.prepare('SELECT * FROM app_work_claims WHERE run_id=?').get(runId) as
      ClaimRow | undefined;
  }
  private ownershipStatement?: Database.Statement;
  private ownership(runId: string) {
    // One fresh snapshot per guard. A missing fence must not look like a missing claim.
    this.ownershipStatement ??= this.store.db.prepare(`SELECT c.*, f.generation
      FROM app_work_claims c LEFT JOIN app_thread_fences f ON f.thread_id=c.thread_id
      WHERE c.run_id=?`);
    return this.ownershipStatement.get(runId) as
      | (ClaimRow & { generation: number | null })
      | undefined;
  }
  private matches(claim: WorkerClaim, row: ClaimRow & { generation: number | null }) {
    return (
      row.status === 'active' &&
      row.lease_until > this.clock() &&
      row.worker_id === claim.workerId &&
      row.fence === claim.fence &&
      row.thread_id === claim.threadId &&
      row.generation === claim.fence
    );
  }
  current(claim: WorkerClaim) {
    const row = this.ownership(claim.runId);
    return !!row && this.matches(claim, row);
  }
  assertWorker(runId: string) {
    const row = this.ownership(runId);
    if (!row) return; // Pre-claim migration records and explicit unclaimed service fixtures.
    const claim = currentWorkerClaim();
    if (!claim || claim.runId !== runId || !this.matches(claim, row))
      throw new AppError(
        409,
        'This worker no longer owns the run. Its work was not automatically repeated.',
        'worker_lease_lost',
      );
  }
  claim(runId: string, workerId: string): WorkerClaim | null {
    return this.store.db
      .transaction(() => {
        const run = this.store.run(runId);
        if (run.status !== 'queued' || this.store.agent(run.agentId).status !== 'active')
          return null;
        if (!this.store.schedules.mayStart(runId)) return null;
        if (!this.store.watchAnalysis.mayStart(runId)) return null;
        if (!this.store.triggerHandoffs.mayStart(runId)) return null;
        const now = this.clock();
        // Conversations run in order, except that an owner message may start before Minion result reports that are
        // still only queued in the same chat (the runner offers it first). Running work is never overtaken.
        const ownerFirst = run.origin !== 'return' && run.origin !== 'task' ? 1 : 0;
        const earlier = this.store.db
          .prepare(
            `SELECT 1 FROM app_runs r LEFT JOIN app_run_meta m ON m.run_id=r.id WHERE r.thread_id=? AND r.status IN ('queued','running','cancel_requested')
        AND r.rowid<(SELECT rowid FROM app_runs WHERE id=?) AND NOT (?=1 AND r.status='queued' AND COALESCE(m.origin,'owner')='return') LIMIT 1`,
          )
          .get(run.threadId, run.id, ownerFirst);
        if (earlier) return null;
        const active = this.store.db
          .prepare(
            `SELECT c.thread_id,t.kind,m.origin FROM app_work_claims c JOIN app_threads t ON t.id=c.thread_id
        JOIN app_run_meta m ON m.run_id=c.run_id WHERE c.status='active' AND c.lease_until>?`,
          )
          .all(now) as { thread_id: string; kind: string; origin: string }[];
        if (
          active.length >= APP_LIMITS.activeRuns ||
          active.some((row) => row.thread_id === run.threadId)
        )
          return null;
        if (
          (run.origin === 'return' || this.store.thread(run.threadId).kind === 'task') &&
          active.some((row) => row.origin === 'return' || row.kind === 'task')
        )
          return null;
        const fence = (
          this.store.db
            .prepare(
              `INSERT INTO app_thread_fences VALUES(?,1) ON CONFLICT(thread_id) DO UPDATE SET generation=generation+1 RETURNING generation`,
            )
            .get(run.threadId) as { generation: number }
        ).generation;
        this.store.db
          .prepare("INSERT INTO app_work_claims VALUES(?,?,?,?,?,'active',?)")
          .run(run.id, run.threadId, workerId, fence, now + APP_WORKER_LIMITS.leaseMs, now);
        const claim = { runId: run.id, threadId: run.threadId, workerId, fence };
        withWorkerClaim(claim, () => this.store.transition(run.id, 'running'));
        return claim;
      })
      .immediate();
  }
  renew(claim: WorkerClaim) {
    return this.store.db
      .transaction(() => {
        if (!this.current(claim)) return false;
        const now = this.clock();
        this.store.db
          .prepare(
            "UPDATE app_work_claims SET lease_until=?,updated_at=? WHERE run_id=? AND worker_id=? AND fence=? AND status='active'",
          )
          .run(now + APP_WORKER_LIMITS.leaseMs, now, claim.runId, claim.workerId, claim.fence);
        return true;
      })
      .immediate();
  }
  release(claim: WorkerClaim) {
    return this.store.db
      .transaction(() => {
        if (!this.current(claim)) return false;
        this.store.db
          .prepare(
            "UPDATE app_work_claims SET status='released',updated_at=? WHERE run_id=? AND worker_id=? AND fence=?",
          )
          .run(this.clock(), claim.runId, claim.workerId, claim.fence);
        this.store.db
          .prepare(
            "UPDATE app_native_attempts SET state='abandoned' WHERE run_id=? AND state IN ('active','prepared')",
          )
          .run(claim.runId);
        return true;
      })
      .immediate();
  }
  expire() {
    return this.store.db
      .transaction(() => {
        const now = this.clock();
        const rows = this.store.db
          .prepare("SELECT run_id FROM app_work_claims WHERE status='active' AND lease_until<=?")
          .all(now) as { run_id: string }[];
        for (const { run_id: id } of rows) {
          this.store.db
            .prepare("UPDATE app_work_claims SET status='lost',updated_at=? WHERE run_id=?")
            .run(now, id);
          this.store.db
            .prepare(
              "UPDATE app_native_attempts SET state='abandoned' WHERE run_id=? AND state IN ('active','prepared')",
            )
            .run(id);
          this.store.db
            .prepare(
              "UPDATE app_file_effects SET status='uncertain',error='Worker ownership expired during a file write. Reconcile saved state before another attempt.',updated_at=? WHERE run_id=? AND status='committing'",
            )
            .run(new Date().toISOString(), id);
        }
        return rows.map((row) => row.run_id);
      })
      .immediate();
  }
}
