import { stableOperationId } from './access.js';
import { composioMetaTool, compactComposioProviderResult } from './composio-contracts.js';
import crypto from 'node:crypto';
import { z } from 'zod';
import { validateToolArguments } from '@earendil-works/pi-ai';
import type Database from 'better-sqlite3';
import type { AppStore, AppRun } from './store.js';
import { AppError } from './errors.js';
import { connectionHash } from './connection-manifest.js';
import { canPresentChatAction } from './chat-action-scope.js';
import type { ComposioSdk, ComposioScope } from './composio-sdk.js';
import { rejectAuthChatInput } from './auth-input-policy.js';

export const prepareComposioActionSchema = z
  .object({
    searchId: z.uuid(),
    toolkit: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/u),
    accountId: z.string().min(1).max(200),
    toolSlug: z.string().regex(/^[A-Z][A-Z0-9_]{1,199}$/u),
    title: z.string().trim().min(1).max(160),
    arguments: z.record(z.string(), z.json()),
  })
  .strict();
export const editComposioActionSchema = z
  .object({ revision: z.number().int().positive(), arguments: z.record(z.string(), z.json()) })
  .strict();
export const approveComposioActionSchema = z
  .object({
    requestKey: z.uuid(),
    revision: z.number().int().positive(),
    packetHash: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();
export const composioActionViewSchema = z.object({
  id: z.uuid(),
  source: z.literal('composio'),
  provider: z.literal('platform'),
  authorization: z.enum(['owner-review', 'read-only', 'granted-access']),
  toolkit: z.string(),
  accountId: z.string(),
  toolSlug: z.string(),
  title: z.string(),
  arguments: z.record(z.string(), z.json()),
  schema: z.json(),
  revision: z.number().int().positive(),
  status: z.enum([
    'pending',
    'ready-read',
    'ready-granted',
    'running',
    'succeeded',
    'failed',
    'uncertain',
    'declined',
  ]),
  packetHash: z.string(),
  sourceAgentId: z.uuid(),
  sourceThreadId: z.uuid(),
  sourceRunId: z.uuid().nullable(),
  result: z.json().nullable(),
  error: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
type Row = {
  id: string;
  toolkit: string;
  account_id: string;
  tool_slug: string;
  title: string;
  arguments_json: string;
  schema_json: string;
  revision: number;
  status: string;
  source_agent: string;
  source_thread: string;
  source_run: string | null;
  config_hash: string;
  packet_hash: string;
  result_json: string | null;
  error: string | null;
  operation_key: string;
  created_at: string;
  updated_at: string;
  authorization: string;
};
type Access = (agentId: string, toolkit: string, accountId: string) => ComposioScope;
const at = () => new Date().toISOString();
export const executableComposioSchema = (schema: any): any => {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return schema;
  const out: any = {};
  for (const [key, value] of Object.entries(schema)) {
    if (['description', 'title', 'examples'].includes(key)) continue;
    if (
      ['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas'].includes(
        key,
      ) &&
      value &&
      typeof value === 'object'
    )
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, executableComposioSchema(child)]),
      );
    else if (['allOf', 'anyOf', 'oneOf', 'prefixItems'].includes(key) && Array.isArray(value))
      out[key] = value.map(executableComposioSchema);
    else if (
      [
        'items',
        'additionalProperties',
        'contains',
        'not',
        'if',
        'then',
        'else',
        'unevaluatedProperties',
        'propertyNames',
      ].includes(key)
    )
      out[key] = executableComposioSchema(value);
    else out[key] = value;
  }
  return out;
};

export function installComposioActionSchema(db: Database.Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS app_composio_actions(id TEXT PRIMARY KEY,toolkit TEXT NOT NULL,account_id TEXT NOT NULL,tool_slug TEXT NOT NULL,title TEXT NOT NULL,arguments_json TEXT NOT NULL,schema_json TEXT NOT NULL,revision INTEGER NOT NULL,status TEXT NOT NULL,source_agent TEXT NOT NULL,source_thread TEXT NOT NULL,source_run TEXT,config_hash TEXT NOT NULL,packet_hash TEXT NOT NULL,result_json TEXT,error TEXT,operation_key TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
   CREATE TABLE IF NOT EXISTS app_composio_action_posts(action_id TEXT NOT NULL,thread_id TEXT NOT NULL,posted_at TEXT NOT NULL,PRIMARY KEY(action_id,thread_id));
   CREATE TABLE IF NOT EXISTS app_composio_action_approvals(request_key TEXT PRIMARY KEY,action_id TEXT NOT NULL,device_id TEXT NOT NULL,revision INTEGER NOT NULL,packet_hash TEXT NOT NULL,created_at TEXT NOT NULL);`);
  if (
    !(db.prepare('PRAGMA table_info(app_composio_actions)').all() as { name: string }[]).some(
      (c) => c.name === 'authorization',
    )
  )
    db.exec(
      "ALTER TABLE app_composio_actions ADD COLUMN authorization TEXT NOT NULL DEFAULT 'owner-review'",
    );
}

/** Exact generic service actions. Preparing/editing/rendering never invokes a provider effect. */
export class ComposioActions {
  private active = new Set<Promise<unknown>>();
  private controllers = new Set<AbortController>();
  constructor(
    readonly store: AppStore,
    private sdk: ComposioSdk,
    private access: Access,
  ) {
    installComposioActionSchema(store.db);
    store.db
      .prepare(
        "UPDATE app_composio_actions SET status='uncertain',error='The server restarted before the provider result was confirmed. This action was not resent.',updated_at=? WHERE status IN ('running','ready-read','ready-granted')",
      )
      .run(at());
  }
  private row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_composio_actions WHERE id=?').get(id) as
      Row | undefined;
    if (!row) throw new AppError(404, 'Composio action was not found');
    if (this.store.minionDeletions.isDeleted(row.source_agent))
      throw new AppError(410, 'This Minion action was deleted and is no longer available');
    return row;
  }
  private view(row: Row) {
    return {
      id: row.id,
      source: 'composio',
      provider: 'platform',
      authorization: row.authorization,
      toolkit: row.toolkit,
      accountId: row.account_id,
      toolSlug: row.tool_slug,
      title: row.title,
      arguments: JSON.parse(row.arguments_json),
      schema: JSON.parse(row.schema_json),
      revision: row.revision,
      status: row.status,
      packetHash: row.packet_hash,
      sourceAgentId: row.source_agent,
      sourceThreadId: row.source_thread,
      sourceRunId: row.source_run,
      result: row.result_json ? JSON.parse(row.result_json) : null,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  get(id: string) {
    return this.view(this.row(id));
  }
  forChat(threadId: string, id: string) {
    const row = this.row(id);
    if (!canPresentChatAction(this.store, threadId, row.source_thread, row.source_agent))
      throw new AppError(404, 'This action is outside the current conversation');
    return this.view(row);
  }
  forRun(run: AppRun, id: string) {
    this.store.claims.assertWorker(run.id);
    const row = this.row(id);
    if (
      this.store.run(run.id).status !== 'running' ||
      !canPresentChatAction(this.store, run.threadId, row.source_thread, row.source_agent)
    )
      throw new AppError(403, 'This action is outside the current identity');
    this.access(run.agentId, row.toolkit, row.account_id);
    return this.view(row);
  }
  repostFromRun(run: AppRun, id: string) {
    const value = this.forRun(run, id);
    this.store.db
      .prepare(
        'INSERT INTO app_composio_action_posts VALUES(?,?,?) ON CONFLICT(action_id,thread_id) DO UPDATE SET posted_at=excluded.posted_at',
      )
      .run(id, run.threadId, at());
    this.changed(this.row(id));
    return { ...value, reposted: true };
  }
  private changed(row: Row) {
    this.store.event(
      'integration.updated',
      { actionId: row.id },
      row.source_agent,
      row.source_thread,
      row.source_run ?? undefined,
    );
  }
  private arguments(tool: string, schema: any, args: Record<string, unknown>) {
    rejectAuthChatInput(JSON.stringify(args));
    if (Buffer.byteLength(JSON.stringify(args)) > 128 * 1024)
      throw new AppError(413, 'Action fields exceed the supported size');
    try {
      return validateToolArguments(
        { name: tool, description: 'Composio app action', parameters: schema },
        { type: 'toolCall', id: crypto.randomUUID(), name: tool, arguments: args as any },
      );
    } catch {
      throw new AppError(
        400,
        'These action fields do not match the current tool schema. Correct the fields before reviewing.',
        'composio_invalid_fields',
      );
    }
  }
  private packet(
    row: Pick<Row, 'toolkit' | 'account_id' | 'tool_slug' | 'config_hash'>,
    schema: any,
    args: unknown,
  ) {
    return connectionHash({
      source: 'composio',
      provider: 'platform',
      ...row,
      schema: executableComposioSchema(schema),
      arguments: args,
    });
  }
  prepare(
    source: { agentId: string; threadId: string; runId?: string },
    key: string,
    raw: z.input<typeof prepareComposioActionSchema>,
    schema: any,
    authorization: 'owner-review' | 'read-only' | 'granted-access' = 'owner-review',
  ) {
    const input = prepareComposioActionSchema.parse(raw);
    if (composioMetaTool(input.toolSlug))
      throw new AppError(
        400,
        'Choose an app-toolkit action, not a remote shell, proxy or meta tool.',
      );
    const thread = this.store.thread(source.threadId);
    if (thread.agentId !== source.agentId)
      throw new AppError(403, 'Action source does not belong to its executor');
    this.access(source.agentId, input.toolkit, input.accountId);
    const args = this.arguments(input.toolSlug, schema, input.arguments),
      binding = {
        toolkit: input.toolkit,
        account_id: input.accountId,
        tool_slug: input.toolSlug,
        config_hash: this.sdk.row().config_hash,
      },
      packet = this.packet(binding, schema, args);
    const old = this.store.db
      .prepare('SELECT * FROM app_composio_actions WHERE operation_key=?')
      .get(key) as Row | undefined;
    if (old) {
      if (
        old.packet_hash !== packet ||
        old.source_agent !== source.agentId ||
        old.source_thread !== source.threadId
      )
        throw new AppError(409, 'This action preparation has different content');
      return this.view(old);
    }
    const id = crypto.randomUUID(),
      time = at();
    this.store.db
      .prepare(
        'INSERT INTO app_composio_actions(id,toolkit,account_id,tool_slug,title,arguments_json,schema_json,revision,status,source_agent,source_thread,source_run,config_hash,packet_hash,result_json,error,operation_key,created_at,updated_at,authorization) VALUES(?,?,?,?,?,?,?,1,?,?,?,?,?,?,NULL,NULL,?,?,?,?)',
      )
      .run(
        id,
        input.toolkit,
        input.accountId,
        input.toolSlug,
        input.title,
        JSON.stringify(args),
        JSON.stringify(schema),
        authorization === 'read-only'
          ? 'ready-read'
          : authorization === 'granted-access'
            ? 'ready-granted'
            : 'pending',
        source.agentId,
        source.threadId,
        source.runId ?? null,
        binding.config_hash,
        packet,
        key,
        time,
        time,
        authorization,
      );
    const row = this.row(id);
    this.changed(row);
    return this.view(row);
  }
  edit(id: string, raw: z.input<typeof editComposioActionSchema>) {
    const input = editComposioActionSchema.parse(raw);
    return this.store.db
      .transaction(() => {
        const row = this.row(id);
        if (row.status !== 'pending' || row.revision !== input.revision)
          throw new AppError(
            409,
            'This action changed or has already been decided. Refresh its saved card.',
          );
        this.access(row.source_agent, row.toolkit, row.account_id);
        const schema = JSON.parse(row.schema_json),
          args = this.arguments(row.tool_slug, schema, input.arguments);
        const packet = this.packet(
          {
            toolkit: row.toolkit,
            account_id: row.account_id,
            tool_slug: row.tool_slug,
            config_hash: row.config_hash,
          },
          schema,
          args,
        );
        this.store.db
          .prepare(
            'UPDATE app_composio_actions SET arguments_json=?,packet_hash=?,revision=revision+1,updated_at=? WHERE id=?',
          )
          .run(JSON.stringify(args), packet, at(), id);
        this.changed(this.row(id));
        return this.get(id);
      })
      .immediate();
  }
  decline(id: string, revision: number) {
    return this.store.db
      .transaction(() => {
        const row = this.row(id);
        if (row.status === 'declined') return this.view(row);
        if (row.status !== 'pending' || row.revision !== revision)
          throw new AppError(409, 'This action changed or was already decided');
        this.store.db
          .prepare("UPDATE app_composio_actions SET status='declined',updated_at=? WHERE id=?")
          .run(at(), id);
        if (this.store.thread(row.source_thread).kind === 'task') {
          this.store.resumeTaskFromOwnerGate(
            row.source_thread,
            `Owner declined Composio action ${row.tool_slug} (${id}). Do not retry without owner request.`,
            stableOperationId(`composio-action-resume:${id}:declined`),
          );
        }
        this.changed(this.row(id));
        return this.get(id);
      })
      .immediate();
  }
  async approve(
    id: string,
    deviceId: string,
    raw: z.input<typeof approveComposioActionSchema>,
    reauthorize: () => void,
  ) {
    const input = approveComposioActionSchema.parse(raw);
    reauthorize();
    const row = this.row(id);
    const replay = this.store.db
      .prepare(
        'SELECT action_id,revision,packet_hash FROM app_composio_action_approvals WHERE request_key=?',
      )
      .get(input.requestKey) as
      { action_id: string; revision: number; packet_hash: string } | undefined;
    if (replay) {
      if (
        replay.action_id !== id ||
        replay.revision !== input.revision ||
        replay.packet_hash !== input.packetHash
      )
        throw new AppError(409, 'This approval key has different content');
      return this.get(id);
    }
    if (
      row.status !== 'pending' ||
      row.revision !== input.revision ||
      row.packet_hash !== input.packetHash
    )
      throw new AppError(409, 'Review the latest saved version before approving this action.');
    if (this.sdk.row().config_hash !== row.config_hash)
      throw new AppError(
        409,
        'The Composio project connection changed. Prepare and review this action again.',
      );
    const scope = this.access(row.source_agent, row.toolkit, row.account_id);
    const accounts = await this.sdk.accounts(scope, row.toolkit);
    reauthorize();
    if (!accounts.some((a) => a.id === row.account_id && a.status.toUpperCase() === 'ACTIVE'))
      throw new AppError(
        409,
        'The exact account is no longer active. Reconnect it before a new review.',
      );
    const definitions = await this.sdk.definition(scope, row.toolkit, row.tool_slug);
    reauthorize();
    const schema = definitions.schema;
    if (
      !schema ||
      connectionHash(executableComposioSchema(schema)) !==
        connectionHash(executableComposioSchema(JSON.parse(row.schema_json)))
    )
      throw new AppError(
        409,
        'This tool’s input schema changed. Prepare and review its current fields again.',
        'composio_schema_changed',
      );
    this.store.db
      .transaction(() => {
        reauthorize();
        this.access(row.source_agent, row.toolkit, row.account_id);
        const current = this.row(id);
        if (
          current.status !== 'pending' ||
          current.revision !== input.revision ||
          current.packet_hash !== input.packetHash ||
          this.sdk.row().config_hash !== row.config_hash
        )
          throw new AppError(409, 'This action changed or was already claimed.');
        this.store.db
          .prepare('INSERT INTO app_composio_action_approvals VALUES(?,?,?,?,?,?)')
          .run(input.requestKey, id, deviceId, row.revision, row.packet_hash, at());
        this.store.db
          .prepare("UPDATE app_composio_actions SET status='running',updated_at=? WHERE id=?")
          .run(at(), id);
        this.changed(this.row(id));
      })
      .immediate();
    return this.dispatch(row, scope);
  }
  async readPrepared(id: string, assert: () => void) {
    if (this.row(id).authorization !== 'read-only')
      throw new AppError(403, 'This action requires an exact owner review');
    return this.executeGranted(id, assert);
  }
  async executeGranted(id: string, assert: () => void) {
    const row = this.row(id);
    assert();
    if (!['read-only', 'granted-access'].includes(row.authorization))
      throw new AppError(403, 'This action requires an exact owner review');
    if (!['ready-read', 'ready-granted'].includes(row.status)) return this.view(row);
    const scope = this.access(row.source_agent, row.toolkit, row.account_id);
    this.store.db
      .prepare(
        "UPDATE app_composio_actions SET status='running',updated_at=? WHERE id=? AND status IN ('ready-read','ready-granted')",
      )
      .run(at(), id);
    this.dispatch(row, scope, assert);
    await Promise.allSettled([...this.active]);
    assert();
    return this.get(id);
  }

  private dispatch(row: Row, scope: ComposioScope, assert: () => void = () => {}) {
    const id = row.id,
      control = new AbortController();
    this.controllers.add(control);
    const work = (async () => {
      try {
        const result = await this.sdk.execute(
          scope,
          row.tool_slug,
          JSON.parse(row.arguments_json),
          row.account_id,
          control.signal,
          () => {
            assert();
            this.access(row.source_agent, row.toolkit, row.account_id);
            if (this.sdk.row().config_hash !== row.config_hash)
              throw new AppError(409, 'The project connection changed before dispatch');
          },
        );
        const compacted = compactComposioProviderResult(row.tool_slug, result);
        if (Buffer.byteLength(JSON.stringify(compacted)) > 1024 * 1024)
          throw new AppError(
            502,
            'The provider result exceeded the saved preview limit. The action may have completed.',
            'composio_transport_failed',
          );
        this.store.db
          .prepare(
            "UPDATE app_composio_actions SET status='succeeded',result_json=?,error=NULL,updated_at=? WHERE id=? AND status='running'",
          )
          .run(JSON.stringify(compacted), at(), id);
      } catch (error) {
        const confirmed = error instanceof AppError && error.code === 'composio_provider_failed';
        this.store.db
          .prepare(
            "UPDATE app_composio_actions SET status=?,error=?,updated_at=? WHERE id=? AND status='running'",
          )
          .run(
            confirmed ? 'failed' : 'uncertain',
            error instanceof AppError
              ? error.message
              : 'The provider result was not confirmed. This action was not resent.',
            at(),
            id,
          );
      } finally {
        this.controllers.delete(control);
        const settled = this.row(id);
        this.changed(settled);
        if (
          settled.authorization === 'owner-review' &&
          ['succeeded', 'failed', 'uncertain'].includes(settled.status) &&
          this.store.thread(settled.source_thread).kind === 'task'
        ) {
          this.store.resumeTaskFromOwnerGate(
            settled.source_thread,
            `Owner-reviewed Composio action ${settled.tool_slug} (${id}) finished with status=${settled.status}. Inspect ${id} if needed and continue your task.`,
            stableOperationId(`composio-action-resume:${id}:${settled.status}`),
          );
        }
      }
    })();
    this.active.add(work);
    void work.finally(() => this.active.delete(work));
    return this.get(id);
  }
  async close() {
    for (const c of this.controllers) c.abort(Error('Server is shutting down'));
    await Promise.allSettled([...this.active]);
  }
}
