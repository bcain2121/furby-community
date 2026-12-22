import type Database from 'better-sqlite3';

/** App schedules are policy records, not a second transcript or a Telegram cron import. */
export function installScheduleSchema(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_schedules(
      id TEXT PRIMARY KEY, executor_id TEXT NOT NULL REFERENCES app_agents(id),
      revision INTEGER NOT NULL, definition_revision INTEGER NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('draft','active','paused','needs_review','completed','archived')),
      fields_json TEXT NOT NULL, next_at TEXT, continued_task_id TEXT REFERENCES app_tasks(id),
      approved_stamp TEXT, block_reason TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS app_schedule_executor ON app_schedules(executor_id,status);
    CREATE INDEX IF NOT EXISTS app_schedule_due ON app_schedules(status,next_at);
    CREATE TABLE IF NOT EXISTS app_schedule_revisions(
      schedule_id TEXT NOT NULL REFERENCES app_schedules(id), definition_revision INTEGER NOT NULL,
      fields_json TEXT NOT NULL, created_at TEXT NOT NULL,
      PRIMARY KEY(schedule_id,definition_revision));
    CREATE TABLE IF NOT EXISTS app_schedule_requests(
      request_key TEXT PRIMARY KEY, payload_hash TEXT NOT NULL,
      schedule_id TEXT NOT NULL REFERENCES app_schedules(id), accepted_revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS app_schedule_reviews(
      id TEXT PRIMARY KEY, request_key TEXT NOT NULL UNIQUE, payload_hash TEXT NOT NULL,
      schedule_id TEXT NOT NULL REFERENCES app_schedules(id), revision INTEGER NOT NULL,
      device_id TEXT NOT NULL REFERENCES app_devices(id), owner_id TEXT NOT NULL,
      authority_stamp TEXT NOT NULL, snapshot_json TEXT NOT NULL, expires_at INTEGER NOT NULL,
      created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_schedule_tasks(
      task_id TEXT PRIMARY KEY REFERENCES app_tasks(id),schedule_id TEXT NOT NULL REFERENCES app_schedules(id),
      definition_revision INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS app_schedule_task_schedule ON app_schedule_tasks(schedule_id);
    CREATE TABLE IF NOT EXISTS app_schedule_occurrences(
      id TEXT PRIMARY KEY,schedule_id TEXT NOT NULL REFERENCES app_schedules(id),definition_revision INTEGER NOT NULL,
      approval_epoch INTEGER NOT NULL,trigger TEXT NOT NULL CHECK(trigger IN ('scheduled','manual')),
      status TEXT NOT NULL,from_at TEXT NOT NULL,scheduled_at TEXT NOT NULL,next_at TEXT,
      coalesced INTEGER NOT NULL,skipped_earlier INTEGER NOT NULL,authority_stamp TEXT NOT NULL,
      task_id TEXT REFERENCES app_tasks(id),run_id TEXT UNIQUE REFERENCES app_runs(id),thread_id TEXT REFERENCES app_threads(id),
      return_thread_id TEXT REFERENCES app_threads(id),model TEXT,thinking TEXT,reason TEXT,
      return_status TEXT NOT NULL DEFAULT 'none',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS app_schedule_occurrence_schedule ON app_schedule_occurrences(schedule_id);
  `);
  const columns = (table: string) =>
    (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map(
      (column) => column.name,
    );
  if (!columns('app_schedules').includes('approval_epoch'))
    db.exec('ALTER TABLE app_schedules ADD COLUMN approval_epoch INTEGER NOT NULL DEFAULT 0');
  if (!columns('app_schedule_requests').includes('occurrence_id'))
    db.exec(
      'ALTER TABLE app_schedule_requests ADD COLUMN occurrence_id TEXT REFERENCES app_schedule_occurrences(id)',
    );
}
