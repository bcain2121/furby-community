import type Database from 'better-sqlite3';
export function installMinionDeletionSchema(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS app_minion_deletion_reviews(
    id TEXT PRIMARY KEY,request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,review_json TEXT NOT NULL,manifest_json TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_minion_deletions(
    request_key TEXT PRIMARY KEY,payload_hash TEXT NOT NULL,review_id TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL,targets_json TEXT NOT NULL,manifest_json TEXT NOT NULL,stage TEXT NOT NULL,error TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_deleted_minions(
    agent_id TEXT PRIMARY KEY REFERENCES app_agents(id),request_key TEXT NOT NULL REFERENCES app_minion_deletions(request_key),deleted_at TEXT);
  `);
}
