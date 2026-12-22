import { composioMetaTool } from './composio-contracts.js';
import { Composio, ToolRouterSession } from '@composio/core';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { connectionHash } from './connection-manifest.js';
import { redactText } from '../observability/logger.js';

export type ComposioScope = {
  owner: boolean;
  agentId?: string;
  grants: { toolkit: string; accountId: string }[];
};
const meta = new Set([
  'COMPOSIO_SEARCH_TOOLS',
  'COMPOSIO_GET_TOOL_SCHEMAS',
  'COMPOSIO_MANAGE_CONNECTIONS',
  'COMPOSIO_WAIT_FOR_CONNECTIONS',
]);
const providerStatus = (error: unknown) => {
  let e = error as any;
  for (let depth = 0; depth < 6 && e; depth++, e = e.cause) {
    const status = e.status ?? e.statusCode;
    if (typeof status === 'number') return status;
  }
  return undefined;
};
const uuidFrom = (input: string) => {
  const h = connectionHash(input);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
export const composioPlatformId = (installationId: string) =>
  uuidFrom(installationId + ':composio-platform');

/** Dedicated Platform adapter. No Pi MCP configuration, credential copying, model session or implicit provider fallback. */
export class ComposioSdk {
  readonly id: string;
  readonly userId: string;
  private active = new Set<AbortController>();
  private closed = false;
  private categoryCache: { revision: number; values: string[] } | undefined;
  constructor(readonly store: AppStore) {
    const owner = store.agents().find((a) => a.role === 'companion')!;
    this.id = composioPlatformId(store.installationId);
    this.userId = 'furby:' + store.installationId + ':' + owner.id;
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS app_composio_sdk_sessions(scope_key TEXT PRIMARY KEY,session_id TEXT NOT NULL,created_at TEXT NOT NULL)',
    );
  }
  status() {
    const entries = this.store.environment.catalog(
      this.store.agents().find((a) => a.role === 'companion')!.id,
    ).entries;
    const key = entries.find((e) => e.name === 'COMPOSIO_API_KEY');
    return {
      id: this.id,
      source: 'composio' as const,
      provider: 'platform' as const,
      name: 'Composio',
      configured: !!key,
      keyRevision: key?.revision ?? null,
      userId: this.userId,
    };
  }
  row() {
    const state = this.status();
    if (!state.configured)
      throw new AppError(
        409,
        'Add the Composio Platform project key through protected key entry first. A Connect consumer key is a different credential.',
        'composio_key_required',
      );
    return {
      id: this.id,
      name: 'Composio Platform',
      status: 'saved',
      config_hash: connectionHash({
        id: this.id,
        keyRevision: state.keyRevision,
        userId: this.userId,
      }),
      config_json: JSON.stringify({ provider: 'composio-platform' }),
    };
  }
  private client() {
    const credential = this.store.environment.composioProjectCredential();
    if (!credential)
      throw new AppError(
        409,
        'Set up the Composio Platform project key first.',
        'composio_key_required',
      );
    return {
      client: new Composio({ apiKey: credential.value, allowTracking: false }),
      revision: credential.revision,
    };
  }
  private async session(
    scope: ComposioScope,
    signal?: AbortSignal,
  ): Promise<ToolRouterSession<any, any, any>> {
    const { client, revision } = this.client();
    const grants = [...scope.grants].sort((a, b) =>
      (a.toolkit + ':' + a.accountId).localeCompare(b.toolkit + ':' + b.accountId),
    );
    if (!scope.owner && !grants.length)
      throw new AppError(
        403,
        'The Companion has not shared an account with this Minion.',
        'composio_account_not_shared',
      );
    const signature = connectionHash({
      userId: this.userId,
      agentId: scope.agentId ?? 'paired-owner',
      owner: scope.owner,
      grants: scope.owner ? [] : grants,
      keyRevision: revision,
      policy: 2,
    });
    const saved = this.store.db
      .prepare('SELECT session_id FROM app_composio_sdk_sessions WHERE scope_key=?')
      .get(signature) as { session_id: string } | undefined;
    if (saved)
      try {
        const session = await client.use(saved.session_id, undefined, { signal });
        if (!(session instanceof ToolRouterSession))
          throw Error('The pinned Composio SDK session implementation changed');
        return session;
      } catch (error) {
        if (![404, 410].includes(providerStatus(error) ?? 0)) throw error;
        this.store.db
          .prepare('DELETE FROM app_composio_sdk_sessions WHERE scope_key=? AND session_id=?')
          .run(signature, saved.session_id);
      }
    const connectedAccounts: Record<string, string[]> = {};
    for (const grant of grants)
      if (grant.accountId !== 'no-auth')
        (connectedAccounts[grant.toolkit] ??= []).push(grant.accountId);
    const session = await client.create(
      this.userId,
      {
        instant: false,
        multiAccount: { enable: true, requireExplicitSelection: true },
        ...(!scope.owner
          ? {
              toolkits: [...new Set(grants.map((g) => g.toolkit))],
              connectedAccounts,
              manageConnections: false,
            }
          : {}),
      },
      { signal },
    );
    if (!(session instanceof ToolRouterSession))
      throw Error('The pinned Composio SDK session implementation changed');
    this.store.db
      .prepare('INSERT OR IGNORE INTO app_composio_sdk_sessions VALUES(?,?,?)')
      .run(signature, session.sessionId, new Date().toISOString());
    return session;
  }
  private result(result: any) {
    if (
      result.resultType !== 'completed' ||
      result.data?.success === false ||
      result.data?.successful === false
    ) {
      const detail = redactText(
        String(result.error ?? result.data?.error ?? 'The provider rejected the operation'),
      ).slice(0, 800);
      throw new AppError(
        422,
        detail + (result.logId ? ` (Composio log ${String(result.logId).slice(0, 150)})` : ''),
        'composio_provider_failed',
      );
    }
    return {
      ...(result.data && typeof result.data === 'object' && !Array.isArray(result.data)
        ? result.data
        : { value: result.data }),
      composioLogId: result.logId ?? null,
    };
  }
  private async bounded<T>(
    signal: AbortSignal | undefined,
    operation: (signal: AbortSignal) => Promise<T>,
  ) {
    if (this.closed) throw new AppError(503, 'Composio is shutting down');
    const control = new AbortController();
    this.active.add(control);
    const timer = setTimeout(() => control.abort(Error('Composio request timed out')), 30000);
    try {
      return await operation(signal ? AbortSignal.any([control.signal, signal]) : control.signal);
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw this.failure(error);
    } finally {
      clearTimeout(timer);
      this.active.delete(control);
    }
  }
  async accounts(scope: ComposioScope, toolkit: string, signal?: AbortSignal) {
    return this.bounded(signal, async (signal) => {
      if (!scope.owner && !scope.grants.some((g) => g.toolkit === toolkit))
        throw new AppError(403, 'This Minion has no shared account for that app.');
      const { client } = this.client();
      const [definition] = await client.toolkits.getMany([toolkit], undefined, { signal });
      if (definition?.noAuth)
        return [{ id: 'no-auth', alias: 'No sign-in required', status: 'ACTIVE' }];
      const result = await client.connectedAccounts.list(
        { userIds: [this.userId], toolkitSlugs: [toolkit], limit: 100 },
        { signal },
      );
      return result.items
        .filter(
          (a) =>
            scope.owner || scope.grants.some((g) => g.toolkit === toolkit && g.accountId === a.id),
        )
        .map((a) => ({ id: a.id, alias: a.alias ?? '', status: a.status }));
    });
  }
  async invoke(
    scope: ComposioScope,
    tool: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    if (!meta.has(tool))
      throw new AppError(
        400,
        'Use the exact reviewed action path for service execution.',
        'composio_unreviewed_action',
      );
    if (tool === 'COMPOSIO_MANAGE_CONNECTIONS' && Array.isArray(args.toolkits)) {
      const entry = args.toolkits[0] as any,
        toolkit = entry.name;
      if (entry.action === 'list')
        return {
          results: { [toolkit]: { accounts: await this.accounts(scope, toolkit, signal) } },
        };
      if (!scope.owner) throw new AppError(403, 'Account setup belongs to the Companion');
      return this.bounded(signal, async (signal) => {
        if (entry.action === 'add') {
          const available = await this.accounts(scope, toolkit, signal);
          if (available.some((a) => a.id === 'no-auth'))
            return { results: { [toolkit]: { status: 'active', accounts: available } } };
          const session = await this.session(scope, signal),
            request = await session.authorize(
              toolkit,
              { ...(entry.alias ? { alias: entry.alias } : {}) },
              { signal },
            );
          return {
            results: {
              [toolkit]: { status: 'initiated', redirect_url: request.redirectUrl, accounts: [] },
            },
          };
        }
        if (entry.action === 'remove') {
          const current = await this.accounts(scope, toolkit, signal);
          if (!current.some((a) => a.id === entry.account_id))
            throw new AppError(409, 'This exact account is unavailable');
          const { client } = this.client();
          await client.connectedAccounts.delete(entry.account_id, { signal });
          return {
            results: {
              [toolkit]: {
                status: 'removed',
                accounts: await this.accounts(scope, toolkit, signal),
              },
            },
          };
        }
        throw new AppError(400, 'Choose a supported connection operation');
      });
    }
    return this.bounded(signal, async (signal) => {
      const session = await this.session(scope, signal),
        { session_id: _, session: __, ...parameters } = args;
      return this.result(await session.execute(tool as any, parameters, undefined, { signal }));
    });
  }
  async execute(
    scope: ComposioScope,
    tool: string,
    args: Record<string, unknown>,
    accountId: string,
    signal?: AbortSignal,
    beforeExecute: () => void = () => {},
  ) {
    if (composioMetaTool(tool))
      throw new AppError(400, 'Only discovered app-toolkit actions can use this execution path.');
    return this.bounded(signal, async (signal) => {
      const session = await this.session(scope, signal);
      beforeExecute();
      return this.result(
        await session.execute(
          tool,
          args,
          accountId === 'no-auth' ? undefined : { account: accountId },
          { signal },
        ),
      );
    });
  }
  async toolkitLookup(scope: ComposioScope, toolkit: string, signal?: AbortSignal) {
    return this.bounded(signal, async (signal) => {
      if (!scope.owner && !scope.grants.some((g) => g.toolkit === toolkit))
        throw new AppError(403, 'This Minion has no shared account for that app.');
      const { client } = this.client();
      const [definition] = await client.toolkits.getMany([toolkit], undefined, { signal });
      if (!definition) return null;
      const accounts = await this.accounts(scope, toolkit, signal);
      const connected = accounts.some((a) => String(a.status).toUpperCase() === 'ACTIVE');
      const session = await this.session(scope, signal);
      let tools: { slug: string; description: string; inputSchema: unknown }[] = [];
      try {
        const rawTools = await client.tools.getRawComposioTools(
          { toolkits: [toolkit], limit: 40 },
          undefined,
          { signal },
        );
        tools = rawTools
          .filter((t) => !composioMetaTool(t.slug))
          .map((t) => ({
            slug: t.slug,
            description: String(t.description ?? '').slice(0, 2000),
            inputSchema: t.inputParameters ?? null,
          }));
      } catch {}
      return {
        sessionId: session.sessionId,
        app: {
          slug: definition.slug,
          name:
            definition.name ||
            toolkit.replace(/googlecalendar/gu, 'Google Calendar').replaceAll('_', ' '),
          description: String(definition.meta?.description ?? '').slice(0, 1000),
          connected,
        },
        tools,
      };
    });
  }
  async definition(scope: ComposioScope, toolkit: string, slug: string, signal?: AbortSignal) {
    return this.bounded(signal, async (signal) => {
      if (!scope.owner && !scope.grants.some((g) => g.toolkit === toolkit))
        throw new AppError(403, 'This app has not been shared');
      const { client } = this.client(),
        tool = await client.tools.getRawComposioToolBySlug(slug, undefined, { signal });
      if (tool.toolkit?.slug !== toolkit || tool.slug !== slug || composioMetaTool(slug))
        throw new AppError(400, 'This action does not belong to the selected app');
      if (!tool.inputParameters)
        throw new AppError(409, 'The current action schema is unavailable');
      return {
        slug: tool.slug,
        schema: tool.inputParameters,
        version: tool.version ?? null,
        tags: tool.tags ?? [],
      };
    });
  }
  async catalog(
    query = '',
    cursor?: string,
    signal?: AbortSignal,
    category?: string,
    connected = false,
  ) {
    return this.bounded(signal, async (signal) => {
      const { client, revision } = this.client();
      if (this.categoryCache?.revision !== revision)
        try {
          const categories = await client.toolkits.listCategories({ signal });
          this.categoryCache = {
            revision,
            values: [...new Set(categories.items.map((i) => i.name))],
          };
        } catch {}
      const categories = this.categoryCache?.revision === revision ? this.categoryCache.values : [];
      let connectedSlugs: string[] | undefined;
      if (connected) {
        const accounts = await client.connectedAccounts.list(
          { userIds: [this.userId], statuses: ['ACTIVE'], limit: 100 },
          { signal },
        );
        connectedSlugs = [...new Set(accounts.items.map((a) => a.toolkit.slug))];
        if (!connectedSlugs.length)
          return {
            items: [],
            categories,
            nextCursor: null,
            checkedAt: new Date().toISOString(),
            source: 'composio-platform',
          };
      }
      const result = connectedSlugs
        ? await client.getClient().toolkits.retrieveMulti(
            {
              toolkits: connectedSlugs,
              limit: 100,
              ...(cursor ? { cursor } : {}),
              ...(category ? { category } : {}),
            },
            { signal },
          )
        : await client.getClient().toolkits.list(
            {
              limit: 100,
              sort_by: 'usage',
              user_id: this.userId,
              ...(query ? { search: query } : {}),
              ...(cursor ? { cursor } : {}),
              ...(category ? { category } : {}),
            },
            { signal },
          );
      if (connectedSlugs && query)
        result.items = result.items.filter((i) =>
          (i.name + ' ' + i.slug + ' ' + i.meta.description)
            .toLowerCase()
            .includes(query.toLowerCase()),
        );
      return {
        categories,
        items: result.items.map((item) => ({
          slug: item.slug,
          name: item.name,
          category: item.meta.categories?.[0]?.name ?? 'Other',
          description: item.meta.description,
          logo: item.meta.logo,
        })),
        nextCursor: result.next_cursor ?? null,
        checkedAt: new Date().toISOString(),
        source: 'composio-platform',
      };
    });
  }

  close() {
    this.closed = true;
    for (const controller of this.active) controller.abort(Error('Composio is shutting down'));
  }
  private failure(error: unknown) {
    const status = providerStatus(error);
    if (status === 401 || status === 403)
      return new AppError(
        409,
        'Composio rejected this project key or its permissions. Check the protected project key and its session/tool permissions.',
        'composio_auth_required',
      );
    if (status === 429)
      return new AppError(
        429,
        'Composio is rate limiting this request. Wait and retry the read; do not repeat an uncertain write.',
        'composio_rate_limited',
      );
    return new AppError(
      502,
      'Composio did not return a confirmed result. Account status may still be available; an uncertain action must not be repeated automatically.',
      'composio_transport_failed',
    );
  }
}
