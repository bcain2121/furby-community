import type Database from 'better-sqlite3';

/** Additive workspace policy/effect records are available even when no executor is constructed. */
export function installWorkspaceSchema(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS app_access_grants(
    id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES app_agents(id),resource_agent_id TEXT NOT NULL REFERENCES app_agents(id),
    parent_id TEXT REFERENCES app_access_grants(id),issued_by TEXT NOT NULL,path TEXT NOT NULL,scope TEXT NOT NULL,
    operations_json TEXT NOT NULL,max_bytes INTEGER NOT NULL,expires_at INTEGER,delegable_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',revision INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS app_access_agent ON app_access_grants(agent_id,status);
    CREATE TABLE IF NOT EXISTS app_access_requests(request_key TEXT PRIMARY KEY,payload_hash TEXT NOT NULL,grant_id TEXT NOT NULL REFERENCES app_access_grants(id));
    CREATE TABLE IF NOT EXISTS app_file_effects(id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES app_runs(id),agent_id TEXT NOT NULL REFERENCES app_agents(id),
      grant_id TEXT NOT NULL REFERENCES app_access_grants(id),resource_agent_id TEXT NOT NULL REFERENCES app_agents(id),path TEXT NOT NULL,payload_hash TEXT NOT NULL,
      content_hash TEXT NOT NULL,status TEXT NOT NULL,result_json TEXT,error TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS app_file_effect_run ON app_file_effects(run_id);
    CREATE INDEX IF NOT EXISTS app_file_effect_path ON app_file_effects(resource_agent_id,path,status);`);
}
