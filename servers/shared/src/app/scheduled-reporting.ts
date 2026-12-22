import { z } from 'zod';
import type { AppStore, AppRun } from './store.js';
import { AppError } from './errors.js';

/**
 * Scheduled Minion work reports to the owner only when it matters.
 *
 * - A scheduled run may mark its own result "quiet" (nothing new / nothing important). Quiet results stay in the
 *   Minion's Activity but are not returned to the Companion chat, so they create no chat message and no alert.
 * - Failures of a scheduled job are logged quietly until SCHEDULE_FAILURE_PAUSE happen in a row. Then the schedule
 *   pauses itself and that one failure is returned, producing a single owner-facing message and alert.
 * Work the Companion delegated directly always returns; these rules apply to schedule-driven tasks only.
 */
export const SCHEDULE_FAILURE_PAUSE = 3;
export const reportLevelSchema = z
  .object({ level: z.enum(['quiet', 'notify']), reason: z.string().trim().min(1).max(200) })
  .strict();

export function ensureReportLevels(store: AppStore) {
  store.db
    .exec(`CREATE TABLE IF NOT EXISTS app_run_report_levels(run_id TEXT PRIMARY KEY REFERENCES app_runs(id),level TEXT NOT NULL CHECK(level IN ('quiet','notify')),
    reason TEXT NOT NULL,created_at TEXT NOT NULL)`);
}
export function saveReportLevel(store: AppStore, run: AppRun, input: unknown) {
  const value = reportLevelSchema.parse(input);
  if (!run.taskId || !store.schedules.occurrences.taskInfo(run.taskId))
    throw new AppError(
      409,
      'Only scheduled work chooses a report level; delegated results always return to the Companion',
    );
  store.db
    .prepare(
      'INSERT INTO app_run_report_levels VALUES(?,?,?,?) ON CONFLICT(run_id) DO UPDATE SET level=excluded.level,reason=excluded.reason,created_at=excluded.created_at',
    )
    .run(run.id, value.level, value.reason, new Date().toISOString());
  return value;
}
export function reportLevel(store: AppStore, runId: string) {
  return (
    (
      store.db.prepare('SELECT level FROM app_run_report_levels WHERE run_id=?').get(runId) as
        { level: 'quiet' | 'notify' } | undefined
    )?.level ?? 'notify'
  );
}
/** Consecutive failed scheduled runs for this schedule, newest first, counting the given run. */
function consecutiveFailures(store: AppStore, scheduleId: string) {
  const rows = store.db
    .prepare(
      `SELECT r.status FROM app_schedule_occurrences o JOIN app_runs r ON r.id=o.run_id WHERE o.schedule_id=?
    AND r.status IN ('completed','failed','interrupted','cancelled') ORDER BY o.rowid DESC LIMIT ?`,
    )
    .all(scheduleId, SCHEDULE_FAILURE_PAUSE + 1) as { status: string }[];
  let count = 0;
  for (const row of rows) {
    if (row.status === 'failed' || row.status === 'interrupted') count++;
    else break;
  }
  return count;
}
/**
 * Decide whether a finished task run's result stays quiet. Must run inside the caller's transaction.
 * Returns true when the result should not be returned to the Companion.
 */
export function scheduledResultIsQuiet(
  store: AppStore,
  taskId: string,
  run: AppRun,
  clock: () => number = Date.now,
) {
  const info = store.schedules.occurrences.taskInfo(taskId);
  if (!info) return false;
  if (run.status === 'completed') return reportLevel(store, run.id) === 'quiet';
  if (run.status !== 'failed' && run.status !== 'interrupted') return false;
  const failures = consecutiveFailures(store, info.scheduleId);
  if (failures < SCHEDULE_FAILURE_PAUSE) return true;
  if (failures === SCHEDULE_FAILURE_PAUSE) {
    const at = new Date(clock()).toISOString();
    const paused = store.db
      .prepare(
        `UPDATE app_schedules SET status='paused',revision=revision+1,block_reason=?,updated_at=? WHERE id=? AND status='active'`,
      )
      .run(
        `Paused automatically after ${SCHEDULE_FAILURE_PAUSE} failed runs in a row. Review and resume when ready.`,
        at,
        info.scheduleId,
      );
    if (paused.changes)
      store.event(
        'schedule.updated',
        { id: info.scheduleId, autoPaused: true },
        store.schedules.get(info.scheduleId).fields.executorId,
      );
    return false;
  }
  return true;
}
