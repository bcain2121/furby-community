import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { watchDigest } from './watch-definitions.js';
import { isComposioWatchRevision } from './composio-gmail-watch-reader.js';
import {
  WATCH_LIMITS,
  watchReviewRequestSchema,
  watchReviewSchema,
  activateWatchSchema,
  watchRevisionRequestSchema,
} from './watch-contracts.js';
import { WATCH_ANALYSIS_LIMITS } from './watch-analysis-contracts.js';
import { validateScheduleModel } from './schedule-authority.js';
import type { AppModelDescriptor } from './model-policy-contracts.js';

/** Device-bound source and optional bounded analysis grants. Activation never grants sending or ambient tools. */
export class WatchRules {
  constructor(
    readonly store: AppStore,
    readonly accountRevision: (account: string) => string,
    readonly clock: () => number = store.watches.clock,
    readonly enabled: () => boolean = () => true,
    readonly models?: () => Promise<AppModelDescriptor[]>,
  ) {}
  private account(account: string) {
    try {
      return this.accountRevision(account);
    } catch {
      throw new AppError(409, 'Connect this exact Gmail account before reviewing its source rule');
    }
  }
  async prepareReview(
    id: string,
    deviceId: string,
    raw: z.input<typeof watchReviewRequestSchema>,
    reauthorize: () => void = () => {},
  ) {
    reauthorize();
    const fields = this.store.watches.fields(this.store.watches.row(id));
    return this.review(
      id,
      deviceId,
      raw,
      fields.analysis ? ((await this.models?.()) ?? []) : [],
      reauthorize,
    );
  }
  async prepareActivation(
    id: string,
    deviceId: string,
    raw: z.input<typeof activateWatchSchema>,
    reauthorize: () => void = () => {},
  ) {
    reauthorize();
    const input = activateWatchSchema.parse(raw),
      hash = watchDigest({ kind: 'activate', id, input }),
      prior = this.store.watches.prior(deviceId, input.requestKey, hash);
    if (prior) return prior;
    const fields = this.store.watches.fields(this.store.watches.row(id));
    return this.activate(
      id,
      deviceId,
      input,
      fields.analysis ? ((await this.models?.()) ?? []) : [],
      reauthorize,
    );
  }
  review(
    id: string,
    deviceId: string,
    raw: z.input<typeof watchReviewRequestSchema>,
    models: AppModelDescriptor[] = [],
    reauthorize: () => void = () => {},
  ) {
    const input = watchReviewRequestSchema.parse(raw),
      hash = watchDigest({ id, input });
    return this.store.db
      .transaction(() => {
        reauthorize();
        this.store.watches.device(deviceId);
        const old = this.store.db
          .prepare('SELECT * FROM app_watch_reviews WHERE request_key=?')
          .get(input.requestKey) as
          { device_id: string; payload_hash: string; snapshot_json: string } | undefined;
        if (old) {
          if (old.device_id !== deviceId || old.payload_hash !== hash)
            throw new AppError(409, 'This watch review key belongs to a different request');
          return { ...watchReviewSchema.parse(JSON.parse(old.snapshot_json)), replayed: true };
        }
        const row = this.store.watches.row(id);
        if (row.revision !== input.revision || row.status === 'archived')
          throw new AppError(409, 'Watch changed. Review its current definition');
        if (
          input.start === 'continue' &&
          (!row.cursor_json || row.gap_since || row.status === 'gap')
        )
          throw new AppError(
            409,
            'There is no continuous saved cursor. Review a new baseline and its unrecovered gap',
          );
        if (
          input.start === 'new-only' &&
          (row.baseline_at || row.gap_since || row.status === 'gap')
        )
          throw new AppError(
            409,
            'This watch already started. Explicitly review a new baseline if skipping an interval',
          );
        if (
          input.start === 'new-baseline' &&
          row.status !== 'gap' &&
          row.status !== 'needs_review' &&
          row.status !== 'paused' &&
          !row.gap_since
        )
          throw new AppError(409, 'Pause the watch before explicitly skipping to a new baseline');
        if (this.store.watches.count('app_watch_reviews') >= WATCH_LIMITS.reviews)
          throw new AppError(429, 'Watch review history needs owner review');
        const fields = this.store.watches.fields(row),
          account = this.account(fields.source.account),
          stamp = this.store.watches.authority(fields, account),
          timestamp = this.clock(),
          reviewId = crypto.randomUUID();
        // Both Composio-connected Gmail inboxes and legacy Google CLI accounts support record, analyze and local reply preparation.
        const analysis = fields.analysis ? this.store.watchAnalysis.limits(fields) : null;
        if (analysis) validateScheduleModel(this.store, models, analysis.model, analysis.thinking);
        const unfinished = this.store.db
          .prepare(
            "SELECT a.authority_stamp,r.status FROM app_watch_analysis a JOIN app_runs r ON r.id=a.run_id WHERE a.watch_id=? AND r.status IN ('queued','running','cancel_requested')",
          )
          .all(id) as { authority_stamp: string; status: string }[];
        const queued = unfinished.filter((work) => work.status === 'queued');
        const main = this.store.agents().find((agent) => agent.role === 'companion')!;
        const review = watchReviewSchema.parse({
          id: reviewId,
          watch: this.store.watches.get(id),
          start: input.start,
          executorName: this.store.agent(fields.executorId).name,
          returnAgentId: main.id,
          accountStatus: 'configured',
          intakeEnabled: this.enabled(),
          blockedReason: this.enabled()
            ? null
            : 'Native Gmail watch intake is disabled by this installation; activation is unavailable',
          capabilities: [
            isComposioWatchRevision(account)
              ? 'Paced Gmail inbox listing and matching-message reads through this account’s approved Composio connection'
              : 'Paced native Gmail history and matching-message reads',
            fields.source.includeBody
              ? 'Matching supported plain text, bounded to 100,000 characters'
              : 'Metadata only; message bodies withheld',
            'Saved private source observations for the named executor; owner inspection is separate',
            fields.operation === 'record'
              ? 'No model analysis, preparation, send, mailbox changes, attachments, shell or MCP'
              : fields.operation === 'prepare'
                ? 'Bounded fresh Pi analysis and one local reply proposal to the observed sender; exact owner approval is still required to send'
                : 'Bounded fresh Pi analysis with only a structured quiet/update outcome; no draft permission',
            ...(analysis
              ? [
                  'No private history, memory writes, peer messaging, delegation, account tools, native shell, filesystem or MCP',
                  'Useful outcomes return through the Companion without another model call; quiet outcomes stay inspectable without an alert',
                ]
              : []),
            input.start === 'continue'
              ? 'Continue the saved cursor and pending candidates'
              : 'Begin only after the next successful baseline; older mail is not backfilled',
          ],
          ...(analysis
            ? {
                analysis: {
                  ...analysis,
                  pending: this.store.watchAnalysis.pending(id),
                  installationPerHour: WATCH_ANALYSIS_LIMITS.perHour,
                  installationPerDay: WATCH_ANALYSIS_LIMITS.perDay,
                  installationDailyOutputTokens: WATCH_ANALYSIS_LIMITS.dailyOutputTokens,
                  spacingSeconds: WATCH_ANALYSIS_LIMITS.spacingMs / 1000,
                },
                queuedAnalysis: queued.length,
                runningAnalysis: unfinished.length - queued.length,
                replacesQueuedAnalysis:
                  queued.some((work) => work.authority_stamp !== stamp) ||
                  (input.start !== 'continue' && queued.length > 0),
              }
            : {}),
          gap:
            input.start === 'new-baseline'
              ? {
                  since: row.gap_since ?? row.last_checked_at ?? row.baseline_at,
                  reason:
                    row.reason ??
                    'The owner explicitly selected a new baseline; the intervening interval is not recovered',
                }
              : null,
          expiresAt: timestamp + WATCH_LIMITS.reviewSeconds * 1000,
          createdAt: new Date(timestamp).toISOString(),
          replayed: false,
        });
        this.store.db
          .prepare('INSERT INTO app_watch_reviews VALUES(?,?,?,?,?,?,?,?,?)')
          .run(
            reviewId,
            input.requestKey,
            deviceId,
            hash,
            id,
            row.revision,
            stamp,
            JSON.stringify(review),
            review.expiresAt,
          );
        return review;
      })
      .immediate();
  }
  getReview(id: string, deviceId: string) {
    this.store.watches.device(deviceId);
    const row = this.store.db
      .prepare('SELECT device_id,snapshot_json FROM app_watch_reviews WHERE id=?')
      .get(id) as { device_id: string; snapshot_json: string } | undefined;
    if (!row || row.device_id !== deviceId)
      throw new AppError(404, 'Watch review not found for this phone');
    return watchReviewSchema.parse(JSON.parse(row.snapshot_json));
  }
  activate(
    id: string,
    deviceId: string,
    raw: z.input<typeof activateWatchSchema>,
    models: AppModelDescriptor[] = [],
    reauthorize: () => void = () => {},
  ) {
    const input = activateWatchSchema.parse(raw),
      hash = watchDigest({ kind: 'activate', id, input });
    return this.store.db
      .transaction(() => {
        reauthorize();
        const previous = this.store.watches.prior(deviceId, input.requestKey, hash);
        if (previous) return previous;
        this.store.watches.capacity();
        if (!this.enabled())
          throw new AppError(
            422,
            'Native Gmail watch intake is disabled by this installation; this rule remains inactive',
          );
        const review = this.getReview(input.reviewId, deviceId),
          saved = this.store.db
            .prepare('SELECT authority_stamp FROM app_watch_reviews WHERE id=?')
            .get(review.id) as { authority_stamp: string };
        if (!review.intakeEnabled)
          throw new AppError(
            409,
            'Review this rule again after native intake is enabled; its earlier review was blocked',
          );
        const row = this.store.watches.row(id);
        if (
          review.watch.id !== id ||
          row.status === 'archived' ||
          row.revision !== review.watch.revision ||
          review.expiresAt <= this.clock()
        )
          throw new AppError(409, 'Watch review changed or expired. Review the current rule again');
        const fields = this.store.watches.fields(row),
          account = this.account(fields.source.account);
        if (this.store.watches.authority(fields, account) !== saved.authority_stamp)
          throw new AppError(409, 'The source account or executor changed after review');
        if (fields.analysis)
          validateScheduleModel(
            this.store,
            models,
            fields.analysis.model,
            fields.analysis.thinking,
          );
        if (review.replacesQueuedAnalysis)
          this.store.watchAnalysis.cancelQueued(
            id,
            'The new review replaces unstarted analysis under changed authority or baseline',
          );
        const at = new Date(this.clock()).toISOString();
        this.store.db
          .prepare('INSERT INTO app_watch_approvals VALUES(?,?,?,?,?)')
          .run(id, row.epoch + 1, review.id, saved.authority_stamp, at);
        if (review.start !== 'continue') {
          this.store.watches.withhold(id);
          if (review.start === 'new-baseline')
            this.store.watches.receipt(
              id,
              'rebaseline',
              null,
              0,
              'Owner reviewed skipping the unrecovered interval since ' +
                (review.gap?.since ?? 'an unknown boundary'),
              row.epoch + 1,
            );
          this.store.db.prepare('DELETE FROM app_watch_pages WHERE watch_id=?').run(id);
          this.store.db
            .prepare(
              'UPDATE app_watches SET cursor_json=NULL,baseline_at=NULL,poll_at=NULL,gap_since=NULL WHERE id=?',
            )
            .run(id);
        } else
          this.store.db
            .prepare('UPDATE app_watch_pages SET epoch=epoch+1 WHERE watch_id=?')
            .run(id);
        this.store.db
          .prepare(
            "UPDATE app_watches SET status='active',revision=revision+1,epoch=epoch+1,approved_stamp=?,account_revision=?,next_at=?,failures=0,reason=NULL,updated_at=? WHERE id=?",
          )
          .run(saved.authority_stamp, account, at, at, id);
        return this.store.watches.accepted(deviceId, input.requestKey, hash, id, review.id);
      })
      .immediate();
  }
  private change(id: string, action: 'pause' | 'revoke' | 'archive' | 'stop', revision: number) {
    const row = this.store.watches.row(id);
    if (row.revision !== revision || row.status === 'archived')
      throw new AppError(
        409,
        'Watch changed. Compare its current state before applying this control',
      );
    // Reserve a bounded receipt for each actual reduction after ordinary history fills.
    // New intake/admissions/queued starts are fenced at the ordinary limit, so these
    // transitions cannot be replenished to consume an unbounded emergency ledger.
    const stopping =
      action === 'stop'
        ? (this.store.db
            .prepare(
              "SELECT a.run_id,r.status FROM app_watch_analysis a JOIN app_runs r ON r.id=a.run_id WHERE a.watch_id=? AND r.status IN ('queued','running')",
            )
            .all(id) as { run_id: string; status: string }[])
        : [];
    const reducing =
      action === 'archive' ||
      (action === 'pause' && row.status === 'active') ||
      (action === 'revoke' && !!row.approved_stamp) ||
      (action === 'stop' && stopping.length > 0);
    if (!this.store.watches.hasControlCapacity() && !reducing)
      throw new AppError(
        429,
        'Watch control history is full; only an effective Stop, Pause, Revoke or Archive remains available',
      );
    this.store.watches.capacity(reducing);
    if (action === 'stop') {
      const runs = this.store.db
        .prepare(
          "SELECT a.run_id,r.status FROM app_watch_analysis a JOIN app_runs r ON r.id=a.run_id WHERE a.watch_id=? AND r.status IN ('queued','running','cancel_requested')",
        )
        .all(id) as { run_id: string; status: string }[];
      for (const run of runs)
        this.store.transition(
          run.run_id,
          run.status === 'queued' ? 'cancelled' : 'cancel_requested',
          { error: 'Stopped by owner from this watch' },
        );
      this.store.db
        .prepare('UPDATE app_watches SET revision=revision+1,updated_at=? WHERE id=?')
        .run(new Date(this.clock()).toISOString(), id);
      return this.store.watches.get(id);
    }
    if (action === 'pause' && !['active', 'paused', 'needs_review', 'gap'].includes(row.status))
      throw new AppError(409, 'This draft is not watching');
    const status =
      action === 'pause' ? 'paused' : action === 'archive' ? 'archived' : 'needs_review';
    if (action !== 'pause') this.store.watches.withhold(id);
    this.store.db
      .prepare(
        'UPDATE app_watches SET status=?,revision=revision+1,next_at=NULL,approved_stamp=CASE WHEN ? THEN NULL ELSE approved_stamp END,reason=?,updated_at=? WHERE id=?',
      )
      .run(
        status,
        action !== 'pause' ? 1 : 0,
        action === 'revoke' ? 'The owner revoked this source rule' : row.reason,
        new Date(this.clock()).toISOString(),
        id,
      );
    return this.store.watches.get(id);
  }
  control(
    id: string,
    deviceId: string,
    action: 'pause' | 'revoke' | 'archive' | 'stop',
    raw: z.input<typeof watchRevisionRequestSchema>,
  ) {
    const input = watchRevisionRequestSchema.parse(raw),
      hash = watchDigest({ kind: action, id, input });
    return this.store.db
      .transaction(() => {
        const prior = this.store.watches.prior(deviceId, input.requestKey, hash);
        if (prior) return prior;
        this.change(id, action, input.revision);
        return this.store.watches.accepted(deviceId, input.requestKey, hash, id);
      })
      .immediate();
  }
  /** Owner-run callers use their own run/call receipt; no fabricated paired device is created. */
  controlFromRun(
    id: string,
    action: 'pause' | 'revoke' | 'archive' | 'stop' | 'resume',
    revision: number,
    reauthorize: () => void,
  ) {
    return this.store.db
      .transaction(() => {
        reauthorize();
        const watch =
          action === 'resume'
            ? this.resumeApproved(id, revision)
            : this.change(id, action, revision);
        this.store.watches.event(id);
        return watch;
      })
      .immediate();
  }
  private resumeApproved(id: string, revision: number) {
    const row = this.store.watches.row(id);
    if (row.revision !== revision)
      throw new AppError(409, 'Check changed. Inspect its current revision before resuming');
    if (row.status !== 'paused' || !row.approved_stamp || row.gap_since)
      throw new AppError(
        409,
        'Review this check before starting it; there is no unchanged paused approval to resume',
      );
    if (!this.enabled())
      throw new AppError(422, 'Source intake is unavailable on this installation');
    this.store.watches.capacity();
    const fields = this.store.watches.fields(row),
      account = this.account(fields.source.account);
    if (
      account !== row.account_revision ||
      this.store.watches.authority(fields, account) !== row.approved_stamp
    )
      throw new AppError(
        409,
        'The account, executor or permissions changed. Review this check again before resuming',
      );
    const at = new Date(this.clock()).toISOString();
    this.store.db
      .prepare(
        "UPDATE app_watches SET status='active',revision=revision+1,next_at=?,updated_at=? WHERE id=?",
      )
      .run(at, at, id);
    return this.store.watches.get(id);
  }
  resume(id: string, deviceId: string, raw: z.input<typeof watchRevisionRequestSchema>) {
    const input = watchRevisionRequestSchema.parse(raw),
      hash = watchDigest({ kind: 'resume', id, input });
    return this.store.db
      .transaction(() => {
        const prior = this.store.watches.prior(deviceId, input.requestKey, hash);
        if (prior) return prior;
        this.resumeApproved(id, input.revision);
        return this.store.watches.accepted(deviceId, input.requestKey, hash, id);
      })
      .immediate();
  }
}
