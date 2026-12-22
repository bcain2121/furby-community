import { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
export const integrationPreferenceSchema = z
  .object({
    service: z.string().regex(/^[a-z][a-z0-9_-]{0,79}$/u),
    account: z.string().trim().min(1).max(200),
    capability: z.string().trim().min(1).max(100).default('*'),
    source: z.enum(['extension', 'mcp', 'composio']),
    integrationId: z.string().min(1).max(200),
    accountId: z.string().min(1).max(200),
    revision: z.number().int().nonnegative(),
  })
  .strict();
/** A routing preference never moves credentials, grants capabilities or changes a saved effect. */
export class IntegrationRoutes {
  constructor(readonly store: AppStore) {
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS app_integration_preferences(service TEXT NOT NULL,account TEXT NOT NULL,capability TEXT NOT NULL,source TEXT NOT NULL,integration_id TEXT NOT NULL,account_id TEXT NOT NULL,revision INTEGER NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(service,account,capability))',
    );
  }
  context(agentId: string) {
    return this.store.agent(agentId).role === 'companion'
      ? this.list()
      : { defaults: [], preferences: [] };
  }
  list() {
    return {
      defaults: [
        {
          service: 'gmail',
          source: 'composio',
          integrationId: 'gmail',
          capability: '*',
          reason: 'Prioritize connected Composio Gmail accounts over legacy Gmail CLI skills',
        },
        {
          service: 'googledrive',
          source: 'composio',
          integrationId: 'googledrive',
          capability: '*',
          reason: 'Prioritize connected Composio Google Drive accounts over legacy Drive CLI skills',
        },
        {
          service: 'googlecalendar',
          source: 'composio',
          integrationId: 'googlecalendar',
          capability: '*',
          reason: 'Prioritize connected Composio Google Calendar accounts over legacy Calendar CLI skills',
        },
      ],
      preferences: this.store.db
        .prepare(
          'SELECT service,account,capability,source,integration_id AS integrationId,account_id AS accountId,revision,updated_at AS updatedAt FROM app_integration_preferences ORDER BY service,account,capability',
        )
        .all(),
    };
  }
  prefer(raw: z.input<typeof integrationPreferenceSchema>) {
    const i = integrationPreferenceSchema.parse(raw);
    return this.store.db
      .transaction(() => {
        const old = this.store.db
          .prepare(
            'SELECT revision FROM app_integration_preferences WHERE service=? AND account=? AND capability=?',
          )
          .get(i.service, i.account, i.capability) as { revision: number } | undefined;
        if ((old?.revision ?? 0) !== i.revision)
          throw new AppError(
            409,
            'This integration preference changed; inspect current routing first',
          );
        this.store.db
          .prepare(
            'INSERT INTO app_integration_preferences VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(service,account,capability) DO UPDATE SET source=excluded.source,integration_id=excluded.integration_id,account_id=excluded.account_id,revision=excluded.revision,updated_at=excluded.updated_at',
          )
          .run(
            i.service,
            i.account,
            i.capability,
            i.source,
            i.integrationId,
            i.accountId,
            i.revision + 1,
            new Date().toISOString(),
          );
        this.store.event('integration.updated', { preference: true });
        return this.list();
      })
      .immediate();
  }
}
