import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { completeCompanionSetupSchema } from './contracts.js';

export function installCompanionSetupSchema(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS app_companion_setup(
    installation_id TEXT PRIMARY KEY REFERENCES app_installation(id),
    completed_at TEXT, request_key TEXT UNIQUE, payload_hash TEXT,
    CHECK((request_key IS NULL)=(payload_hash IS NULL)));
  `);
}

/** Called in the installation-creation transaction. Existing installations are adopted as complete. */
export function initializeCompanionSetup(
  db: Database.Database,
  installationId: string,
  fresh: boolean,
) {
  db.prepare(
    'INSERT OR IGNORE INTO app_companion_setup(installation_id,completed_at) VALUES(?,?)',
  ).run(installationId, fresh ? null : new Date().toISOString());
}

export class CompanionSetup {
  constructor(private readonly store: AppStore) {}
  read() {
    const row = this.row();
    const agent = this.store.agents().find((value) => value.role === 'companion');
    if (!agent) throw new AppError(409, 'The installation has no Companion.');
    return {
      installationId: this.store.installationId,
      agent,
      required: row.completed_at === null,
      completedAt: row.completed_at,
      requestKey: row.request_key,
    };
  }
  complete(raw: z.input<typeof completeCompanionSetupSchema>) {
    const input = completeCompanionSetupSchema.parse(raw);
    const payloadHash = crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
    return this.store.db.transaction(() => {
      const row = this.row();
      if (row.request_key === input.requestKey) {
        if (row.payload_hash !== payloadHash)
          throw new AppError(
            409,
            'This setup request already has different content.',
            'setup_request_conflict',
          );
        // Return the current identity; retrying setup must never restore an older profile.
        return this.read();
      }
      if (row.completed_at !== null)
        throw new AppError(
          409,
          'Companion setup is already complete. Load the saved Companion.',
          'setup_completed',
        );
      const current = this.read().agent;
      if (input.agentId !== current.id)
        throw new AppError(400, 'Setup can only change this installation’s Companion.');
      if (input.revision !== current.revision)
        throw new AppError(
          409,
          'Your Companion changed. Review your setup choices against the saved profile.',
          'setup_revision_conflict',
        );
      this.store.updateAgent(current.id, input.revision, {
        name: input.name,
        appearance: input.appearance,
      });
      this.store.db
        .prepare(
          'UPDATE app_companion_setup SET completed_at=?,request_key=?,payload_hash=? WHERE installation_id=?',
        )
        .run(new Date().toISOString(), input.requestKey, payloadHash, this.store.installationId);
      const saved = this.read();
      this.store.event('companion-setup.completed', saved, current.id);
      return saved;
    })();
  }
  private row() {
    const row = this.store.db
      .prepare(
        'SELECT completed_at,request_key,payload_hash FROM app_companion_setup WHERE installation_id=?',
      )
      .get(this.store.installationId) as
      | { completed_at: string | null; request_key: string | null; payload_hash: string | null }
      | undefined;
    if (!row) throw new AppError(409, 'Companion setup state is unavailable.');
    return row;
  }
}
