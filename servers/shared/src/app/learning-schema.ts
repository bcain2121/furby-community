import type Database from 'better-sqlite3';

export function installLearningSchema(db: Database.Database) {
  db.transaction(() => {
    const columns = new Set(
      (db.prepare('PRAGMA table_info(app_learning)').all() as { name: string }[]).map(
        (r) => r.name,
      ),
    );
    for (const [name, type] of [
      ['title', "TEXT NOT NULL DEFAULT ''"],
      ['procedure_json', 'TEXT'],
      ['source_run_id', 'TEXT'],
      ['changed_by', "TEXT NOT NULL DEFAULT 'owner'"],
    ])
      if (!columns.has(name)) db.exec(`ALTER TABLE app_learning ADD COLUMN ${name} ${type}`);
    db.exec(`CREATE TABLE IF NOT EXISTS app_learning_revisions(
    memory_id TEXT NOT NULL REFERENCES app_learning(id),revision INTEGER NOT NULL,content TEXT NOT NULL,title TEXT NOT NULL,kind TEXT NOT NULL,
    procedure_json TEXT,deleted INTEGER NOT NULL,changed_by TEXT NOT NULL,changed_at TEXT NOT NULL,PRIMARY KEY(memory_id,revision));
    CREATE TABLE IF NOT EXISTS app_learning_requests(request_key TEXT PRIMARY KEY,payload_hash TEXT NOT NULL,memory_id TEXT NOT NULL REFERENCES app_learning(id),accepted_revision INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE IF NOT EXISTS app_learning_epochs(agent_id TEXT PRIMARY KEY REFERENCES app_agents(id),generation INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS app_learning_origin ON app_learning(agent_id,deleted);
    INSERT OR IGNORE INTO app_learning_revisions SELECT id,revision,content,title,kind,procedure_json,deleted,changed_by,updated_at FROM app_learning;`);
    if (
      !(db.prepare('PRAGMA table_info(app_learning_requests)').all() as { name: string }[]).some(
        (column) => column.name === 'accepted_revision',
      )
    )
      db.exec(
        'ALTER TABLE app_learning_requests ADD COLUMN accepted_revision INTEGER NOT NULL DEFAULT 1',
      );
  })();
}
