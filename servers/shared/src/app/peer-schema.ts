import type Database from 'better-sqlite3';

/** Policy records only. Installing this schema never dispatches a message or wakes an agent. */
export function installPeerSchema(db: Database.Database) {
  db.transaction(() =>
    db.exec(`
  CREATE TABLE IF NOT EXISTS app_peer_links(
    id TEXT PRIMARY KEY,sender_id TEXT NOT NULL REFERENCES app_agents(id),recipient_id TEXT NOT NULL REFERENCES app_agents(id),
    parent_id TEXT REFERENCES app_peer_links(id),parent_revision INTEGER,purpose TEXT NOT NULL,source_kinds_json TEXT NOT NULL,artifact_ids_json TEXT NOT NULL,
    owner_note TEXT NOT NULL,expires_at INTEGER,max_hops INTEGER NOT NULL,max_messages INTEGER NOT NULL,max_seconds INTEGER NOT NULL,max_tool_calls INTEGER NOT NULL,max_output_tokens INTEGER NOT NULL,
    allow_companion_allocation INTEGER NOT NULL,issued_by TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',revision INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS app_peer_links_sender ON app_peer_links(sender_id);
  CREATE TABLE IF NOT EXISTS app_peer_link_requests(request_key TEXT PRIMARY KEY,payload_hash TEXT NOT NULL,link_id TEXT NOT NULL REFERENCES app_peer_links(id),accepted_revision INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS app_peer_contexts(id TEXT PRIMARY KEY,request_key TEXT NOT NULL UNIQUE,request_hash TEXT NOT NULL,
    source_run_id TEXT NOT NULL REFERENCES app_runs(id),link_id TEXT NOT NULL REFERENCES app_peer_links(id),link_revision INTEGER NOT NULL,authority_stamp TEXT NOT NULL,
    sender_id TEXT NOT NULL REFERENCES app_agents(id),recipient_id TEXT NOT NULL REFERENCES app_agents(id),payload_json TEXT NOT NULL,payload_hash TEXT NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS app_peer_roots(id TEXT PRIMARY KEY REFERENCES app_peer_contexts(id),source_run_id TEXT NOT NULL REFERENCES app_runs(id),source_thread_id TEXT NOT NULL REFERENCES app_threads(id),
    status TEXT NOT NULL DEFAULT 'active',deadline_at INTEGER NOT NULL,error TEXT,revision INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS app_peer_work(id TEXT PRIMARY KEY,root_id TEXT NOT NULL REFERENCES app_peer_roots(id),parent_id TEXT REFERENCES app_peer_work(id),
    request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,link_id TEXT NOT NULL REFERENCES app_peer_links(id),link_revision INTEGER NOT NULL,authority_stamp TEXT NOT NULL,
    sender_id TEXT NOT NULL REFERENCES app_agents(id),recipient_id TEXT NOT NULL REFERENCES app_agents(id),path_json TEXT NOT NULL,instruction TEXT NOT NULL,
    task_id TEXT NOT NULL UNIQUE REFERENCES app_tasks(id),thread_id TEXT NOT NULL UNIQUE REFERENCES app_threads(id),status TEXT NOT NULL DEFAULT 'queued',
    deadline_at INTEGER NOT NULL,latest_run_id TEXT REFERENCES app_runs(id),admission_attempts INTEGER NOT NULL DEFAULT 0,next_admission_at INTEGER NOT NULL DEFAULT 0,
    tool_calls INTEGER NOT NULL DEFAULT 0,provider_calls INTEGER NOT NULL DEFAULT 0,output_tokens INTEGER NOT NULL DEFAULT 0,reserved_tokens INTEGER NOT NULL DEFAULT 0,
    error TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS app_peer_work_root ON app_peer_work(root_id);
  CREATE TABLE IF NOT EXISTS app_peer_runs(run_id TEXT PRIMARY KEY REFERENCES app_runs(id),work_id TEXT NOT NULL REFERENCES app_peer_work(id));
  CREATE TABLE IF NOT EXISTS app_peer_replies(id TEXT PRIMARY KEY,work_id TEXT NOT NULL UNIQUE REFERENCES app_peer_work(id),link_id TEXT REFERENCES app_peer_links(id),link_revision INTEGER,authority_stamp TEXT,
    kind TEXT NOT NULL,content TEXT NOT NULL,payload_hash TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'saved',applied_run_id TEXT REFERENCES app_runs(id),created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS app_peer_returns(source_run_id TEXT PRIMARY KEY REFERENCES app_runs(id),request_key TEXT NOT NULL UNIQUE,payload_json TEXT NOT NULL,payload_hash TEXT NOT NULL,
    return_run_id TEXT REFERENCES app_runs(id),status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,next_attempt_at INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS app_peer_source_stops(source_run_id TEXT PRIMARY KEY REFERENCES app_runs(id),created_at TEXT NOT NULL);
`),
  )();
}
