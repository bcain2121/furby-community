import type { AppStore } from './store.js';
import type { WatchFields } from './watch-contracts.js';
import { AppError } from './errors.js';
import { watchDigest } from './watch-definitions.js';
import {
  watchDecisionSchema,
  watchAnalysisRecordSchema,
  watchAnalysisPageSchema,
  WATCH_ANALYSIS_LIMITS,
  type WatchDecision,
} from './watch-analysis-contracts.js';
import { gmailWatchObservationSchema } from '../integrations/gmail-watch-contracts.js';
import { rejectAuthChatInput } from './auth-input-policy.js';

export interface WatchAnalysisRow {
  id: string;
  candidate_id: string;
  watch_id: string;
  definition_revision: number;
  approval_epoch: number;
  review_id: string;
  authority_stamp: string;
  task_id: string;
  run_id: string;
  thread_id: string;
  status: 'admitted' | 'quiet' | 'attention' | 'failed' | 'withheld';
  decision_json: string | null;
  decision_hash: string | null;
  decision_call_id: string | null;
  draft_id: string | null;
  output_reservation: number;
  accounted_tokens: number;
  reason: string | null;
  created_at: string;
}

/** One immutable source/task binding. This grants no ambient identity tools or service credentials. */
export class WatchAnalysisState {
  private accountRevision: (account: string) => string = () => {
    throw new AppError(409, 'Watch source authority is unavailable');
  };
  private enabled = () => false;
  constructor(readonly store: AppStore) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS app_watch_analysis(
    id TEXT PRIMARY KEY,candidate_id TEXT NOT NULL UNIQUE REFERENCES app_watch_candidates(id),watch_id TEXT NOT NULL REFERENCES app_watches(id),definition_revision INTEGER NOT NULL,
    approval_epoch INTEGER NOT NULL,review_id TEXT NOT NULL REFERENCES app_watch_reviews(id),authority_stamp TEXT NOT NULL,task_id TEXT NOT NULL UNIQUE REFERENCES app_tasks(id),
    run_id TEXT NOT NULL UNIQUE REFERENCES app_runs(id),thread_id TEXT NOT NULL UNIQUE REFERENCES app_threads(id),status TEXT NOT NULL,decision_json TEXT,decision_hash TEXT,decision_call_id TEXT,
    draft_id TEXT REFERENCES app_gmail_drafts(id),output_reservation INTEGER NOT NULL,accounted_tokens INTEGER NOT NULL,reason TEXT,created_at TEXT NOT NULL,settled INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY(watch_id,approval_epoch) REFERENCES app_watch_approvals(watch_id,epoch));
    CREATE INDEX IF NOT EXISTS watch_analysis_quota ON app_watch_analysis(watch_id,created_at);
    CREATE TABLE IF NOT EXISTS app_watch_analysis_exclusions(candidate_id TEXT PRIMARY KEY REFERENCES app_watch_candidates(id),watch_id TEXT NOT NULL REFERENCES app_watches(id),reason TEXT NOT NULL,created_at TEXT NOT NULL);
  `);
  }
  configure(accountRevision: (account: string) => string, enabled: () => boolean) {
    this.accountRevision = accountRevision;
    this.enabled = enabled;
  }
  forRun(runId: string) {
    return this.store.db.prepare('SELECT * FROM app_watch_analysis WHERE run_id=?').get(runId) as
      WatchAnalysisRow | undefined;
  }
  forTask(taskId: string) {
    return this.store.db.prepare('SELECT * FROM app_watch_analysis WHERE task_id=?').get(taskId) as
      WatchAnalysisRow | undefined;
  }
  forThread(threadId: string) {
    return this.store.db
      .prepare('SELECT * FROM app_watch_analysis WHERE thread_id=?')
      .get(threadId) as WatchAnalysisRow | undefined;
  }
  limits(fields: WatchFields) {
    if (!fields.analysis || fields.operation === 'record')
      throw new AppError(403, 'This source rule has no analysis permission');
    const p = this.store.modelPolicies.get(fields.executorId),
      a = fields.analysis;
    return {
      ...a,
      maxSeconds: Math.min(a.maxSeconds, p.maxSeconds),
      maxToolCalls: Math.min(a.maxToolCalls, p.maxToolCalls),
      maxOutputTokens: Math.min(a.maxOutputTokens, p.maxOutputTokens),
      maxProviderCalls: Math.min(a.maxProviderCalls, p.maxProviderCalls),
      maxContextBytes: Math.min(a.maxContextBytes, p.maxContextBytes),
    };
  }
  authority(row: WatchAnalysisRow, starting = false) {
    const watch = this.store.watches.row(row.watch_id),
      fields = this.store.watches.fields(watch);
    if (
      !this.enabled() ||
      watch.definition_revision !== row.definition_revision ||
      !watch.approved_stamp ||
      watch.approved_stamp !== row.authority_stamp ||
      ['draft', 'archived'].includes(watch.status) ||
      (starting && watch.status !== 'active')
    )
      throw new AppError(
        409,
        'This watch is paused, changed or revoked; no new analysis operation is authorized',
      );
    let revision: string;
    try {
      revision = this.accountRevision(fields.source.account);
    } catch {
      throw new AppError(409, 'The reviewed watch account is unavailable');
    }
    if (
      revision !== watch.account_revision ||
      this.store.watches.authority(fields, revision) !== row.authority_stamp
    )
      throw new AppError(409, 'The watch account, executor or model policy changed');
    return fields;
  }
  assertRun(runId: string) {
    const row = this.forRun(runId);
    if (!row) return;
    this.store.claims.assertWorker(runId);
    const run = this.store.run(runId);
    if (
      run.status !== 'running' ||
      run.threadId !== row.thread_id ||
      this.store.agent(run.agentId).status !== 'active'
    )
      throw new AppError(409, 'This watch analysis is no longer accepting operations');
    this.authority(row);
  }
  mayStart(runId: string) {
    const row = this.forRun(runId);
    if (!row) return true;
    const watch = this.store.watches.row(row.watch_id);
    if (
      !this.store.watches.hasControlCapacity() ||
      watch.status === 'paused' ||
      watch.status === 'gap'
    )
      return false;
    try {
      this.authority(row, true);
      return true;
    } catch {
      this.store.db
        .prepare(
          "UPDATE app_watch_analysis SET status='withheld',reason='Reviewed source or model authority changed before execution' WHERE id=?",
        )
        .run(row.id);
      this.store.transition(runId, 'cancelled', {
        error: 'Watch authority changed before this analysis started',
      });
      return false;
    }
  }
  observation(row: WatchAnalysisRow) {
    const saved = this.store.db
      .prepare(
        'SELECT observation_json FROM app_watch_candidates WHERE id=? AND definition_revision=?',
      )
      .get(row.candidate_id, row.definition_revision) as
      { observation_json: string | null } | undefined;
    const observation = gmailWatchObservationSchema.parse(
      JSON.parse(saved?.observation_json ?? 'null'),
    );
    if (observation.disposition !== 'matched')
      throw new AppError(409, 'This analysis has no accepted matching observation');
    return observation;
  }
  context(runId: string) {
    const row = this.forRun(runId);
    if (!row) throw new AppError(404, 'Watch analysis not found');
    this.assertRun(runId);
    const fields = this.authority(row);
    return {
      analysisId: row.id,
      watchId: row.watch_id,
      definitionRevision: row.definition_revision,
      approvalEpoch: row.approval_epoch,
      rule: { title: fields.title, operation: fields.operation, brief: fields.analysis!.brief },
      source: fields.source,
      observation: this.observation(row),
    };
  }
  decide(runId: string, callId: string, raw: WatchDecision) {
    const input = watchDecisionSchema.parse(raw);
    const choiceTexts =
      input.disposition !== 'quiet' && input.choice
        ? [
            input.choice.title,
            input.choice.body,
            ...input.choice.options.map((opt) =>
              typeof opt === 'string' ? opt : opt.label + '\n' + (opt.description ?? ''),
            ),
          ]
        : [];
    for (const text of input.disposition === 'quiet'
      ? [input.reason]
      : input.disposition === 'notify'
        ? [input.summary, ...choiceTexts]
        : [input.summary, input.reply.subject, input.reply.body, ...choiceTexts])
      rejectAuthChatInput(text);
    return this.store.db
      .transaction(() => {
        this.assertRun(runId);
        const row = this.forRun(runId)!,
          fields = this.authority(row);
        if (input.disposition === 'prepare' && fields.operation !== 'prepare')
          throw new AppError(
            403,
            'This rule permits analysis only; local message preparation was not approved',
          );
        const hash = watchDigest(input);
        if (row.decision_json) {
          if (row.decision_hash !== hash || row.decision_call_id !== callId)
            throw new AppError(409, 'This observation already has a different saved decision');
          return { decision: JSON.parse(row.decision_json), saved: true, replayed: true };
        }
        this.store.db
          .prepare(
            'UPDATE app_watch_analysis SET decision_json=?,decision_hash=?,decision_call_id=? WHERE id=?',
          )
          .run(JSON.stringify(input), hash, callId, row.id);
        return { decision: input, saved: true, replayed: false };
      })
      .immediate();
  }
  assertDecision(runId: string) {
    const row = this.forRun(runId);
    if (row && !row.decision_json)
      throw new AppError(
        409,
        'Watch analysis ended without its required structured quiet/update/draft decision',
      );
  }
  /** Called inside the native run's final transaction while its worker still owns the running run. */
  finish(runId: string, status: string) {
    const row = this.forRun(runId);
    if (!row) return undefined;
    this.store.claims.assertWorker(runId);
    if (row.status !== 'admitted') return undefined;
    if (status !== 'completed') {
      this.store.db
        .prepare('UPDATE app_watch_analysis SET status=?,reason=? WHERE id=?')
        .run(
          status === 'cancelled' ? 'withheld' : 'failed',
          status === 'cancelled'
            ? 'Stopped by owner'
            : 'Analysis did not complete; it was not automatically repeated',
          row.id,
        );
      this.store.watches.event(row.watch_id);
      return undefined;
    }
    this.assertRun(runId);
    this.assertDecision(runId);
    const fields = this.authority(row),
      decision = watchDecisionSchema.parse(JSON.parse(row.decision_json!));
    let draftId: string | null = null;
    if (decision.disposition === 'prepare') {
      if (fields.operation !== 'prepare')
        throw new AppError(403, 'Local preparation is no longer approved');
      const source = this.observation(row);
      draftId = this.store.gmailDrafts.createFromRun(runId, 'watch:' + row.id, {
        account: fields.source.account,
        to: [source.sender],
        cc: [],
        bcc: [],
        subject: decision.reply.subject,
        body: decision.reply.body,
        attachmentVersionIds: [],
      }).draft.id;
    }
    this.store.db
      .prepare('UPDATE app_watch_analysis SET status=?,draft_id=? WHERE id=?')
      .run(decision.disposition === 'quiet' ? 'quiet' : 'attention', draftId, row.id);
    this.store.watches.event(row.watch_id);
    return decision.disposition === 'quiet' ? decision.reason : decision.summary;
  }
  reconcile() {
    const rows = this.store.db
      .prepare(
        "SELECT w.* FROM app_watch_analysis w JOIN app_runs r ON r.id=w.run_id WHERE w.settled=0 AND r.status IN ('completed','failed','cancelled','interrupted') ORDER BY w.rowid LIMIT 20",
      )
      .all() as WatchAnalysisRow[];
    for (const row of rows) {
      const run = this.store.run(row.run_id);
      if (row.status === 'admitted')
        this.store.db
          .prepare(
            "UPDATE app_watch_analysis SET status=?,reason='Analysis was interrupted before atomic finalization; no automatic retry' WHERE id=?",
          )
          .run(run.status === 'cancelled' ? 'withheld' : 'failed', row.id);
      const usage = run.modelPolicy;
      const accounted = usage
        ? Math.max(usage.outputTokens, usage.uncertainCalls ? row.output_reservation : 0)
        : row.output_reservation;
      this.store.db
        .prepare('UPDATE app_watch_analysis SET accounted_tokens=?,settled=1 WHERE id=?')
        .run(accounted, row.id);
      this.store.watches.event(row.watch_id);
    }
  }
  cancelQueued(id: string, reason: string) {
    const rows = this.store.db
      .prepare(
        "SELECT w.run_id FROM app_watch_analysis w JOIN app_runs r ON r.id=w.run_id WHERE w.watch_id=? AND r.status='queued'",
      )
      .all(id) as { run_id: string }[];
    for (const row of rows) {
      this.store.db
        .prepare("UPDATE app_watch_analysis SET status='withheld',reason=? WHERE run_id=?")
        .run(reason, row.run_id);
      this.store.transition(row.run_id, 'cancelled', { error: reason });
    }
  }
  withholdUnadmitted(id: string, reason: string) {
    this.store.db
      .prepare(
        "INSERT OR IGNORE INTO app_watch_analysis_exclusions SELECT c.id,c.watch_id,?,? FROM app_watch_candidates c WHERE c.watch_id=? AND c.status='recorded' AND NOT EXISTS(SELECT 1 FROM app_watch_analysis a WHERE a.candidate_id=c.id)",
      )
      .run(reason, new Date(this.store.watches.clock()).toISOString(), id);
  }
  pending(id: string) {
    if (this.store.triggerHandoffs.shouldSkipWatchAnalysis(id)) return 0;
    const watch = this.store.watches.row(id);
    return (
      this.store.db
        .prepare(
          "SELECT count(*) AS n FROM app_watch_candidates c WHERE c.watch_id=? AND c.definition_revision=? AND c.status='recorded' AND json_extract(c.observation_json,'$.disposition')='matched' AND NOT EXISTS(SELECT 1 FROM app_watch_analysis a WHERE a.candidate_id=c.id) AND NOT EXISTS(SELECT 1 FROM app_watch_analysis_exclusions e WHERE e.candidate_id=c.id)",
        )
        .get(id, watch.definition_revision) as { n: number }
    ).n;
  }
  quotaFor(
    id: string,
    a: ReturnType<WatchAnalysisState['limits']>,
    rows?: { watch_id: string; created_at: string; accounted_tokens: number }[],
    now = this.store.watches.clock(),
  ) {
    const active = this.store.db
      .prepare(
        "SELECT 1 FROM app_watch_analysis a JOIN app_runs r ON r.id=a.run_id JOIN app_watches w ON w.id=a.watch_id JOIN app_threads t ON t.id=a.thread_id JOIN app_agents g ON g.id=t.agent_id WHERE r.status IN ('running','cancel_requested') OR r.status='queued' AND w.status='active' AND g.status='active' LIMIT 1",
      )
      .get();
    if (active) return 'Waiting for the previous watch analysis to settle';
    const last = this.store.db
      .prepare('SELECT created_at FROM app_watch_analysis ORDER BY rowid DESC LIMIT 1')
      .get() as { created_at: string } | undefined;
    if (last && Date.parse(last.created_at) + WATCH_ANALYSIS_LIMITS.spacingMs > now)
      return 'Waiting for the installation analysis pace';
    rows ??= this.store.db
      .prepare(
        'SELECT watch_id,created_at,accounted_tokens FROM app_watch_analysis WHERE created_at>?',
      )
      .all(new Date(now - 86400000).toISOString()) as {
      watch_id: string;
      created_at: string;
      accounted_tokens: number;
    }[];
    const own = rows.filter((row) => row.watch_id === id),
      hour = (items: typeof rows) =>
        items.filter((row) => Date.parse(row.created_at) > now - 3600000).length;
    if (own.length >= a.perDay || hour(own) >= a.perHour)
      return 'This rule reached its rolling admission limit';
    if (rows.length >= WATCH_ANALYSIS_LIMITS.perDay || hour(rows) >= WATCH_ANALYSIS_LIMITS.perHour)
      return 'The installation reached its rolling watch admission limit';
    return null;
  }
  view(row: WatchAnalysisRow) {
    return watchAnalysisRecordSchema.parse({
      id: row.id,
      watchId: row.watch_id,
      candidateId: this.observation(row).id,
      definitionRevision: row.definition_revision,
      approvalEpoch: row.approval_epoch,
      reviewId: row.review_id,
      taskId: row.task_id,
      runId: row.run_id,
      threadId: row.thread_id,
      executorId: this.store.thread(row.thread_id).agentId,
      status: row.status,
      runStatus: this.store.run(row.run_id).status,
      decision: row.decision_json ? JSON.parse(row.decision_json) : null,
      draftId: row.draft_id,
      outputReservation: row.output_reservation,
      accountedTokens: row.accounted_tokens,
      reason: row.reason,
      createdAt: row.created_at,
    });
  }
  page(id: string, before?: string) {
    const watch = this.store.watches.row(id),
      fields = this.store.watches.fields(watch);
    let cursor: number | null = null;
    if (before) {
      const found = this.store.db
        .prepare('SELECT rowid AS n FROM app_watch_analysis WHERE watch_id=? AND id=?')
        .get(id, before) as { n: number } | undefined;
      if (!found) throw new AppError(400, 'Analysis cursor belongs to a different watch');
      cursor = found.n;
    }
    const rows = this.store.db
      .prepare(
        'SELECT * FROM app_watch_analysis WHERE watch_id=? AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?',
      )
      .all(id, cursor, cursor, WATCH_ANALYSIS_LIMITS.page + 1) as WatchAnalysisRow[];
    return watchAnalysisPageSchema.parse({
      items: rows.slice(0, WATCH_ANALYSIS_LIMITS.page).map((row) => this.view(row)),
      nextBefore:
        rows.length > WATCH_ANALYSIS_LIMITS.page ? rows[WATCH_ANALYSIS_LIMITS.page - 1].id : null,
      pending: this.pending(id),
      waitingReason: fields.analysis ? this.quotaFor(id, this.limits(fields)) : null,
    });
  }
}
