import type Database from 'better-sqlite3';
export function installModelPolicySchema(db: Database.Database) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS app_model_policies(agent_id TEXT PRIMARY KEY REFERENCES app_agents(id),revision INTEGER NOT NULL,policy_json TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS app_model_policy_requests(request_key TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES app_agents(id),payload_hash TEXT NOT NULL,accepted_revision INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS app_model_default_requests(request_key TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES app_agents(id),payload_hash TEXT NOT NULL,accepted_revision INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS app_task_model_routes(task_id TEXT PRIMARY KEY REFERENCES app_tasks(id),model TEXT NOT NULL,thinking TEXT NOT NULL,policy_revision INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS app_task_model_revisions(task_id TEXT PRIMARY KEY REFERENCES app_tasks(id),revision INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS app_task_model_requests(request_key TEXT PRIMARY KEY,task_id TEXT NOT NULL REFERENCES app_tasks(id),payload_hash TEXT NOT NULL,accepted_revision INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS app_run_models(run_id TEXT PRIMARY KEY REFERENCES app_runs(id),mode TEXT NOT NULL,policy_json TEXT NOT NULL,requested_thinking TEXT NOT NULL,effective_thinking TEXT,
    max_seconds INTEGER NOT NULL,max_tool_calls INTEGER NOT NULL,max_output_tokens INTEGER NOT NULL,max_provider_calls INTEGER NOT NULL,max_context_bytes INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS app_model_calls(run_id TEXT NOT NULL REFERENCES app_runs(id),sequence INTEGER NOT NULL,model TEXT NOT NULL,purpose TEXT NOT NULL,
    context_bytes INTEGER NOT NULL,context_hash TEXT NOT NULL,token_cap INTEGER NOT NULL,status TEXT NOT NULL DEFAULT 'reserved',output_tokens INTEGER,input_tokens INTEGER,error TEXT,
    PRIMARY KEY(run_id,sequence));
`);
}
