import type { z } from 'zod';
import type { AppStore, AppRun } from './store.js';
import { AppError } from './errors.js';
import type { AppTasks } from './tasks.js';
import type { AppModelDescriptor } from './model-policy-contracts.js';
import {
  activateScheduleSchema,
  scheduleRevisionRequestSchema,
  SCHEDULE_LIMITS,
  type ScheduleFields,
} from './schedule-contracts.js';
import { ScheduleReviews } from './schedule-reviews.js';
import { scheduleAuthority, validateScheduleModel } from './schedule-authority.js';
import { scheduleDigest, type ScheduleRow } from './schedule-definitions.js';
import { scheduleDueWindow, type ScheduleDueWindow } from '../scheduler/calendar.js';
import { stableOperationId } from './access.js';
import { logEvent } from '../observability/logger.js';

/** Code-driven intake; every occurrence uses the existing Pi task/run/return machinery. */
export class AppSchedules {
  readonly reviews: ScheduleReviews;
  private timer?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private stopping = false;
  constructor(
    readonly store: AppStore,
    readonly tasks: AppTasks,
    readonly models: () => Promise<AppModelDescriptor[]>,
    readonly cancel: (id: string) => unknown,
    readonly clock: () => number = store.schedules.clock,
  ) {
    this.reviews = new ScheduleReviews(store, models, clock);
  }
  private previous(key: string, hash: string) {
    const row = this.store.db
      .prepare('SELECT * FROM app_schedule_requests WHERE request_key=?')
      .get(key) as
      | {
          payload_hash: string;
          schedule_id: string;
          accepted_revision: number;
          occurrence_id: string | null;
        }
      | undefined;
    if (!row) return null;
    if (row.payload_hash !== hash)
      throw new AppError(409, 'Schedule request key was used with different content');
    return {
      schedule: this.store.schedules.get(row.schedule_id),
      acceptedRevision: row.accepted_revision,
      replayed: true,
      ...(row.occurrence_id
        ? { occurrence: this.store.schedules.occurrences.get(row.occurrence_id) }
        : {}),
    };
  }
  private receipt(key: string, hash: string, id: string, occurrenceId?: string) {
    const schedule = this.store.schedules.get(id);
    this.store.db
      .prepare(
        'INSERT INTO app_schedule_requests(request_key,payload_hash,schedule_id,accepted_revision,occurrence_id) VALUES(?,?,?,?,?)',
      )
      .run(key, hash, id, schedule.revision, occurrenceId ?? null);
    this.store.event(
      'schedule.updated',
      { id, revision: schedule.revision, status: schedule.status },
      schedule.fields.executorId,
    );
    return {
      schedule,
      acceptedRevision: schedule.revision,
      replayed: false,
      ...(occurrenceId ? { occurrence: this.store.schedules.occurrences.get(occurrenceId) } : {}),
    };
  }
  private capacity(terminal = false) {
    if (
      (
        this.store.db.prepare('SELECT count(*) AS n FROM app_schedule_requests').get() as {
          n: number;
        }
      ).n >=
      SCHEDULE_LIMITS.requests + (terminal ? SCHEDULE_LIMITS.terminalRequests : 0)
    )
      throw new AppError(429, 'Schedule receipt history needs owner review');
  }
  private update(id: string, status: string) {
    this.store.db
      .prepare('UPDATE app_schedules SET status=?,revision=revision+1,updated_at=? WHERE id=?')
      .run(status, new Date(this.clock()).toISOString(), id);
  }
  async activate(
    id: string,
    deviceId: string,
    input: z.input<typeof activateScheduleSchema>,
    reauthorize: () => void = () => {},
  ) {
    const fields = activateScheduleSchema.parse(input);
    const hash = scheduleDigest({ kind: 'activate', id, deviceId, ...fields });
    reauthorize();
    const old = this.previous(fields.requestKey, hash);
    if (old) return old;
    const models = await this.models();
    return this.store.db
      .transaction(() => {
        reauthorize();
        const replay = this.previous(fields.requestKey, hash);
        if (replay) return replay;
        this.capacity();
        const { review, authorityStamp } = this.reviews.assertCurrent(
          fields.reviewId,
          deviceId,
          models,
        );
        if (review.schedule.id !== id)
          throw new AppError(409, 'This review belongs to another schedule');
        const row = this.store.schedules.row(id);
        const queued = this.store.schedules.occurrences.queued(id);
        if (queued.some((occurrence) => occurrence.authority_stamp !== authorityStamp))
          this.store.schedules.occurrences.cancelQueued(
            id,
            'The owner reviewed changed permissions or intelligence. This unstarted occurrence was replaced.',
          );
        const status =
          review.plannedNextAt ||
          queued.some((occurrence) => this.store.run(occurrence.run_id!).status === 'queued') ||
          this.store.schedules.occurrences.busy(id)
            ? 'active'
            : 'completed';
        this.store.db
          .prepare(
            'UPDATE app_schedules SET status=?,revision=revision+1,approval_epoch=approval_epoch+1,next_at=?,approved_stamp=?,block_reason=NULL,updated_at=? WHERE id=?',
          )
          .run(
            status,
            review.plannedNextAt,
            authorityStamp,
            new Date(this.clock()).toISOString(),
            row.id,
          );
        return this.receipt(fields.requestKey, hash, id);
      })
      .immediate();
  }
  control(
    id: string,
    action: 'pause' | 'archive' | 'stop',
    input: z.input<typeof scheduleRevisionRequestSchema>,
    reauthorize: () => void = () => {},
  ) {
    const fields = scheduleRevisionRequestSchema.parse(input);
    const hash = scheduleDigest({ kind: action, id, ...fields });
    const signal: string[] = [];
    const result = this.store.db
      .transaction(() => {
        reauthorize();
        const old = this.previous(fields.requestKey, hash);
        if (old) return old;
        this.capacity(true);
        const row = this.store.schedules.row(id);
        if (row.revision !== fields.revision)
          throw new AppError(
            409,
            'Schedule changed. Review its current state before applying this control',
          );
        if (action === 'pause') {
          if (!['active', 'paused', 'needs_review'].includes(row.status))
            throw new AppError(
              409,
              'Only an active, paused or review-needed schedule can pause future starts',
            );
          this.update(id, 'paused');
        } else if (action === 'archive') {
          if (this.store.schedules.occurrences.busy(id))
            throw new AppError(
              409,
              'Stop current work and wait for it to finish before archiving this schedule',
            );
          this.update(id, 'archived');
          this.store.db
            .prepare('UPDATE app_schedules SET next_at=NULL,approved_stamp=NULL WHERE id=?')
            .run(id);
        } else {
          const tasks = this.store.db
            .prepare('SELECT task_id FROM app_schedule_tasks WHERE schedule_id=?')
            .all(id) as { task_id: string }[];
          for (const task of tasks)
            this.tasks.stop(task.task_id, (runId) => {
              const run = this.store.run(runId);
              signal.push(runId);
              return this.store.transition(
                runId,
                run.status === 'queued' ? 'cancelled' : 'cancel_requested',
                { error: 'Stopped by owner from this schedule' },
              );
            });
          this.update(id, row.status);
        }
        return this.receipt(fields.requestKey, hash, id);
      })
      .immediate();
    for (const id of signal) this.cancel(id);
    return result;
  }
  private approved(row: ScheduleRow, fields: ScheduleFields, models?: AppModelDescriptor[]) {
    if (!row.approved_stamp)
      throw new AppError(409, 'Review and activate this definition before starting work');
    const authority = scheduleAuthority(this.store, fields);
    if (authority.stamp !== row.approved_stamp)
      throw new AppError(
        409,
        'Executor permissions or intelligence changed. Review the schedule again',
      );
    if (models) validateScheduleModel(this.store, models, authority.model, authority.thinking);
    this.store.triggerHandoffs.assertScheduleReady(row.id, row.definition_revision);
    return authority;
  }
  private async admit(
    row: ScheduleRow,
    window: ScheduleDueWindow,
    manual?: { requestKey: string; hash: string; reauthorize: () => void },
  ) {
    const fields = JSON.parse(row.fields_json) as ScheduleFields;
    let created = false;
    const occurrenceId = this.store.schedules.occurrences.reserveId(
      row.id,
      row.definition_revision,
      row.approval_epoch,
      window,
      manual?.requestKey,
    );
    const existing = () =>
      !!this.store.db
        .prepare('SELECT 1 FROM app_schedule_occurrences WHERE id=?')
        .get(occurrenceId);
    const check = (models?: AppModelDescriptor[]) => {
      manual?.reauthorize();
      if ((manual && this.previous(manual.requestKey, manual.hash)) || existing()) return;
      if (this.stopping) throw new AppError(409, 'Schedule intake is stopping');
      const current = this.store.schedules.row(row.id);
      if (
        current.revision !== row.revision ||
        current.definition_revision !== row.definition_revision ||
        current.approval_epoch !== row.approval_epoch ||
        current.next_at !== row.next_at
      )
        throw new AppError(409, 'Schedule changed before this occurrence could be admitted');
      if (
        manual
          ? !['active', 'paused', 'completed'].includes(current.status)
          : current.status !== 'active'
      )
        throw new AppError(409, 'This schedule is not starting work');
      this.approved(current, fields, models);
      if (this.store.schedules.occurrences.busy(row.id))
        throw new AppError(409, 'The previous work for this schedule has not finished');
      if (manual) this.capacity();
    };
    check();
    const registry = await this.models();
    check(registry);
    const record = (taskId?: string, run?: AppRun) => {
      if (taskId) {
        this.store.triggerHandoffs.bindScheduleTask({
          scheduleId: row.id,
          scheduleDefinitionRevision: row.definition_revision,
          trigger: manual ? 'manual' : 'scheduled',
          scheduledAt: window.scheduledAt,
          manualKey: manual?.requestKey,
          taskId,
        });
      }
      this.store.schedules.occurrences.insert(
        occurrenceId,
        row.id,
        row.definition_revision,
        row.approval_epoch,
        window,
        row.approved_stamp!,
        fields,
        run,
        taskId,
        !!manual,
      );
      if (manual) this.receipt(manual.requestKey, manual.hash, row.id, occurrenceId);
      created = true;
    };
    if (window.decision === 'skip') {
      this.store.db
        .transaction(() => {
          check(registry);
          if (!existing()) {
            record();
            if (!window.nextAt) this.update(row.id, 'completed');
          }
        })
        .immediate();
    } else if (fields.contextPolicy === 'continue' && row.continued_task_id) {
      this.store.db
        .transaction(() => {
          check(registry);
          if (existing()) return;
          const task = this.tasks.get(row.continued_task_id!);
          if (
            task.executorId !== fields.executorId ||
            task.delegatorId !==
              (fields.returnTo === 'executor'
                ? fields.executorId
                : this.store.agents().find((agent) => agent.role === 'companion')!.id)
          )
            throw new AppError(409, 'The saved continued thread no longer matches this schedule');
          const run = this.store.admit(
            task.threadId,
            fields.brief,
            stableOperationId(`schedule-run:${occurrenceId}`),
            { origin: 'task', taskId: task.id, senderAgentId: task.delegatorId },
          ).run;
          record(task.id, run);
        })
        .immediate();
    } else {
      const {
        timing: _,
        contextPolicy: __,
        returnTo: ___,
        catchUp: ____,
        graceSeconds: _____,
        ...input
      } = fields;
      await this.tasks.createForSchedule(
        input,
        stableOperationId(`schedule-task:${occurrenceId}`),
        fields.returnTo,
        () => check(registry),
        (taskId, run) => record(taskId, run),
      );
    }
    return { occurrence: this.store.schedules.occurrences.get(occurrenceId), created };
  }
  async runNow(
    id: string,
    input: z.input<typeof scheduleRevisionRequestSchema>,
    reauthorize: () => void = () => {},
  ) {
    const fields = scheduleRevisionRequestSchema.parse(input);
    const hash = scheduleDigest({ kind: 'run-now', id, ...fields });
    reauthorize();
    const old = this.previous(fields.requestKey, hash);
    if (old) return old;
    const row = this.store.schedules.row(id);
    if (row.revision !== fields.revision)
      throw new AppError(409, 'Schedule changed. Review it before Run now');
    const at = new Date(this.clock()).toISOString();
    const result = await this.admit(
      row,
      {
        fromAt: at,
        scheduledAt: at,
        nextAt: row.next_at,
        decision: 'admit',
        coalesced: false,
        skippedEarlier: false,
      },
      { requestKey: fields.requestKey, hash, reauthorize },
    );
    return { ...this.previous(fields.requestKey, hash)!, replayed: !result.created };
  }
  start() {
    const poll = () => {
      void this.tick().catch(() =>
        logEvent('error', 'app.schedule-intake-failed', {
          reason: 'Saved schedule state could not be reconciled',
        }),
      );
    };
    this.timer = setInterval(poll, SCHEDULE_LIMITS.tickMs);
    poll();
  }
  tick(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    if (this.pending) return this.pending;
    this.pending = this.sweep().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async sweep() {
    this.store.schedules.occurrences.reconcile();
    const rows = this.store.db
      .prepare(
        "SELECT * FROM app_schedules WHERE status='active' AND next_at IS NOT NULL AND next_at<=? ORDER BY next_at,id LIMIT ?",
      )
      .all(new Date(this.clock()).toISOString(), SCHEDULE_LIMITS.definitions) as ScheduleRow[];
    let admitted = 0;
    if (rows.length) {
      const full = (table: 'app_schedule_requests' | 'app_schedule_occurrences', limit: number) =>
        (this.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n >=
        limit;
      if (
        full('app_schedule_requests', SCHEDULE_LIMITS.requests) ||
        full('app_schedule_occurrences', SCHEDULE_LIMITS.occurrences)
      ) {
        this.store.db
          .transaction(() => {
            for (const row of rows) {
              if (!this.store.schedules.occurrences.busy(row.id))
                this.store.schedules.needsReview(
                  row.id,
                  'Schedule history is full; saved progress is retained. Review capacity before resuming.',
                );
            }
          })
          .immediate();
        return;
      }
    }
    for (const row of rows) {
      if (this.stopping || admitted >= SCHEDULE_LIMITS.admissionsPerTick) break;
      if (
        this.store.agent(row.executor_id).status !== 'active' ||
        this.store.schedules.occurrences.busy(row.id)
      )
        continue;
      try {
        const fields = JSON.parse(row.fields_json) as ScheduleFields;
        const window = scheduleDueWindow(
          fields.timing,
          row.next_at!,
          this.clock(),
          fields.catchUp,
          fields.graceSeconds,
        );
        if (window) {
          await this.admit(row, window);
          admitted++;
        }
      } catch (error) {
        if (this.stopping) continue;
        const current = this.store.schedules.row(row.id);
        // State changes/queue pressure defer the same cursor; unavailable authority requires explicit review.
        if (current.revision !== row.revision || current.status !== 'active') continue;
        if (error instanceof AppError && error.status === 429) {
          this.store.db
            .prepare('UPDATE app_schedules SET block_reason=? WHERE id=?')
            .run('Waiting for queue space or owner review of retained history', row.id);
          continue;
        }
        this.store.schedules.needsReview(
          row.id,
          'Scheduled work could not be admitted with the reviewed executor, model or permissions',
        );
      }
    }
  }
  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    await this.pending;
  }
}
