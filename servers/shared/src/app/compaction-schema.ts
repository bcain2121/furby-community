import type Database from 'better-sqlite3';

/** Rebuildable context caches. Original dialogue remains in native Pi session files. */
export function installAppCompactionSchema(db: Database.Database) {
  db.transaction(() =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS app_context_cache(
      key TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES app_agents(id),thread_id TEXT NOT NULL REFERENCES app_threads(id),
      purpose TEXT NOT NULL,session_id TEXT NOT NULL,epoch TEXT NOT NULL,kind TEXT NOT NULL,
      source_hash TEXT NOT NULL,boundary_id TEXT NOT NULL,summary TEXT NOT NULL,created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS app_context_cache_scope ON app_context_cache(agent_id,thread_id,purpose,session_id);
    DROP TRIGGER IF EXISTS app_context_learning_insert;
    CREATE TRIGGER IF NOT EXISTS app_context_learning_update AFTER UPDATE ON app_learning BEGIN
      DELETE FROM app_context_cache WHERE agent_id=NEW.agent_id OR agent_id=(SELECT parent_id FROM app_agents WHERE id=NEW.agent_id)
        OR agent_id=OLD.agent_id OR agent_id=(SELECT parent_id FROM app_agents WHERE id=OLD.agent_id);
    END;
    CREATE TRIGGER IF NOT EXISTS app_context_learning_delete AFTER DELETE ON app_learning BEGIN
      DELETE FROM app_context_cache WHERE agent_id=OLD.agent_id OR agent_id=(SELECT parent_id FROM app_agents WHERE id=OLD.agent_id);
    END;
  `),
  )();
}
