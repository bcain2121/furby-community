import type Database from 'better-sqlite3';
import { hasTable } from './app-snapshot-database.js';
import { RECOVERY_LIMITS } from './recovery-contracts.js';
import { installRecoverySchema } from './recovery-runtime.js';

const reason = 'Recovered from a saved snapshot. Review current authority before starting again.';
type Change = { operation: string; table: string; where: string; set?: string; remove?: boolean };
const changes: readonly Change[] = [
  {
    operation: 'interrupt-old-work',
    table: 'app_runs',
    where: "status IN ('queued','running','cancel_requested')",
    set: "status='interrupted',error=:reason,updated_at=:at",
  },
  {
    operation: 'end-worker-claims',
    table: 'app_work_claims',
    where: "status='active'",
    set: "status='lost',lease_until=0,updated_at=:ms",
  },
  {
    operation: 'fence-worker-generations',
    table: 'app_thread_fences',
    where: '1',
    set: 'generation=generation+1',
  },
  {
    operation: 'interrupt-guidance',
    table: 'app_controls',
    where: "status IN ('pending','delivering')",
    set: "status='interrupted',error=:reason",
  },
  {
    operation: 'interrupt-native-attempts',
    table: 'app_native_attempts',
    where: "state IN ('active','prepared')",
    set: "state='abandoned'",
  },
  {
    operation: 'require-schedule-review',
    table: 'app_schedules',
    where: "status IN ('active','paused','needs_review')",
    set: "status='needs_review',revision=revision+1,approved_stamp=NULL,next_at=NULL,block_reason=:reason,updated_at=:at",
  },
  {
    operation: 'end-old-occurrence-returns',
    table: 'app_schedule_occurrences',
    where: "run_id IS NOT NULL AND return_status IN ('none','pending','queued')",
    set: "return_status='failed',status=CASE WHEN status IN ('queued','running','waiting','cancel_requested') THEN 'interrupted' ELSE status END,reason=:reason,updated_at=:at",
  },
  {
    operation: 'require-source-review',
    table: 'app_watches',
    where: "status IN ('active','paused','needs_review','gap')",
    set: "status='needs_review',revision=revision+1,approved_stamp=NULL,account_revision=NULL,next_at=NULL,poll_at=NULL,gap_since=COALESCE(gap_since,:at),reason=:reason,updated_at=:at",
  },
  {
    operation: 'end-source-lease',
    table: 'app_watch_lease',
    where: 'holder IS NOT NULL OR expires_at!=0',
    set: 'holder=NULL,fence=fence+1,expires_at=0',
  },
  {
    operation: 'withhold-old-observations',
    table: 'app_watch_candidates',
    where: "status='pending'",
    set: "status='withheld'",
  },
  {
    operation: 'settle-old-analysis',
    table: 'app_watch_analysis',
    where: "status='admitted' OR settled=0",
    set: "status=CASE WHEN status='admitted' THEN 'withheld' ELSE status END,reason=CASE WHEN status='admitted' THEN :reason ELSE reason END,accounted_tokens=MAX(accounted_tokens,output_reservation),settled=1",
  },
  {
    operation: 'end-pending-returns',
    table: 'app_coordination',
    where: "status IN ('pending','queued')",
    set: "status='failed'",
  },
  {
    operation: 'end-peer-conversations',
    table: 'app_peer_roots',
    where: "status='active'",
    set: "status='cancelled',revision=revision+1,error=:reason,updated_at=:at",
  },
  {
    operation: 'end-peer-work',
    table: 'app_peer_work',
    where: "status IN ('queued','running','waiting','reply_blocked','cancel_requested')",
    set: "status='cancelled',error=:reason,updated_at=:at",
  },
  {
    operation: 'end-pending-peer-returns',
    table: 'app_peer_returns',
    where: "status IN ('pending','queued')",
    set: "status='cancelled'",
  },
  {
    operation: 'end-pending-peer-replies',
    table: 'app_peer_replies',
    where: "status IN ('saved','blocked','pending') AND applied_run_id IS NULL",
    set: "status='failed'",
  },
  {
    operation: 'revoke-old-phone-access',
    table: 'app_devices',
    where: "status IN ('pending','active')",
    set: "status='revoked',approval_code=NULL,revoked_at=:at",
  },
  {
    operation: 'pause-minions',
    table: 'app_agents',
    where: "role='minion' AND status='active'",
    set: "status='paused',revision=revision+1",
  },
  {
    operation: 'review-minion-key-grants',
    table: 'app_environment_grants',
    where: "status='active'",
    set: "status='revoked',revision=revision+1,updated_at=:at",
  },
  {
    operation: 'review-workspace-grants',
    table: 'app_access_grants',
    where: "status='active'",
    set: "status='revoked',revision=revision+1,updated_at=:at",
  },
  {
    operation: 'review-peer-grants',
    table: 'app_peer_links',
    where: "status='active'",
    set: "status='revoked',revision=revision+1,updated_at=:at",
  },
  {
    operation: 'retire-standing-directory-grants',
    table: 'app_directory_grants',
    where: '1',
    remove: true,
  },
  {
    operation: 'expire-directory-requests',
    table: 'app_directory_requests',
    where: "status IN ('pending','once','always')",
    set: "status='expired'",
  },
  {
    operation: 'retain-uncertain-file-effects',
    table: 'app_file_effects',
    where: "status='committing'",
    set: "status='uncertain',error=:reason,updated_at=:at",
  },
  {
    operation: 'retain-uncertain-email-actions',
    table: 'app_gmail_actions',
    where: "status IN ('preparing','dispatching')",
    set: "status='uncertain',reason='recovery-review-required',updated_at=:at",
  },
  {
    operation: 'end-email-checks',
    table: 'app_gmail_checks',
    where: "status IN ('preparing','reading')",
    set: "status='uncertain',reason='recovery-review-required',updated_at=:at",
  },
  {
    operation: 'expire-email-reviews',
    table: 'app_gmail_reviews',
    where: 'expires_at>0',
    set: 'expires_at=0',
  },
  {
    operation: 'expire-schedule-reviews',
    table: 'app_schedule_reviews',
    where: 'expires_at>0',
    set: 'expires_at=0',
  },
  {
    operation: 'require-trigger-handoff-review',
    table: 'app_trigger_handoffs',
    where: "status IN ('active','paused','needs_review')",
    set: "status='needs_review',revision=revision+1,approved_stamp=NULL,latest_review_json=NULL,reason=:reason,updated_at=:at",
  },
  {
    operation: 'expire-trigger-handoff-reviews',
    table: 'app_trigger_handoff_reviews',
    where: 'expires_at>0',
    set: 'expires_at=0',
  },
  {
    operation: 'expire-task-capability-requests',
    table: 'app_task_capability_requests',
    where: "status IN ('pending','approved')",
    set: "status='expired',updated_at=:at",
  },
  {
    operation: 'end-owner-tool-operations',
    table: 'app_owner_tool_operations',
    where: "status IN ('prepared','dispatching')",
    set: "status='uncertain',updated_at=:at",
  },
  {
    operation: 'expire-source-reviews',
    table: 'app_watch_reviews',
    where: 'expires_at>0',
    set: 'expires_at=0',
  },
  {
    operation: 'end-provider-setup',
    table: 'app_provider_attempts',
    where: "status IN ('starting','running','waiting')",
    set: "status='uncertain',reason='recovery-review-required',updated_at=:at",
  },
  {
    operation: 'end-provider-tests',
    table: 'app_provider_tests',
    where: "status='running'",
    set: "status='uncertain',updated_at=:at",
  },
  {
    operation: 'end-google-setup',
    table: 'app_gmail_authorizations',
    where: "status IN ('running','waiting')",
    set: "status='uncertain',reason='recovery-review-required',updated_at=:at",
  },
  {
    operation: 'disable-restored-mcp-access',
    table: 'app_connections',
    where: "status='enabled'",
    set: "status='disabled',revision=revision+1,access_json=NULL,updated_at=:at",
  },
  {
    operation: 'advance-mcp-review-version',
    table: 'app_connection_state',
    where: '1',
    set: 'revision=revision+1',
  },
  {
    operation: 'review-shared-integrations',
    table: 'app_integration_grants',
    where: "status='active'",
    set: "status='revoked',revision=revision+1,updated_at=:at",
  },
  {
    operation: 'end-composio-setup',
    table: 'app_integration_operations',
    where: "status='running'",
    set: "status='uncertain',result_json=NULL,updated_at=:at",
  },
  {
    operation: 'end-mcp-setup',
    table: 'app_connection_operations',
    where: "status='running'",
    set: "status='uncertain',reason='recovery-review-required',updated_at=:at",
  },
  {
    operation: 'retain-uncertain-mcp-calls',
    table: 'app_connection_calls',
    where: "status='started'",
    set: "status='uncertain',updated_at=:at",
  },
  {
    operation: 'interrupt-recording-preparation',
    table: 'app_voice_jobs',
    where: "status IN ('queued','transcribing')",
    set: "status='interrupted',revision=revision+1,claim=NULL,lease_until=NULL,error=:reason,updated_at=:at",
  },
  {
    operation: 'disable-notification-route',
    table: 'app_attention_route',
    where: '1',
    set: 'enabled=0,device_id=NULL,revision=revision+1,start_after=(SELECT COALESCE(MAX(seq),0) FROM app_attention)',
  },
  {
    operation: 'retire-unposted-notifications',
    table: 'app_notice_batches',
    where: "state='ready' AND outcome IS NULL",
    set: "state='retired'",
  },
];
const mutation = (change: Change) =>
  change.remove
    ? `DELETE FROM ${change.table} WHERE ${change.where}`
    : `UPDATE ${change.table} SET ${change.set} WHERE ${change.where}`;
const auditJson = (row: unknown) =>
  JSON.stringify(row, (_key, value) =>
    typeof value === 'bigint' ? { integer: value.toString() } : value,
  );
export function recoveryPolicyPlan(db: Database.Database) {
  let bytes = 0,
    rows = 0;
  const selected = changes
    .filter((c) => hasTable(db, c.table))
    .map((change) => {
      db.prepare(mutation(change));
      const originals = (
        db
          .prepare(
            `SELECT rowid AS recovery_row_number,* FROM ${change.table} WHERE ${change.where} ORDER BY rowid`,
          )
          .safeIntegers()
          .all() as { recovery_row_number: bigint }[]
      ).map((row) => {
        const { recovery_row_number, ...original } = row;
        const json = auditJson(original);
        bytes += Buffer.byteLength(json);
        rows++;
        if (bytes > RECOVERY_LIMITS.auditBytes || rows > RECOVERY_LIMITS.rows)
          throw Error('Recovery review exceeds its audit limit');
        return { number: Number(recovery_row_number), json };
      });
      return { ...change, originals };
    });
  const runCount = hasTable(db, 'app_runs')
    ? (db.prepare('SELECT count(*) AS n FROM app_runs').get() as { n: number }).n
    : 0;
  const candidatePredicate =
    "status='recorded'" +
    (hasTable(db, 'app_watch_analysis')
      ? ' AND NOT EXISTS(SELECT 1 FROM app_watch_analysis a WHERE a.candidate_id=c.id)'
      : '') +
    (hasTable(db, 'app_watch_analysis_exclusions')
      ? ' AND NOT EXISTS(SELECT 1 FROM app_watch_analysis_exclusions e WHERE e.candidate_id=c.id)'
      : '');
  const candidateCount = hasTable(db, 'app_watch_candidates')
    ? (
        db
          .prepare('SELECT count(*) AS n FROM app_watch_candidates c WHERE ' + candidatePredicate)
          .get() as { n: number }
      ).n
    : 0;
  if (rows + runCount + candidateCount > RECOVERY_LIMITS.rows)
    throw Error('Recovery record count exceeds its limit');
  return {
    selected,
    summary: [
      ...selected.map((c) => ({ operation: c.operation, count: c.originals.length })),
      { operation: 'fence-historical-run-delivery', count: runCount },
      { operation: 'exclude-historical-analysis', count: candidateCount },
    ],
  };
}
/** Runs only inside the offline adoption transaction. Source keys and canonical history are never removed. */
export function applyRecoveryPolicy(
  db: Database.Database,
  recoveryId: string,
  reviewId: string,
  reviewSha256: string,
  policy: string,
  at: string,
) {
  const plan = recoveryPolicyPlan(db);
  installRecoverySchema(db);
  db.prepare('INSERT INTO app_recovery_activations VALUES(?,?,?,?,?,?)').run(
    recoveryId,
    reviewId,
    reviewSha256,
    policy,
    at,
    '',
  );
  const audit = db.prepare('INSERT INTO app_recovery_changes VALUES(?,?,?,?,?)');
  for (const change of plan.selected) {
    for (const row of change.originals)
      audit.run(recoveryId, change.operation, change.table, row.number, row.json);
    const statement = db.prepare(mutation(change));
    // Named values are selected from a fixed policy, never from manifest text or SQL supplied by a model.
    const parameters = Object.fromEntries(
      Object.entries({ reason, at, ms: Date.parse(at) }).filter(([key]) =>
        new RegExp(':' + key + '\\b', 'u').test(change.set ?? ''),
      ),
    );
    if (Object.keys(parameters).length) statement.run(parameters);
    else statement.run();
  }
  db.prepare('INSERT OR IGNORE INTO app_recovery_runs SELECT id,? FROM app_runs').run(recoveryId);
  if (hasTable(db, 'app_watch_candidates')) {
    db.exec(
      'CREATE TABLE IF NOT EXISTS app_watch_analysis_exclusions(candidate_id TEXT PRIMARY KEY REFERENCES app_watch_candidates(id),watch_id TEXT NOT NULL REFERENCES app_watches(id),reason TEXT NOT NULL,created_at TEXT NOT NULL)',
    );
    db.prepare(
      "INSERT OR IGNORE INTO app_watch_analysis_exclusions SELECT c.id,c.watch_id,?,? FROM app_watch_candidates c WHERE status='recorded'" +
        (hasTable(db, 'app_watch_analysis')
          ? ' AND NOT EXISTS(SELECT 1 FROM app_watch_analysis a WHERE a.candidate_id=c.id)'
          : ''),
    ).run(reason, at);
  }
  return plan.summary;
}
