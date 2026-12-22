import type { AppStore, AppRun } from './store.js';
import { AppError } from './errors.js';
import {
  scheduleOccurrenceSchema,
  SCHEDULE_LIMITS,
  type ScheduleFields,
} from './schedule-contracts.js';
import type { ScheduleDueWindow } from '../scheduler/calendar.js';
import { stableOperationId } from './access.js';

type Row = {
  id: string;
  schedule_id: string;
  definition_revision: number;
  approval_epoch: number;
  trigger: 'scheduled' | 'manual';
  status: string;
  from_at: string;
  scheduled_at: string;
  next_at: string | null;
  coalesced: number;
  skipped_earlier: number;
  authority_stamp: string;
  task_id: string | null;
  run_id: string | null;
  thread_id: string | null;
  return_thread_id: string | null;
  model: string | null;
  thinking: string | null;
  reason: string | null;
  return_status: string;
  created_at: string;
  updated_at: string;
};
const active = "('queued','running','cancel_requested')";
export class ScheduleOccurrences {
  constructor(
    readonly store: AppStore,
    readonly clock: () => number = Date.now,
  ) {}
  row(id: string) {
    const row = this.store.db
      .prepare('SELECT * FROM app_schedule_occurrences WHERE id=?')
      .get(id) as Row | undefined;
    if (!row) throw new AppError(404, 'Schedule occurrence not found');
    return row;
  }
  get(id: string) {
    const row = this.row(id);
    const latestTaskRunId = row.task_id
      ? (
          this.store.db
            .prepare('SELECT latest_run_id FROM app_tasks WHERE id=?')
            .get(row.task_id) as { latest_run_id: string | null } | undefined
        )?.latest_run_id
      : null;
    let run = latestTaskRunId
      ? this.store.run(latestTaskRunId)
      : row.run_id
        ? this.store.run(row.run_id)
        : null;
    let status = run?.status ?? row.status;
    let reason = run?.error ?? row.reason;
    const questionState = row.thread_id
      ? this.store.chatInteractions.taskQuestionState(row.thread_id)
      : null;
    if (questionState) status = questionState;
    else if (row.task_id && row.thread_id && run?.status === 'completed' && this.store.hasPendingTaskOwnerGate(row.task_id, row.thread_id, latestTaskRunId)) status = 'waiting';
    if (
      run &&
      this.store.db.prepare('SELECT 1 FROM app_peer_roots WHERE source_run_id=?').get(run.id)
    ) {
      const peer = this.store.db
        .prepare('SELECT status,return_run_id FROM app_peer_returns WHERE source_run_id=?')
        .get(run.id) as { status: string; return_run_id: string | null } | undefined;
      if (peer?.return_run_id) {
        run = this.store.run(peer.return_run_id);
        status = run.status;
        reason = run.error;
      } else if (peer && ['failed', 'cancelled'].includes(peer.status)) {
        status = peer.status;
        reason = 'The scheduled peer continuation did not complete';
      } else if (run.status === 'completed') status = 'waiting';
    }
    if (row.run_id && this.store.peers.isStoppedRun(row.run_id))
      status = run?.status === 'cancel_requested' ? 'cancel_requested' : 'cancelled';
    const receipt = run
      ? (this.store.db
          .prepare(
            "SELECT status FROM app_coordination WHERE kind IN ('result','result-retry') AND source_run_id=? ORDER BY rowid DESC LIMIT 1",
          )
          .get(run.id) as { status: string } | undefined)
      : undefined;
    return scheduleOccurrenceSchema.parse({
      id: row.id,
      scheduleId: row.schedule_id,
      definitionRevision: row.definition_revision,
      trigger: row.trigger,
      status,
      fromAt: row.from_at,
      scheduledAt: row.scheduled_at,
      coalesced: !!row.coalesced,
      skippedEarlier: !!row.skipped_earlier,
      taskId: row.task_id,
      runId: row.run_id,
      executionRunId: run?.id ?? null,
      threadId: row.thread_id,
      returnThreadId: row.return_thread_id,
      returnStatus: receipt?.status ?? row.return_status,
      reason,
      model: run?.effectiveModel ?? row.model,
      thinking: run?.modelPolicy?.effectiveThinking ?? row.thinking,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    });
  }
  latest(scheduleId: string) {
    const row = this.store.db
      .prepare(
        'SELECT id FROM app_schedule_occurrences WHERE schedule_id=? ORDER BY rowid DESC LIMIT 1',
      )
      .get(scheduleId) as { id: string } | undefined;
    return row ? this.get(row.id) : null;
  }
  page(scheduleId: string, before?: string) {
    this.store.schedules.row(scheduleId);
    const cursor = before
      ? (this.store.db
          .prepare('SELECT rowid FROM app_schedule_occurrences WHERE id=? AND schedule_id=?')
          .get(before, scheduleId) as { rowid: number } | undefined)
      : undefined;
    if (before && !cursor)
      throw new AppError(400, 'Occurrence cursor does not belong to this schedule');
    const rows = this.store.db
      .prepare(
        'SELECT id FROM app_schedule_occurrences WHERE schedule_id=? AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?',
      )
      .all(scheduleId, cursor?.rowid ?? null, cursor?.rowid ?? null, SCHEDULE_LIMITS.page + 1) as {
      id: string;
    }[];
    return {
      occurrences: rows.slice(0, SCHEDULE_LIMITS.page).map((row) => this.get(row.id)),
      nextBefore: rows.length > SCHEDULE_LIMITS.page ? rows[SCHEDULE_LIMITS.page - 1].id : null,
    };
  }
  forRun(id: string) {
    return this.store.db
      .prepare(
        'SELECT o.* FROM app_schedule_occurrences o LEFT JOIN app_tasks t ON t.id=o.task_id WHERE o.run_id=? OR (o.task_id IS NOT NULL AND t.latest_run_id=?) OR EXISTS(SELECT 1 FROM app_peer_returns pr WHERE pr.return_run_id=? AND pr.source_run_id=o.run_id) ORDER BY o.rowid DESC LIMIT 1',
      )
      .get(id, id, id) as Row | undefined;
  }
  executionContext(runId: string) {
    const parent = this.store.db
      .prepare('SELECT source_run_id FROM app_peer_returns WHERE return_run_id=?')
      .get(runId) as { source_run_id: string } | undefined;
    const row = this.forRun(runId) ?? (parent ? this.forRun(parent.source_run_id) : undefined);
    if (!row) return null;
    const version = this.store.db
      .prepare(
        'SELECT fields_json FROM app_schedule_revisions WHERE schedule_id=? AND definition_revision=?',
      )
      .get(row.schedule_id, row.definition_revision) as { fields_json: string };
    const fields = JSON.parse(version.fields_json) as ScheduleFields;
    return {
      scheduleId: row.schedule_id,
      occurrenceId: row.id,
      definitionRevision: row.definition_revision,
      trigger: row.trigger,
      scheduledAt: row.scheduled_at,
      missedFromAt: row.from_at,
      timeZone: fields.timing.timeZone,
      contextPolicy: fields.contextPolicy,
      coalesced: !!row.coalesced,
      skippedEarlier: !!row.skipped_earlier,
      returnThreadId: row.return_thread_id,
    };
  }
  taskInfo(taskId: string) {
    const row = this.store.db
      .prepare('SELECT * FROM app_schedule_occurrences WHERE task_id=? ORDER BY rowid DESC LIMIT 1')
      .get(taskId) as Row | undefined;
    if (!row) return null;
    const schedule = this.store.schedules.row(row.schedule_id);
    const version = this.store.db
      .prepare(
        'SELECT fields_json FROM app_schedule_revisions WHERE schedule_id=? AND definition_revision=?',
      )
      .get(row.schedule_id, row.definition_revision) as { fields_json: string };
    const fields = JSON.parse(version.fields_json) as ScheduleFields;
    return {
      scheduleId: row.schedule_id,
      occurrenceId: row.id,
      scheduledAt: row.scheduled_at,
      trigger: row.trigger,
      contextPolicy: fields.contextPolicy,
      managedModel:
        fields.contextPolicy === 'continue' &&
        schedule.continued_task_id === taskId &&
        schedule.definition_revision === row.definition_revision &&
        schedule.status !== 'archived',
    };
  }
  busy(scheduleId: string) {
    const taskRows = this.store.db
      .prepare('SELECT task_id FROM app_schedule_tasks WHERE schedule_id=?')
      .all(scheduleId) as { task_id: string }[];
    if (taskRows.some((r) => this.store.isTaskBusy(r.task_id))) return true;
    return !!this.store.db
      .prepare(
        `SELECT 1 FROM app_schedule_tasks t WHERE t.schedule_id=? AND
    (EXISTS(SELECT 1 FROM app_runs r JOIN app_tasks a ON a.thread_id=r.thread_id WHERE a.id=t.task_id AND r.status IN ${active})
     OR EXISTS(SELECT 1 FROM app_chat_questions q JOIN app_tasks a ON a.thread_id=q.thread_id AND a.latest_run_id=q.run_id JOIN app_runs r ON r.id=q.run_id WHERE a.id=t.task_id AND q.selected IS NULL AND r.status='completed')
     OR EXISTS(SELECT 1 FROM app_peer_roots p JOIN app_tasks a ON a.thread_id=p.source_thread_id WHERE a.id=t.task_id AND
       (p.status='active' OR NOT EXISTS(SELECT 1 FROM app_peer_returns pr WHERE pr.source_run_id=p.source_run_id AND pr.status IN ('delivered','failed','cancelled'))))) LIMIT 1`,
      )
      .get(scheduleId);
  }
  queued(scheduleId: string) {
    return this.store.db
      .prepare(
        `SELECT o.* FROM app_schedule_occurrences o JOIN app_runs r ON r.id=o.run_id WHERE o.schedule_id=? AND r.status='queued' ORDER BY o.rowid`,
      )
      .all(scheduleId) as Row[];
  }
  reserveId(
    scheduleId: string,
    revision: number,
    epoch: number,
    window: ScheduleDueWindow,
    manualKey?: string,
  ) {
    return stableOperationId(
      manualKey
        ? `schedule-manual:${scheduleId}:${manualKey}`
        : `schedule-occurrence:${scheduleId}:${revision}:${epoch}:${window.fromAt}`,
    );
  }
  insert(
    id: string,
    scheduleId: string,
    definitionRevision: number,
    epoch: number,
    window: ScheduleDueWindow,
    stamp: string,
    fields: ScheduleFields,
    run?: AppRun,
    taskId?: string,
    manual = false,
  ) {
    if (
      (
        this.store.db.prepare('SELECT count(*) AS n FROM app_schedule_occurrences').get() as {
          n: number;
        }
      ).n >= SCHEDULE_LIMITS.occurrences
    )
      throw new AppError(429, 'Schedule occurrence history needs owner review');
    const at = new Date(this.clock()).toISOString();
    this.store.db
      .prepare(
        `INSERT INTO app_schedule_occurrences(id,schedule_id,definition_revision,approval_epoch,trigger,status,from_at,scheduled_at,next_at,coalesced,skipped_earlier,
      authority_stamp,task_id,run_id,thread_id,return_thread_id,model,thinking,reason,return_status,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        id,
        scheduleId,
        definitionRevision,
        epoch,
        manual ? 'manual' : 'scheduled',
        run ? 'queued' : 'skipped',
        window.fromAt,
        window.scheduledAt,
        window.nextAt,
        window.coalesced ? 1 : 0,
        window.skippedEarlier ? 1 : 0,
        stamp,
        taskId ?? null,
        run?.id ?? null,
        run?.threadId ?? null,
        taskId
          ? (
              this.store.db
                .prepare('SELECT return_thread_id FROM app_tasks WHERE id=?')
                .get(taskId) as { return_thread_id: string }
            ).return_thread_id
          : null,
        run?.requestedModel ?? null,
        run ? this.store.runConfiguration(run.id).thinking : null,
        run ? null : 'Missed occurrences were skipped under the reviewed policy',
        'none',
        at,
        at,
      );
    if (taskId)
      this.store.db
        .prepare('INSERT OR IGNORE INTO app_schedule_tasks VALUES(?,?,?)')
        .run(taskId, scheduleId, definitionRevision);
    this.store.db
      .prepare(
        'UPDATE app_schedules SET next_at=CASE WHEN ?=0 THEN ? ELSE next_at END,continued_task_id=CASE WHEN ?=1 THEN ? ELSE continued_task_id END,block_reason=NULL,updated_at=? WHERE id=?',
      )
      .run(
        manual ? 1 : 0,
        window.nextAt,
        fields.contextPolicy === 'continue' && !!taskId ? 1 : 0,
        taskId ?? null,
        at,
        scheduleId,
      );
    this.store.event(
      'schedule.updated',
      { id: scheduleId, occurrenceId: id },
      fields.executorId,
      run?.threadId,
      run?.id,
    );
    return this.get(id);
  }
  cancelQueued(scheduleId: string, reason: string) {
    for (const row of this.queued(scheduleId))
      this.store.transition(row.run_id!, 'cancelled', { error: reason });
  }
  reconcile() {
    const rows = this.store.db
      .prepare(
        "SELECT id,status,return_status FROM app_schedule_occurrences WHERE run_id IS NOT NULL AND (status IN ('queued','running','waiting','cancel_requested') OR return_status IN ('none','pending','queued')) ORDER BY rowid LIMIT ?",
      )
      .all(SCHEDULE_LIMITS.occurrences) as { id: string; status: string; return_status: string }[];
    for (const row of rows) {
      const occurrence = this.get(row.id);
      if (occurrence.status === row.status && occurrence.returnStatus === row.return_status)
        continue;
      this.store.db
        .prepare(
          'UPDATE app_schedule_occurrences SET status=?,return_status=?,updated_at=? WHERE id=?',
        )
        .run(
          occurrence.status,
          occurrence.returnStatus,
          new Date(this.clock()).toISOString(),
          row.id,
        );
      const schedule = this.store.schedules.row(occurrence.scheduleId);
      if (schedule.status === 'active' && !schedule.next_at && !this.busy(schedule.id))
        this.store.db
          .prepare(
            "UPDATE app_schedules SET status='completed',revision=revision+1,updated_at=? WHERE id=?",
          )
          .run(new Date(this.clock()).toISOString(), schedule.id);
      this.store.event(
        'schedule.updated',
        { id: occurrence.scheduleId, occurrenceId: row.id },
        this.store.schedules.get(occurrence.scheduleId).fields.executorId,
      );
    }
  }
}
