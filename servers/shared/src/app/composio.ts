import { workerModule, workerNodeArgs } from '../runtime/worker-module.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork, type ChildProcess } from 'node:child_process';
import type { z } from 'zod';
import type { AppStore, AppRun } from './store.js';
import { uuid, now } from './store.js';
import { config } from '../config/env.js';
import { AppError } from './errors.js';
import type { AppConnections } from './connections.js';
import { connectionHash } from './connection-manifest.js';
import {
  composioRequestSchema,
  composioData,
  composioMetaTool,
  projectComposioSearch,
  projectAccounts,
  projectCalendarRead,
  compactComposioProviderResult,
  validateCatalogCall,
  type ComposioAction,
} from './composio-contracts.js';
import { canPresentChatAction } from './chat-action-scope.js';
import { ComposioSdk, type ComposioScope } from './composio-sdk.js';
import { ComposioActions, prepareComposioActionSchema } from './composio-actions.js';

type Actor = { key: string; agentId?: string; admin?: boolean; owner?: boolean; check: () => void };
type Row = {
  id: string;
  connection_id: string;
  actor_key: string;
  request_key: string;
  payload_hash: string;
  action: string;
  status: string;
  result_json: string | null;
  created_at: string;
};
type Live = { child: ChildProcess; result?: any; actor: Actor; cancel: () => void };
const writeActions = new Set(['connect', 'disconnect', 'grant']);
const readOnlyActions = new Set(['search', 'accounts', 'schema', 'grants', 'calendars', 'events']);
const actionableRowClause =
  "(io.action='connect' OR (io.status!='succeeded' AND (io.action IN ('connect','disconnect','grant') OR io.actor_key LIKE 'device:%')))";
const calendarTools = {
  calendars: 'GOOGLECALENDAR_LIST_CALENDARS',
  events: 'GOOGLECALENDAR_EVENTS_LIST',
} as const;
/** Paired-owner setup/read sessions. No model, remote shell, Minion or background MCP execution. */
export class ComposioIntegrations {
  private live = new Map<string, Live>();
  private recent = new Map<string, any>();
  private closed = false;
  readonly sdk: ComposioSdk;
  readonly actions: ComposioActions;
  private pending = new Set<Promise<void>>();
  constructor(
    readonly store: AppStore,
    private connections: AppConnections,
    private testInvoke?: (tool: string, args: any) => Promise<any>,
  ) {
    store.db.exec(
      `CREATE TABLE IF NOT EXISTS app_integration_operations(id TEXT PRIMARY KEY,connection_id TEXT NOT NULL,actor_key TEXT NOT NULL,request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,action TEXT NOT NULL,status TEXT NOT NULL,result_json TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL)`,
    );
    store.db.exec(
      `CREATE TABLE IF NOT EXISTS app_integration_grants(agent_id TEXT NOT NULL,connection_id TEXT NOT NULL,toolkit TEXT NOT NULL,account_id TEXT NOT NULL,config_hash TEXT NOT NULL,status TEXT NOT NULL,revision INTEGER NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(agent_id,connection_id,toolkit,account_id))`,
    );
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS app_integration_chat_operations(operation_id TEXT PRIMARY KEY REFERENCES app_integration_operations(id),context_id TEXT NOT NULL,thread_id TEXT NOT NULL REFERENCES app_threads(id),operation_json TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS integration_chat_context ON app_integration_chat_operations(context_id);`);
    store.db
      .prepare(
        "UPDATE app_integration_operations SET status='uncertain',updated_at=? WHERE status='running'",
      )
      .run(now());
    this.sdk = new ComposioSdk(store);
    this.actions = new ComposioActions(store, this.sdk, (agent, toolkit, account) =>
      this.actionScope(agent, toolkit, account),
    );
  }
  status() {
    return {
      platform: this.sdk.status(),
      legacyConnect: this.connections
        .catalog()
        .connections.filter(
          (c) =>
            c.config.url === 'https://connect.composio.dev/mcp' &&
            !['removed', 'disabled'].includes(c.status),
        )
        .map((c) => ({ id: c.id, name: c.name, status: c.status })),
    };
  }
  private scope(actor: Actor, connectionId: string): ComposioScope {
    return {
      owner: actor.owner === true,
      agentId: actor.agentId,
      grants: actor.owner
        ? []
        : this.grants(actor, connectionId).map((g) => ({
            toolkit: g.toolkit,
            accountId: g.account_id,
          })),
    };
  }
  private actionScope(agentId: string, toolkit: string, accountId: string): ComposioScope {
    const agent = this.store.agent(agentId);
    if (agent.status !== 'active') throw new AppError(403, 'This identity is inactive');
    const actor: Actor = {
      key: 'agent:' + agentId,
      agentId,
      owner: agent.role === 'companion',
      check: () => {},
    };
    const scope = this.scope(actor, this.sdk.id);
    if (
      !scope.owner &&
      !scope.grants.some((g) => g.toolkit === toolkit && g.accountId === accountId)
    )
      throw new AppError(403, 'This exact account is no longer shared with this identity');
    return scope;
  }
  private sameActor(a: string, b: string) {
    if (a === b) return true;
    if (!a.startsWith('run:') || !b.startsWith('run:')) return false;
    const left = this.store.run(a.slice(4)),
      right = this.store.run(b.slice(4));
    return left.agentId === right.agentId && left.threadId === right.threadId;
  }
  async prepareFromRun(
    run: AppRun,
    raw: z.input<typeof prepareComposioActionSchema>,
    key: string,
    mode: boolean | 'execute' = false,
  ) {
    const input = prepareComposioActionSchema.parse(raw);
    this.store.claims.assertWorker(run.id);
    if (
      this.store.run(run.id).status !== 'running' ||
      !['owner', 'task'].includes(run.origin ?? 'owner')
    )
      throw new AppError(403, 'This run is no longer active');
    const actor: Actor = {
      key: 'run:' + run.id,
      agentId: run.agentId,
      owner: this.store.agent(run.agentId).role === 'companion',
      check: () => this.store.claims.assertWorker(run.id),
    };
    const search = this.source(actor, input.searchId, this.sdk.id, input.toolkit);
    if (!search.tools.some((t: any) => t.slug === input.toolSlug))
      throw new AppError(
        400,
        'Choose a tool returned by this app search; search for the requested action first.',
      );
    const scope = this.actionScope(run.agentId, input.toolkit, input.accountId),
      accounts = await this.sdk.accounts(scope, input.toolkit);
    actor.check();
    if (!accounts.some((a) => a.id === input.accountId && a.status.toUpperCase() === 'ACTIVE'))
      throw new AppError(409, 'Select an exact active account returned by account lookup');
    const definition = await this.sdk.definition(scope, input.toolkit, input.toolSlug);
    actor.check();
    this.actionScope(run.agentId, input.toolkit, input.accountId);
    const schema = definition.schema;
    if (!schema) throw new AppError(409, 'The provider did not return the selected tool schema');
    if (
      mode === true &&
      (!definition.tags.includes('readOnlyHint') || definition.tags.includes('destructiveHint'))
    )
      throw new AppError(
        409,
        'The provider does not classify this exact action as read-only. Prepare it for owner review.',
        'composio_review_required',
      );
    // Preserve the explicitly requested draft/review/send interaction for outgoing messages.
    if (
      mode === 'execute' &&
      /(?:^|_)(?:SEND|REPLY|FORWARD|(?:POST|PUBLISH|CREATE)_(?:MESSAGE|COMMENT))(?:_|$)/u.test(
        input.toolSlug,
      )
    )
      throw new AppError(
        409,
        'Prepare this outgoing message in chat so the owner can edit and approve the exact send. Ordinary connector writes remain available.',
        'composio_message_review_required',
      );
    const record = this.actions.prepare(
      { agentId: run.agentId, threadId: run.threadId, runId: run.id },
      key,
      input,
      schema,
      mode === true ? 'read-only' : mode === 'execute' ? 'granted-access' : 'owner-review',
    );
    return mode
      ? this.actions.executeGranted(record.id, () => {
          actor.check();
          this.actionScope(run.agentId, input.toolkit, input.accountId);
        })
      : record;
  }
  private row(id: string) {
    const row = this.store.db
      .prepare('SELECT * FROM app_integration_operations WHERE id=?')
      .get(id) as Row | undefined;
    if (!row) throw new AppError(404, 'Integration request not found');
    const source = this.store.db
      .prepare(
        'SELECT t.agent_id FROM app_integration_chat_operations c JOIN app_threads t ON t.id=c.thread_id WHERE c.operation_id=?',
      )
      .get(id) as { agent_id: string } | undefined;
    const run = row.actor_key.startsWith('run:')
      ? (this.store.db
          .prepare('SELECT agent_id FROM app_runs WHERE id=?')
          .get(row.actor_key.slice(4)) as { agent_id: string } | undefined)
      : undefined;
    if (
      (source && this.store.minionDeletions.isDeleted(source.agent_id)) ||
      (run && this.store.minionDeletions.isDeleted(run.agent_id))
    )
      throw new AppError(410, 'This Minion setup request was deleted and is no longer available');
    return row;
  }
  private device(deviceId: string): Actor {
    return {
      key: 'device:' + deviceId,
      admin: true,
      owner: true,
      check: () => {
        const d = this.store.device(deviceId);
        if (d.status !== 'active' || d.expiresAt <= Date.now())
          throw new AppError(401, 'This device no longer has access');
      },
    };
  }
  get(id: string, deviceId: string) {
    return this.result(this.row(id), this.device(deviceId));
  }
  private result(row: Row, actor: Actor) {
    actor.check();
    if (row.actor_key !== actor.key)
      throw new AppError(403, 'Continue this request from its original conversation or phone');
    return {
      id: row.id,
      connectionId: row.connection_id,
      action: row.action,
      status: row.status,
      data: this.recent.get(row.id) ?? (row.result_json ? JSON.parse(row.result_json) : null),
    };
  }
  start(deviceId: string, raw: z.input<typeof composioRequestSchema>) {
    return this.begin(this.device(deviceId), raw);
  }
  private context(id: string) {
    const c = this.store.db
      .prepare(
        'SELECT thread_id FROM app_integration_chat_operations WHERE operation_id=? AND context_id=?',
      )
      .get(id, id) as { thread_id: string } | undefined;
    if (!c) throw new AppError(404, 'Chat connection was not found');
    return c;
  }
  actionableContextSql(contextExpr = 'c.context_id'): string {
    return `EXISTS(SELECT 1 FROM app_integration_chat_operations ic JOIN app_integration_operations io ON io.id=ic.operation_id WHERE ic.context_id=${contextExpr} AND ${actionableRowClause})`;
  }
  isContextActionable(contextId: string): boolean {
    return Boolean(
      this.store.db
        .prepare(
          `SELECT 1 FROM app_integration_chat_operations ic JOIN app_integration_operations io ON io.id=ic.operation_id WHERE ic.context_id=? AND ${actionableRowClause} LIMIT 1`,
        )
        .get(contextId),
    );
  }
  private hasActiveSavedAccount(saved: any): boolean {
    if (String(saved?.status ?? '').toUpperCase() !== 'ACTIVE') return false;
    for (const account of saved?.accounts ?? []) {
      const id = account?.id ?? account?.account_id ?? account?.connected_account_id;
      if (
        typeof id === 'string' &&
        id.trim() &&
        String(account?.status ?? '').toUpperCase() === 'ACTIVE'
      )
        return true;
    }
    return false;
  }
  private isPendingAuthConnect(row: Row): boolean {
    if (row.action !== 'connect' || row.status !== 'succeeded') return false;
    if (Boolean(this.recent.get(row.id)?.authUrl)) return true;
    const saved = row.result_json ? JSON.parse(row.result_json) : null;
    return !this.hasActiveSavedAccount(saved);
  }
  forChat(threadId: string, id: string, deviceId?: string) {
    if (deviceId) this.device(deviceId).check();
    const context = this.context(id),
      source = this.store.thread(context.thread_id);
    if (!canPresentChatAction(this.store, threadId, source.id, source.agentId))
      throw new AppError(404, 'Connection is outside this conversation');
    const rows = this.store.db
      .prepare(
        'SELECT o.*,c.operation_json FROM app_integration_operations o JOIN app_integration_chat_operations c ON c.operation_id=o.id WHERE c.context_id=? ORDER BY o.rowid DESC',
      )
      .all(id) as (Row & { operation_json: string })[];
    const runningWrite = rows.find((r) => writeActions.has(r.action) && r.status === 'running'),
      uncertainWrite = rows.find(
        (r) => writeActions.has(r.action) && r.status !== 'succeeded' && r.status !== 'running',
      ),
      pendingAuth = rows.find((r) => this.isPendingAuthConnect(r)),
      latestVisible = rows.find(
        (r) => !readOnlyActions.has(r.action) || r.actor_key.startsWith('device:'),
      );
    const first = this.row(id),
      latest = runningWrite ?? uncertainWrite ?? pendingAuth ?? latestVisible ?? rows[0];
    this.entry(first.connection_id);
    const searches = rows.filter((r) => r.action === 'search' && r.status === 'succeeded');
    const search = searches.find((r) => r.id === id) ?? searches[0];
    const raw = latest.result_json ? JSON.parse(latest.result_json) : null;
    const saved = latest.action === 'search' && raw ? { apps: raw.apps } : raw;
    const transient = deviceId ? this.recent.get(latest.id) : null;
    return {
      id,
      threadId: source.id,
      agentId: source.agentId,
      connectionId: first.connection_id,
      createdAt: first.created_at,
      operation: JSON.parse(latest.operation_json),
      operationId: latest.id,
      status: latest.status,
      data: deviceId ? (transient ?? saved) : saved,
      apps: search?.result_json ? JSON.parse(search.result_json).apps : [],
    };
  }
  private chatChanged(id: string, forceNotify = false) {
    const row = this.store.db
      .prepare(
        'SELECT context_id,thread_id FROM app_integration_chat_operations WHERE operation_id=?',
      )
      .get(id) as { context_id: string; thread_id: string } | undefined;
    if (!row) return;
    if (!forceNotify && !this.isContextActionable(row.context_id)) return;
    this.store.event(
      'integration.updated',
      { contextId: row.context_id },
      this.store.thread(row.thread_id).agentId,
      row.thread_id,
    );
  }
  private entry(id: string) {
    if (id === this.sdk.id) return { row: this.sdk.row(), manifest: { tools: [] } };
    const row = this.connections.row(id);
    if (
      ['disabled', 'removed'].includes(row.status) ||
      JSON.parse(row.config_json).url !== 'https://connect.composio.dev/mcp'
    )
      throw new AppError(409, 'Choose the saved Composio Connect connection');
    const found = this.store.db
      .prepare(
        "SELECT manifest_json FROM app_connection_operations WHERE connection_id=? AND config_hash=? AND kind='discover' AND status='connected' ORDER BY rowid DESC LIMIT 1",
      )
      .get(id, row.config_hash) as { manifest_json: string } | undefined;
    if (!found) throw new AppError(409, 'Sign in and discover Composio tools in Connections first');
    return { row, manifest: JSON.parse(found.manifest_json) };
  }
  private source(actor: Actor, id: string, connectionId: string, toolkit: string) {
    const row = this.row(id);
    if (
      !this.sameActor(row.actor_key, actor.key) ||
      row.connection_id !== connectionId ||
      row.action !== 'search' ||
      row.status !== 'succeeded'
    )
      throw new AppError(409, 'Search for this app again');
    const data = JSON.parse(row.result_json!);
    if (!data.apps.some((a: any) => a.slug === toolkit))
      throw new AppError(400, 'Choose an app returned by this search');
    return data;
  }
  private begin(actor: Actor, raw: z.input<typeof composioRequestSchema>) {
    actor.check();
    if (this.closed) throw new AppError(503, 'Integration setup is shutting down');
    const input = composioRequestSchema.parse(raw),
      hash = connectionHash(input),
      old = this.store.db
        .prepare('SELECT * FROM app_integration_operations WHERE request_key=?')
        .get(input.requestKey) as Row | undefined;
    this.authority(actor, input.connectionId, input.operation);
    if (old) {
      if (old.actor_key !== actor.key || old.payload_hash !== hash)
        throw new AppError(409, 'This request key already has different content');
      return this.result(old, actor);
    }
    if (this.live.size)
      throw new AppError(409, 'Wait for the current integration request to finish');
    if (
      (
        this.store.db.prepare('SELECT count(*) AS n FROM app_integration_operations').get() as {
          n: number;
        }
      ).n >= 4096
    )
      throw new AppError(429, 'Integration history needs review');
    const { row, manifest } = this.entry(input.connectionId);
    if (input.operation.action !== 'search')
      this.source(actor, input.operation.searchId, row.id, input.operation.toolkit);
    this.authority(actor, row.id, input.operation);
    let contextId = input.chatContextId,
      threadId: string | undefined;
    if (contextId) {
      if (!actor.key.startsWith('device:'))
        throw new AppError(400, 'Only a paired app continues a chat card');
      const c = this.context(contextId);
      this.forChat(c.thread_id, contextId, actor.key.slice(7));
      if (this.row(contextId).connection_id !== row.id)
        throw new AppError(409, 'This card belongs to another connection');
      threadId = c.thread_id;
    } else if (actor.key.startsWith('run:')) {
      const run = this.store.run(actor.key.slice(4));
      threadId = run.threadId;
      if (input.operation.action !== 'search') {
        const c = this.store.db
          .prepare('SELECT context_id FROM app_integration_chat_operations WHERE operation_id=?')
          .get(input.operation.searchId) as { context_id: string } | undefined;
        contextId = c?.context_id;
      }
    }
    const id = uuid(),
      targetContextId = contextId ?? id,
      wasActionable = Boolean(threadId && contextId) && this.isContextActionable(targetContextId);
    this.store.db.transaction(() => {
      this.store.db
        .prepare('INSERT INTO app_integration_operations VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(
          id,
          row.id,
          actor.key,
          input.requestKey,
          hash,
          input.operation.action,
          'running',
          null,
          now(),
          now(),
        );
      if (threadId)
        this.store.db
          .prepare('INSERT INTO app_integration_chat_operations VALUES(?,?,?,?)')
          .run(id, targetContextId, threadId, JSON.stringify(input.operation));
    })();
    const notifyChat =
      wasActionable || (Boolean(threadId) && this.isContextActionable(targetContextId));
    this.chatChanged(id, notifyChat);
    const work = this.execute(id, actor, input.operation, row, manifest, notifyChat);
    this.pending.add(work);
    void work.then(
      () => this.pending.delete(work),
      () => this.pending.delete(work),
    );
    return this.result(this.row(id), actor);
  }
  private async execute(
    id: string,
    actor: Actor,
    op: ComposioAction,
    row: any,
    manifest: any,
    notifyChat = false,
    grantOpts?: { authorizedSearch?: any; taskGrantDecision?: boolean },
  ) {
    const assert = () => {
      actor.check();
      const current = row.id === this.sdk.id ? this.sdk.row() : this.connections.row(row.id);
      if (
        this.closed ||
        current.config_hash !== row.config_hash ||
        ['removed', 'disabled'].includes(current.status)
      )
        throw new AppError(409, 'Connection access changed');
      this.authority(actor, row.id, op);
    };
    const invoke = async (tool: string, args: any) => {
      assert();
      if (row.id === this.sdk.id) {
        const scope = this.scope(actor, row.id);
        if (tool === 'COMPOSIO_MULTI_EXECUTE_TOOL') {
          validateCatalogCall(tool, args);
          const call = args.tools[0];
          const data = await this.sdk.execute(
            scope,
            call.tool_slug,
            call.arguments,
            call.account,
            undefined,
            assert,
          );
          assert();
          return { results: [{ tool_slug: call.tool_slug, response: { successful: true, data } }] };
        }
        const data = await this.sdk.invoke(scope, tool, args);
        assert();
        return data;
      }
      const declaration = manifest.tools.find((t: any) => t.key === tool);
      if (!declaration) throw new AppError(409, 'Composio changed its tools; discover it again');
      validateCatalogCall(tool, args);
      const result = this.testInvoke
        ? await this.testInvoke(tool, args)
        : await this.worker(
            id,
            { ...actor, check: assert },
            {
              type: 'start',
              kind: 'catalog',
              tool,
              arguments: args,
              fingerprint: declaration.fingerprint,
              reviewedDeclaration: declaration.declaration,
              entry: {
                name: row.name,
                config: JSON.parse(row.config_json),
                source: 'furby-app-local:' + row.id,
                scope: 'global',
              },
              root: this.store.root,
              agentDir: config.piAgentDir,
              authPath: config.piAuthPath,
              modelsPath: config.piModelsPath ?? path.join(config.piAgentDir, 'models.json'),
              modelsStorePath: path.join(this.store.root, '.data/connection-models-store.json'),
            },
          );
      assert();
      return composioData(result);
    };
    let grantCommitted = false;
    let preGrantBusinessRejected = false;
    try {
      let data: any;
      if (op.action === 'search') {
        const hintedToolkit = op.toolkit ?? op.query.match(/\(([a-z][a-z0-9_]{0,79})\)/u)?.[1];
        let semantic: ReturnType<typeof projectComposioSearch> | null = null;
        try {
          semantic = projectComposioSearch(
            await invoke('COMPOSIO_SEARCH_TOOLS', {
              queries: [{ use_case: op.query }],
              session: { generate_id: true },
            }),
          );
        } catch (err) {
          if (row.id !== this.sdk.id || !hintedToolkit) throw err;
        }
        data = semantic ?? { sessionId: '', apps: [], tools: [] };
        if (row.id === this.sdk.id && hintedToolkit) {
          const scope = this.scope(actor, row.id);
          const allowed = actor.owner || scope.grants.some((g) => g.toolkit === hintedToolkit);
          if (allowed) {
            const direct = await this.sdk.toolkitLookup(scope, hintedToolkit);
            if (direct) {
              if (!data.sessionId) data.sessionId = direct.sessionId;
              data.apps = [
                direct.app,
                ...data.apps.filter((app: any) => app.slug !== direct.app.slug),
              ];
              const existingSlugs = new Set(data.tools.map((t: any) => t.slug));
              for (const tool of direct.tools) {
                if (!existingSlugs.has(tool.slug)) {
                  data.tools.push(tool);
                  existingSlugs.add(tool.slug);
                }
              }
            }
          }
        }
        if (!actor.owner) {
          const allowed = this.grants(actor, row.id).map((g) => g.toolkit);
          data.apps = data.apps.filter((app: any) => allowed.includes(app.slug));
          data.tools = data.tools.filter((tool: any) =>
            allowed.some(
              (slug) =>
                tool.slug.startsWith(slug.toUpperCase() + '_') ||
                tool.slug.startsWith(slug.replaceAll('_', '').toUpperCase() + '_'),
            ),
          );
        }
      } else {
        const search =
            grantOpts?.authorizedSearch ?? this.source(actor, op.searchId, row.id, op.toolkit),
          session_id = search.sessionId;
        const accounts = async () => {
          const result = await invoke('COMPOSIO_MANAGE_CONNECTIONS', {
            toolkits: [{ name: op.toolkit, action: 'list' }],
            session_id,
          });
          const values = result.results?.[op.toolkit]?.accounts ?? [];
          return actor.owner
            ? values
            : values.filter((a: any) =>
                this.grants(actor, row.id).some(
                  (g) =>
                    g.toolkit === op.toolkit &&
                    g.account_id === (a.id ?? a.account_id ?? a.connected_account_id),
                ),
              );
        };
        if (op.action === 'grant') {
          const target = this.store.agent(op.agentId);
          if (target.role !== 'minion' || target.status === 'archived') {
            preGrantBusinessRejected = true;
            throw new AppError(400, 'Choose a current Minion');
          }
          const activeList = op.enabled ? await accounts() : [];
          if (
            op.enabled &&
            !activeList.some(
              (a: any) =>
                (a.id ?? a.account_id ?? a.connected_account_id) === op.accountId &&
                String(a.status).toUpperCase() === 'ACTIVE',
            )
          ) {
            preGrantBusinessRejected = true;
            throw new AppError(
              409,
              'The Companion must have this active account before sharing it',
            );
          }
          assert();
          this.store.db
            .prepare(
              `INSERT INTO app_integration_grants VALUES(?,?,?,?,?,?,1,?) ON CONFLICT(agent_id,connection_id,toolkit,account_id) DO UPDATE SET config_hash=excluded.config_hash,status=excluded.status,revision=revision+1,updated_at=excluded.updated_at`,
            )
            .run(
              op.agentId,
              row.id,
              op.toolkit,
              op.accountId,
              row.config_hash,
              op.enabled ? 'active' : 'revoked',
              now(),
            );
          grantCommitted = true;
          data = {
            agentId: op.agentId,
            toolkit: op.toolkit,
            accountId: op.accountId,
            status: op.enabled ? 'active' : 'revoked',
            capabilities:
              row.id === this.sdk.id
                ? ['app-read', 'app-write', 'message-review']
                : op.toolkit === 'googlecalendar'
                  ? ['list-calendars', 'upcoming-events']
                  : ['account-metadata'],
            message:
              row.id === this.sdk.id
                ? 'This exact account is shared for its read and write actions. Outgoing messages keep the chat drafting and approval workflow.'
                : op.toolkit === 'googlecalendar'
                  ? 'The Minion can read this Calendar account in its own chat and work threads.'
                  : 'Account shared. This app currently has account metadata support; service actions require an implemented adapter.',
          };
        } else if (op.action === 'grants') {
          if (!actor.admin && op.agentId && op.agentId !== actor.agentId)
            throw new AppError(403, 'Minions can inspect only their own access');
          const agentId = actor.admin ? op.agentId : actor.agentId;
          data = {
            grants: this.store.db
              .prepare(
                'SELECT agent_id AS agentId,toolkit,account_id AS accountId,status,revision FROM app_integration_grants WHERE connection_id=? AND toolkit=?' +
                  (agentId ? ' AND agent_id=?' : ''),
              )
              .all(row.id, op.toolkit, ...(agentId ? [agentId] : [])),
          };
        } else if (op.action === 'schema') {
          if (row.id !== this.sdk.id)
            throw new AppError(
              409,
              'Generic tools require the Composio Platform project connection',
            );
          if (
            !search.tools.some((t: any) => t.slug === op.toolSlug) ||
            composioMetaTool(op.toolSlug)
          )
            throw new AppError(400, 'Choose a discovered app action');
          const definition = await this.sdk.definition(
            this.scope(actor, row.id),
            op.toolkit,
            op.toolSlug,
          );
          data = {
            toolkit: op.toolkit,
            toolSlug: op.toolSlug,
            schema: definition.schema,
            version: definition.version,
          };
        } else if (op.action === 'accounts')
          data = { toolkit: op.toolkit, accounts: projectAccounts(await accounts()) };
        else if (op.action === 'connect' || op.action === 'disconnect') {
          if (
            op.action === 'disconnect' &&
            !(await accounts()).some(
              (a: any) => (a.id ?? a.account_id ?? a.connected_account_id) === op.accountId,
            )
          )
            throw new AppError(409, 'Refresh the connected accounts first');
          const result = await invoke('COMPOSIO_MANAGE_CONNECTIONS', {
            toolkits: [
              {
                name: op.toolkit,
                action: op.action === 'connect' ? 'add' : 'remove',
                ...(op.action === 'connect' ? { alias: op.alias } : { account_id: op.accountId }),
              },
            ],
            session_id,
          });
          const value = result.results?.[op.toolkit] ?? {};
          if (value.redirect_url) {
            const url = new URL(value.redirect_url);
            if (url.protocol !== 'https:' || url.username || url.password)
              throw Error('Unsafe sign-in URL');
          }
          data = {
            toolkit: op.toolkit,
            status: value.status,
            accounts: projectAccounts(value.accounts ?? []),
            ...(value.redirect_url ? { authUrl: value.redirect_url } : {}),
          };
        } else {
          if (op.toolkit !== 'googlecalendar')
            throw new AppError(400, 'The native read test currently supports Google Calendar');
          const active = (await accounts()).find(
            (a: any) =>
              (a.id ?? a.account_id ?? a.connected_account_id) === op.accountId &&
              String(a.status).toUpperCase() === 'ACTIVE',
          );
          if (!active)
            throw new AppError(409, 'This exact account is not active; reconnect it first');
          const slug = calendarTools[op.action];
          if (!search.tools.some((t: any) => t.slug === slug)) {
            if (row.id === this.sdk.id)
              await this.sdk.definition(this.scope(actor, row.id), 'googlecalendar', slug);
            else throw new AppError(409, 'Search for Google Calendar calendars and events again');
          }
          // Refresh the complete schema before the narrowly typed read. Never execute provider plans/code.
          const schemas = await invoke('COMPOSIO_GET_TOOL_SCHEMAS', {
            tool_slugs: [slug],
            session_id,
          });
          const schema = schemas.tool_schemas?.[slug]?.input_schema;
          if (!schema?.properties) throw Error('Calendar schema unavailable');
          const start = Date.parse(this.row(id).created_at);
          const args =
            op.action === 'calendars'
              ? { max_results: 50, ...(op.pageToken ? { page_token: op.pageToken } : {}) }
              : {
                  calendarId: op.calendarId,
                  timeMin: new Date(start).toISOString(),
                  timeMax: new Date(start + 7 * 86400000).toISOString(),
                  maxResults: 50,
                  singleEvents: true,
                  orderBy: 'startTime',
                  timeZone: 'America/Los_Angeles',
                  fields: 'items(id,status,summary,start,end),nextPageToken,timeZone',
                  ...(op.pageToken ? { pageToken: op.pageToken } : {}),
                };
          if (
            Object.keys(args).some((key) => !schema.properties[key]) ||
            (schema.required ?? []).some((key: string) => !(key in args))
          )
            throw Error('Calendar schema changed; update the adapter');
          data = {
            ...projectCalendarRead(
              await invoke('COMPOSIO_MULTI_EXECUTE_TOOL', {
                tools: [{ tool_slug: slug, arguments: args, account: op.accountId }],
                sync_response_to_workbench: false,
                session_id,
              }),
              op.action,
              slug,
            ),
            accountId: op.accountId,
            ...(op.action === 'events'
              ? {
                  calendarId: op.calendarId,
                  windowStart: new Date(start).toISOString(),
                  windowEnd: new Date(start + 7 * 86400000).toISOString(),
                }
              : {}),
          };
        }
      }
      assert();
      data = compactComposioProviderResult(op.action, data);
      if (Buffer.byteLength(JSON.stringify(data)) > 1024 * 1024)
        throw Error('Result exceeds preview limit');
      const saved = { ...data };
      delete saved.authUrl;
      this.store.db
        .prepare(
          "UPDATE app_integration_operations SET status='succeeded',result_json=?,updated_at=? WHERE id=? AND status='running'",
        )
        .run(JSON.stringify(saved), now(), id);
      this.recent.set(id, data);
      const expiry = setTimeout(() => this.recent.delete(id), 300000);
      expiry.unref();
    } catch (error) {
      const settledStatus =
        grantOpts?.taskGrantDecision && preGrantBusinessRejected && !grantCommitted
          ? 'failed'
          : 'uncertain';
      this.store.db
        .prepare(
          "UPDATE app_integration_operations SET status=?,result_json=?,updated_at=? WHERE id=? AND status='running'",
        )
        .run(
          settledStatus,
          JSON.stringify({
            errorCode:
              error instanceof AppError
                ? (error.code ?? 'composio_request_failed')
                : 'composio_transport_failed',
            error:
              error instanceof AppError
                ? error.message
                : 'The provider request did not complete. Refresh account status before retrying any connection change.',
          }),
          now(),
          id,
        );
    } finally {
      this.chatChanged(id, notifyChat);
    }
  }
  private worker(id: string, actor: Actor, input: any): Promise<any> {
    return new Promise((resolve, reject) => {
      const child = fork(workerModule('../scripts/app-mcp-worker.ts', import.meta.url), [], {
        execArgv: workerNodeArgs(workerModule('../scripts/app-mcp-worker.ts', import.meta.url), [
          '--max-old-space-size=256',
        ]),
        cwd: config.codeRootDir,
        env: process.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let value: any,
        ended = false;
      const kill = () => {
        try {
          process.kill(-child.pid!, 'SIGTERM');
        } catch {
          child.kill('SIGTERM');
        }
      };
      const timer = setTimeout(() => {
        kill();
        reject(Error('Integration request timed out'));
      }, 30000);
      const authority = setInterval(() => {
        try {
          actor.check();
          this.entry(input.entry.source.substring('furby-app-local:'.length));
        } catch {
          kill();
        }
      }, 500);
      authority.unref();
      this.live.set(id, { child, actor, cancel: kill });
      child.on('message', (m: any) => {
        if (m?.type === 'catalog-result') value = m.result;
      });
      const finish = () => {
        if (ended) return;
        ended = true;
        clearTimeout(timer);
        clearInterval(authority);
        if (this.live.get(id)?.child === child) this.live.delete(id);
        value ? resolve(value) : reject(Error('Integration worker ended without a result'));
      };
      child.once('exit', finish);
      child.once('error', finish);
      child.send(input);
    });
  }
  private grants(actor: Actor, connectionId: string): { toolkit: string; account_id: string }[] {
    if (!actor.agentId) return [];
    const row = connectionId === this.sdk.id ? this.sdk.row() : this.connections.row(connectionId);
    if (['disabled', 'removed'].includes(row.status)) return [];
    return this.store.db
      .prepare(
        "SELECT toolkit,account_id FROM app_integration_grants WHERE agent_id=? AND connection_id=? AND config_hash=? AND status='active'",
      )
      .all(actor.agentId, connectionId, row.config_hash) as any;
  }
  private authority(actor: Actor, connectionId: string, op: ComposioAction) {
    actor.check();
    if (['connect', 'disconnect', 'grant'].includes(op.action) && !actor.admin)
      throw new AppError(
        403,
        'Account setup and access sharing belong to the live owner Companion chat',
      );
    if (actor.owner) return;
    const grants = this.grants(actor, connectionId);
    if (
      !grants.some(
        (g) =>
          (op.action === 'search' || g.toolkit === op.toolkit) &&
          (!('accountId' in op) || g.account_id === op.accountId),
      )
    )
      throw new AppError(403, 'This identity has no current shared access to that account');
  }
  async fromRun(run: AppRun, operation: ComposioAction, requestKey: string, connectionId?: string) {
    const identity = this.store.agent(run.agentId),
      thread = this.store.thread(run.threadId);
    const actor: Actor = {
      key: 'run:' + run.id,
      agentId: run.agentId,
      owner: identity.role === 'companion',
      admin: identity.role === 'companion' && run.origin === 'owner' && thread.kind === 'main',
      check: () => {
        this.store.claims.assertWorker(run.id);
        const r = this.store.run(run.id);
        if (
          r.status !== 'running' ||
          !['owner', 'task'].includes(r.origin ?? 'owner') ||
          this.store.agent(r.agentId).status !== 'active' ||
          !['main', 'task'].includes(this.store.thread(r.threadId).kind)
        )
          throw new AppError(
            403,
            'Integration execution requires current owner work and identity access',
          );
      },
    };
    actor.check();
    const entry =
      connectionId ??
      (this.sdk.status().configured ? this.sdk.id : undefined) ??
      this.connections
        .catalog()
        .connections.find(
          (c) =>
            c.config.url === 'https://connect.composio.dev/mcp' &&
            !['disabled', 'removed'].includes(c.status),
        )?.id;
    if (!entry)
      throw new AppError(409, 'Ask the Companion to connect Composio from Integrations first');
    let result = this.begin(actor, { connectionId: entry, requestKey, operation });
    while (result.status === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 100));
      actor.check();
      result = this.result(this.row(result.id), actor);
    }
    const data = result.data ? { ...result.data } : null;
    if (data?.authUrl) {
      delete data.authUrl;
      data.signIn = 'Continue sign-in from the protected connection card in Furby chat.';
    }
    return { ...result, data };
  }
  verifyTaskGrantSearchProvenance(
    searchId: string,
    connectionId: string,
    toolkit: string,
    binding: { taskId: string; threadId: string; executorId: string },
  ) {
    const searchRow = this.row(searchId);
    if (
      searchRow.connection_id !== connectionId ||
      searchRow.action !== 'search' ||
      searchRow.status !== 'succeeded'
    )
      throw new AppError(409, 'Search for this Composio app again before granting access');
    let allowedProvenance = false;
    if (searchRow.actor_key.startsWith('device:')) {
      const devId = searchRow.actor_key.slice(7);
      try {
        const dev = this.store.device(devId);
        allowedProvenance = dev.status === 'active';
      } catch {
        allowedProvenance = false;
      }
    } else if (searchRow.actor_key.startsWith('run:')) {
      const sRun = this.store.run(searchRow.actor_key.slice(4));
      allowedProvenance =
        sRun.taskId === binding.taskId &&
        sRun.threadId === binding.threadId &&
        sRun.agentId === binding.executorId;
    }
    if (!allowedProvenance)
      throw new AppError(
        403,
        'Composio search provenance belongs to another Minion or conversation',
      );
    const searchData = JSON.parse(searchRow.result_json!);
    if (!searchData.apps?.some((a: any) => a.slug === toolkit))
      throw new AppError(400, 'Choose an app returned by the referenced Composio search');
    return searchData;
  }

  validateTaskGrantRequest(
    res: {
      connectionId: string;
      searchId: string;
      toolkit: string;
      accountId: string;
      enabled: boolean;
    },
    binding: {
      taskId: string;
      threadId: string;
      executorId: string;
      parentGrantRevisions: { driver: string; id: string; revision: number }[];
    },
  ) {
    if (!res.enabled)
      throw new AppError(422, 'Task integration capability requests must enable access');
    const target = this.store.agent(binding.executorId);
    if (target.role !== 'minion' || target.status !== 'active')
      throw new AppError(403, 'Choose an active Minion');
    const { row } = this.entry(res.connectionId);
    if (row.id === this.sdk.id) {
      const cred = this.store.environment.composioProjectCredentialMetadata();
      if (
        !cred ||
        !binding.parentGrantRevisions.some(
          (p) => p.driver === 'environment-key' && p.id === cred.id && p.revision === cred.revision,
        )
      ) {
        throw new AppError(
          409,
          'Composio Platform credential revision must be bound to the capability request',
          'composio_key_required',
        );
      }
    } else {
      const connRow = this.store.db
        .prepare('SELECT revision FROM app_connections WHERE id=?')
        .get(row.id) as { revision: number } | undefined;
      if (
        !connRow ||
        !binding.parentGrantRevisions.some(
          (p) =>
            p.driver === 'integration-grant' &&
            p.id === row.id &&
            p.revision === connRow.revision,
        )
      ) {
        throw new AppError(
          409,
          'Composio connection revision must be bound to the capability request',
        );
      }
    }
    this.verifyTaskGrantSearchProvenance(res.searchId, row.id, res.toolkit, binding);
  }

  async grantFromOwnerDecision(
    deviceId: string,
    params: {
      requestKey: string;
      connectionId: string;
      searchId: string;
      toolkit: string;
      accountId: string;
      agentId: string;
    },
    binding: { taskId: string; threadId: string; executorId: string },
    assertCurrent: () => void,
  ): Promise<{ status: 'applied' | 'failed' | 'uncertain'; operationId?: string }> {
    const baseActor = this.device(deviceId);
    if (
      !this.store.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_task_capability_requests'")
        .get()
    ) {
      throw new AppError(403, 'Capability approval custody table is unavailable');
    }
    const capCustody = this.store.db
      .prepare(
        "SELECT 1 FROM app_task_capability_requests WHERE grant_key=? AND decision_actor_id=? AND decision_choice='approve' AND integrity_blocked=0",
      )
      .get(params.requestKey, deviceId);
    if (!capCustody)
      throw new AppError(
        403,
        'Durable owner approval custody was not found for this integration grant',
      );
    const actor: Actor = {
      ...baseActor,
      check: () => {
        baseActor.check();
        assertCurrent();
      },
    };
    const input = composioRequestSchema.parse({
      requestKey: params.requestKey,
      connectionId: params.connectionId,
      operation: {
        action: 'grant',
        searchId: params.searchId,
        toolkit: params.toolkit,
        accountId: params.accountId,
        agentId: params.agentId,
        enabled: true,
      },
    });
    const hash = connectionHash(input);
    const old = this.store.db
      .prepare('SELECT * FROM app_integration_operations WHERE request_key=?')
      .get(input.requestKey) as Row | undefined;
    const hasTerminalFailure = (rawJson: string | null | undefined) => {
      if (!rawJson) return false;
      try {
        const parsed = JSON.parse(rawJson);
        return typeof parsed?.error === 'string' && parsed.error.length > 0;
      } catch {
        return false;
      }
    };
    if (old) {
      if (old.actor_key !== actor.key || old.payload_hash !== hash)
        throw new AppError(409, 'This request key already has different content');
      if (old.status === 'succeeded') return { status: 'applied', operationId: old.id };
      if (old.status === 'failed')
        return hasTerminalFailure(old.result_json)
          ? { status: 'failed', operationId: old.id }
          : { status: 'uncertain', operationId: old.id };
      return { status: 'uncertain', operationId: old.id };
    }
    if (this.closed) throw new AppError(503, 'Integration setup is shutting down');
    if (this.live.size) throw new AppError(409, 'Wait for the current integration request to finish');

    let row: any;
    let manifest: any;
    let searchData: any;
    try {
      const loaded = this.entry(input.connectionId);
      row = loaded.row;
      manifest = loaded.manifest;
      searchData = this.verifyTaskGrantSearchProvenance(
        params.searchId,
        row.id,
        params.toolkit,
        binding,
      );
      this.authority(actor, row.id, input.operation);
    } catch (err) {
      if (err instanceof AppError && [400, 403, 404, 409, 410, 422].includes(err.status)) {
        const failedId = uuid();
        const ts = now();
        this.store.db
          .prepare('INSERT INTO app_integration_operations VALUES(?,?,?,?,?,?,?,?,?,?)')
          .run(
            failedId,
            input.connectionId,
            actor.key,
            input.requestKey,
            hash,
            'grant',
            'failed',
            JSON.stringify({
              errorCode: err.code ?? 'composio_grant_rejected',
              error: err.message,
            }),
            ts,
            ts,
          );
        return { status: 'failed', operationId: failedId };
      }
      throw err;
    }

    const id = uuid();
    this.store.db.transaction(() => {
      this.store.db
        .prepare('INSERT INTO app_integration_operations VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(id, row.id, actor.key, input.requestKey, hash, 'grant', 'running', null, now(), now());
    })();
    const work = this.execute(id, actor, input.operation, row, manifest, false, {
      authorizedSearch: searchData,
      taskGrantDecision: true,
    });
    this.pending.add(work);
    try {
      await work;
    } finally {
      this.pending.delete(work);
    }
    const finalRow = this.row(id);
    if (finalRow.status === 'succeeded') return { status: 'applied', operationId: id };
    if (finalRow.status === 'failed')
      return hasTerminalFailure(finalRow.result_json)
        ? { status: 'failed', operationId: id }
        : { status: 'uncertain', operationId: id };
    return { status: 'uncertain', operationId: id };
  }
  async close() {
    this.closed = true;
    this.sdk.close();
    await this.actions.close();
    const children = [...this.live.values()];
    for (const live of children) {
      live.cancel();
      const timer = setTimeout(() => {
        try {
          process.kill(-live.child.pid!, 'SIGKILL');
        } catch {
          live.child.kill('SIGKILL');
        }
      }, 2000);
      timer.unref();
      live.child.once('exit', () => clearTimeout(timer));
    }
    await Promise.all(
      children.map(
        (live) =>
          new Promise<void>((resolve) => {
            if (live.child.exitCode !== null) return resolve();
            live.child.once('exit', () => resolve());
          }),
      ),
    );
    await Promise.allSettled([...this.pending]);
  }
}
