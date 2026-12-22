import crypto from 'node:crypto';
import type { AppStore } from './store.js';
import type { AppTasks } from './tasks.js';
import type { AppModelDescriptor } from './model-policy-contracts.js';
import { AppError } from './errors.js';
import { stableOperationId } from './access.js';
import { validateScheduleModel } from './schedule-authority.js';

/** Admits native Pi work only for accepted new matching observations. Polling never calls a model. */
export class WatchAnalysis {
  private pending?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private closed = false;
  constructor(
    readonly store: AppStore,
    readonly tasks: AppTasks,
    readonly models: () => Promise<AppModelDescriptor[]>,
    readonly accountRevision: (account: string) => string,
    readonly enabled: () => boolean,
  ) {
    store.watchAnalysis.configure(accountRevision, enabled);
  }
  async tick() {
    if (this.closed || !this.enabled() || !this.store.watches.hasControlCapacity()) return;
    if (this.pending) return this.pending;
    this.pending = this.sweep().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async sweep() {
    this.store.watchAnalysis.reconcile();
    const candidates = this.store.db
      .prepare(
        "SELECT c.id,w.id AS watch_id FROM app_watch_candidates c JOIN app_watches w ON w.id=c.watch_id WHERE w.status='active' AND json_extract(w.fields_json,'$.operation') IN ('analyze','prepare') AND c.status='recorded' AND c.definition_revision=w.definition_revision AND json_extract(c.observation_json,'$.disposition')='matched' AND NOT EXISTS(SELECT 1 FROM app_watch_analysis a WHERE a.candidate_id=c.id) AND NOT EXISTS(SELECT 1 FROM app_watch_analysis_exclusions e WHERE e.candidate_id=c.id) ORDER BY c.rowid LIMIT 32",
      )
      .all() as { id: string; watch_id: string }[];
    for (const candidate of candidates) {
      if (this.closed || !this.enabled()) break;
      if (this.store.triggerHandoffs.shouldSkipWatchAnalysis(candidate.watch_id)) continue;
      const row = this.store.watches.row(candidate.watch_id),
        fields = this.store.watches.fields(row),
        limits = this.store.watchAnalysis.limits(fields);
      if (this.store.watchAnalysis.quotaFor(row.id, limits)) continue;
      try {
        const check = () => {
          if (
            this.store.db
              .prepare('SELECT 1 FROM app_watch_analysis WHERE candidate_id=?')
              .get(candidate.id)
          )
            return;
          if (this.closed || !this.enabled()) throw new AppError(409, 'Watch analysis is disabled');
          const current = this.store.watches.row(row.id);
          if (
            !this.store.watches.hasControlCapacity() ||
            current.status !== 'active' ||
            current.revision !== row.revision ||
            current.epoch !== row.epoch ||
            current.definition_revision !== row.definition_revision ||
            this.store.watches.authority(fields, this.accountRevision(fields.source.account)) !==
              row.approved_stamp
          )
            throw new AppError(409, 'Reviewed watch authority changed before analysis admission');
          if (this.store.watchAnalysis.quotaFor(row.id, limits))
            throw new AppError(429, 'Watch analysis is waiting for its existing budget or work');
        };
        check();
        const models = await this.models();
        check();
        validateScheduleModel(this.store, models, limits.model, limits.thinking);
        await this.tasks.createForWatch(
          {
            executorId: fields.executorId,
            title: fields.title,
            brief: fields.analysis!.brief,
            modelPin: limits.model,
            thinkingPin: limits.thinking,
            maxSeconds: limits.maxSeconds,
            maxToolCalls: limits.maxToolCalls,
          },
          stableOperationId('watch-analysis:' + candidate.id),
          check,
          (taskId, run) => {
            check();
            const approval = this.store.db
              .prepare('SELECT review_id FROM app_watch_approvals WHERE watch_id=? AND epoch=?')
              .get(row.id, row.epoch) as { review_id: string };
            this.store.db
              .prepare(
                'UPDATE app_run_models SET max_output_tokens=min(max_output_tokens,?),max_provider_calls=min(max_provider_calls,?),max_context_bytes=min(max_context_bytes,?) WHERE run_id=?',
              )
              .run(limits.maxOutputTokens, limits.maxProviderCalls, limits.maxContextBytes, run.id);
            this.store.db
              .prepare(
                "INSERT INTO app_watch_analysis(id,candidate_id,watch_id,definition_revision,approval_epoch,review_id,authority_stamp,task_id,run_id,thread_id,status,output_reservation,accounted_tokens,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,'admitted',?,?,?)",
              )
              .run(
                crypto.randomUUID(),
                candidate.id,
                row.id,
                row.definition_revision,
                row.epoch,
                approval.review_id,
                row.approved_stamp,
                taskId,
                run.id,
                run.threadId,
                limits.maxOutputTokens,
                limits.maxOutputTokens,
                new Date(this.store.watches.clock()).toISOString(),
              );
            this.store.watches.event(row.id);
          },
        );
        break;
      } catch (error) {
        if (error instanceof AppError && error.status === 429) continue;
        const current = this.store.watches.row(row.id);
        if (current.status === 'active' && current.revision === row.revision)
          this.store.watches.hold(
            row.id,
            'Analysis account, executor or model is unavailable under the reviewed policy',
          );
      }
    }
  }
  start() {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, 5000);
    void this.tick().catch(() => {});
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await this.pending;
  }
}
