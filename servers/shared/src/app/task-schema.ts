import type Database from 'better-sqlite3';

/** Additive app-only records; existing messages, runs and Pi paths are preserved. */
export function installTaskSchema(db: Database.Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_tasks(
      id TEXT PRIMARY KEY,request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,
      delegator_id TEXT NOT NULL REFERENCES app_agents(id),executor_id TEXT NOT NULL REFERENCES app_agents(id),
      source_run_id TEXT REFERENCES app_runs(id),source_thread_id TEXT NOT NULL REFERENCES app_threads(id),
      thread_id TEXT NOT NULL UNIQUE REFERENCES app_threads(id),return_thread_id TEXT NOT NULL REFERENCES app_threads(id),
      title TEXT NOT NULL,brief TEXT NOT NULL,model_pin TEXT,thinking_pin TEXT,
      max_seconds INTEGER NOT NULL,max_tool_calls INTEGER NOT NULL,
      latest_run_id TEXT REFERENCES app_runs(id),created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_task_without_deadline(
      task_id TEXT PRIMARY KEY REFERENCES app_tasks(id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS app_run_meta(
      run_id TEXT PRIMARY KEY REFERENCES app_runs(id),origin TEXT NOT NULL,task_id TEXT REFERENCES app_tasks(id),
      sender_agent_id TEXT REFERENCES app_agents(id),model_pinned INTEGER NOT NULL DEFAULT 0,model_reason TEXT,
      tool_calls INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS app_run_meta_task ON app_run_meta(task_id,origin);
    CREATE TABLE IF NOT EXISTS app_message_task_refs(
      message_id TEXT PRIMARY KEY REFERENCES app_messages(id),task_id TEXT NOT NULL REFERENCES app_tasks(id));
    CREATE TABLE IF NOT EXISTS app_coordination(
      id TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES app_tasks(id),kind TEXT NOT NULL,
      sender_id TEXT REFERENCES app_agents(id),recipient_id TEXT NOT NULL REFERENCES app_agents(id),
      source_run_id TEXT REFERENCES app_runs(id),return_run_id TEXT REFERENCES app_runs(id),
      request_key TEXT NOT NULL UNIQUE,status TEXT NOT NULL,content TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS app_one_task_result ON app_coordination(source_run_id) WHERE kind='result';
  `);
  if (
    !(db.prepare('PRAGMA table_info(app_run_meta)').all() as { name: string }[]).some(
      (c) => c.name === 'tool_calls',
    )
  )
    db.exec('ALTER TABLE app_run_meta ADD COLUMN tool_calls INTEGER NOT NULL DEFAULT 0');
}
