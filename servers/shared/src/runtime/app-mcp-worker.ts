import { validateToolArguments } from '@earendil-works/pi-ai';
import crypto from 'node:crypto';
import { validateCatalogCall } from '../app/composio-contracts.js';
import { devNull } from 'node:os';
import {
  createAgentSession,
  createMcpExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
} from '@earendil-works/pi-coding-agent';
import { mcpSessionStatus } from './mcp-session.js';
import {
  connectionDeclaration,
  connectionExecutableHash,
  stableConnectionJson,
} from '../app/connection-manifest.js';
import { CONNECTION_LIMITS, connectionManifestSchema } from '../app/connection-contracts.js';

export async function runAppMcpWorker() {
  let session: AgentSession | undefined;
  let started = false;
  let closing: Promise<void> | undefined;
  let input: { id: string; resolve: (value: string | undefined) => void } | undefined;
  const abort = new AbortController();
  const send = (message: any) =>
    new Promise<void>((resolve) => {
      if (process.connected) process.send?.(message, () => resolve());
      else resolve();
    });
  const shutdown = () =>
    (closing ??= (async () => {
      abort.abort();
      input?.resolve(undefined);
      input = undefined;
      try {
        await session?.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      } catch {
      } finally {
        session?.dispose();
      }
    })());
  const emergency = () => {
    void shutdown().finally(() => process.exit(1));
    setTimeout(() => process.exit(1), 1000).unref();
  };
  process.once('SIGTERM', emergency);
  process.once('disconnect', emergency);
  const deadline = setTimeout(emergency, 360000);
  deadline.unref();
  process.on('message', async (raw: any) => {
    if (raw?.type === 'owner-op-go' && input && input.id === 'owner-op-go') {
      const step = input;
      input = undefined;
      step.resolve('go');
      return;
    }
    if (raw?.type === 'input' && input && input.id === raw.promptId) {
      const step = input;
      input = undefined;
      step.resolve(raw.value);
      return;
    }
    if (raw?.type !== 'start' || started) return;
    started = true;
    try {
      process.env.PI_CODING_AGENT_DIR = raw.agentDir;
      const injectedEnv =
        raw.childEnv && typeof raw.childEnv === 'object'
          ? { ...(raw.entry.config?.env ?? {}), ...raw.childEnv }
          : raw.entry.config?.env;
      const entry = {
        ...raw.entry,
        config: {
          ...raw.entry.config,
          ...(injectedEnv ? { env: injectedEnv } : {}),
          enabled: true,
          exposure: 'direct',
          toolExposure: undefined,
        },
      };
      const definitions = new Map<string, any>();
      const executors = new Map<string, any>();
      const resourceTools = new Map<string, any>();
      const runtime = await ModelRuntime.create({
        authPath: raw.authPath,
        modelsPath: raw.modelsPath,
        modelsStorePath: raw.modelsStorePath,
        allowModelNetwork: false,
        signal: abort.signal,
      });
      const native = createMcpExtension({
        loadConfig: () => ({ servers: [entry], errors: [], autoEnableCodemode: false }),
        logPath: devNull,
        openUrl: (url) => {
          void send({ type: 'authorize', url });
        },
        updateConfig: () => {
          throw Error('Use reviewed app controls');
        },
      });
      const loader = new DefaultResourceLoader({
        cwd: raw.root,
        agentDir: raw.agentDir,
        noExtensions: true,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        extensionFactories: [
          (pi) =>
            native(
              new Proxy(pi, {
                get(target, key) {
                  if (key === 'registerTool')
                    return (definition: any) => {
                      const item = connectionDeclaration(entry.name, definition);
                      if (item) {
                        definitions.set(item.key, item);
                        executors.set(item.key, definition);
                        if (definitions.size > CONNECTION_LIMITS.tools)
                          throw Error('Catalog limit');
                      } else if (
                        ['list_mcp_resources', 'list_mcp_resource_templates'].includes(
                          definition.name,
                        )
                      )
                        resourceTools.set(definition.name, definition);
                      return target.registerTool(definition);
                    };
                  const value = Reflect.get(target, key);
                  return typeof value === 'function' ? value.bind(target) : value;
                },
              }),
            ),
        ],
      });
      await loader.reload();
      ({ session } = await createAgentSession({
        cwd: raw.root,
        agentDir: raw.agentDir,
        modelRuntime: runtime,
        resourceLoader: loader,
        sessionManager: SessionManager.inMemory(raw.root),
        tools: [],
        settingsManager: SettingsManager.inMemory({
          cacheWarming: 'off',
          compaction: { enabled: false },
          retry: { enabled: false },
        }),
      }));
      await session.bindExtensions({});
      if (raw.kind === 'catalog') {
        // Only the paired-owner integration controller dispatches these bounded calls.
        const allowed = [
          'COMPOSIO_SEARCH_TOOLS',
          'COMPOSIO_GET_TOOL_SCHEMAS',
          'COMPOSIO_MANAGE_CONNECTIONS',
          'COMPOSIO_MULTI_EXECUTE_TOOL',
        ];
        if (
          raw.entry.config.url !== 'https://connect.composio.dev/mcp' ||
          !allowed.includes(raw.tool)
        )
          throw Error('Unsupported catalog operation');
        await mcpSessionStatus(session, [entry.name]);
        const definition = executors.get(raw.tool),
          decl = definitions.get(raw.tool);
        if (
          !definition ||
          (decl.fingerprint !== raw.fingerprint &&
            (!raw.reviewedDeclaration ||
              connectionExecutableHash(decl.declaration) !==
                connectionExecutableHash(raw.reviewedDeclaration)))
        )
          throw Error('Reviewed executable declaration changed');
        const result = await definition.execute(
          crypto.randomUUID(),
          validateCatalogCall(raw.tool, raw.arguments),
          abort.signal,
        );
        if (Buffer.byteLength(JSON.stringify(result)) > 2 * 1024 * 1024)
          throw Error('Integration result exceeds the bounded limit');
        await send({ type: 'catalog-result', result });
      } else if (raw.kind === 'owner-operation') {
        const status = await mcpSessionStatus(session, [entry.name]);
        if (!status.startsWith(entry.name + ': connected')) {
          await send({
            type: 'owner-op-result',
            status: 'failed',
            result: { error: status.includes('needs sign-in') ? 'mcp-needs-auth' : 'mcp-not-connected' },
          });
          return;
        }
        const matchedKey = definitions.has(raw.tool)
          ? raw.tool
          : [...definitions.entries()].find(([, item]) => item.name === raw.tool)?.[0];
        const decl = matchedKey ? definitions.get(matchedKey) : undefined;
        const definition = matchedKey ? executors.get(matchedKey) : undefined;
        if (!decl || !definition || decl.fingerprint !== raw.toolFingerprint) {
          await send({
            type: 'owner-op-result',
            status: 'failed',
            result: { error: 'Reviewed MCP tool declaration or fingerprint changed before execution' },
          });
          return;
        }
        let validatedArgs: any;
        try {
          validatedArgs = validateToolArguments(decl.declaration, {
            type: 'toolCall',
            id: 'owner-mcp-check',
            name: decl.declaration.name,
            arguments: raw.arguments ?? {},
          } as any);
        } catch (err) {
          await send({
            type: 'owner-op-result',
            status: 'failed',
            result: { error: err instanceof Error ? err.message : 'Invalid MCP arguments' },
          });
          return;
        }
        const goPromise = new Promise<string | undefined>((resolve) => {
          input = { id: 'owner-op-go', resolve };
        });
        await send({ type: 'owner-op-ready' });
        const go = await goPromise;
        if (go !== 'go' || abort.signal.aborted) {
          await send({
            type: 'owner-op-result',
            status: 'failed',
            result: { error: 'Approval or connection custody changed before MCP tool execution' },
          });
          return;
        }
        const executed: any = await definition.execute(
          crypto.randomUUID(),
          validatedArgs,
          abort.signal,
        );
        const serialized = JSON.stringify(executed ?? null);
        if (Buffer.byteLength(serialized, 'utf8') > (raw.maxResultBytes ?? 262_144)) {
          await send({
            type: 'owner-op-result',
            status: 'uncertain',
            result: { error: 'MCP tool output exceeded bounded result limit after execution' },
          });
          return;
        }
        await send({
          type: 'owner-op-result',
          status: executed?.isError ? 'failed' : 'applied',
          result: executed ?? null,
        });
      } else if (raw.kind === 'discover') {
        const status = await mcpSessionStatus(session, [entry.name]);
        if (!status.startsWith(entry.name + ': connected')) {
          await send({
            type: 'discovered',
            status: status.includes('needs sign-in') ? 'needs-auth' : 'failed',
            manifest: null,
          });
          return;
        }
        const list = async (name: string) => {
          const tool = resourceTools.get(name);
          if (!tool) return {};
          const result: any = await tool.execute(
            crypto.randomUUID(),
            { server: entry.name },
            abort.signal,
          );
          if (result.isError) throw Error('Discovery failed');
          return result.structuredContent ?? {};
        };
        const resources: any[] = [];
        const templates: any[] = [];
        const resourcesPage: any = await list('list_mcp_resources');
        if (resourcesPage.nextCursor || resourcesPage.errors?.length)
          throw Error('Catalog exceeds the bounded discovery page or is incomplete');
        const templatesPage: any = await list('list_mcp_resource_templates');
        if (templatesPage.nextCursor || templatesPage.errors?.length)
          throw Error('Catalog exceeds the bounded discovery page or is incomplete');
        for (const resource of resourcesPage.resources ?? [])
          resources.push({
            uri: resource.uri,
            name: resource.name,
            ...(resource.description ? { description: resource.description } : {}),
            ...(resource.mimeType ? { mimeType: resource.mimeType } : {}),
          });
        for (const template of templatesPage.resourceTemplates ?? [])
          templates.push({ uriTemplate: template.uriTemplate, name: template.name });
        const manifest = connectionManifestSchema.parse({
          tools: [...definitions.values()],
          resources,
          templates,
        });
        if (Buffer.byteLength(stableConnectionJson(manifest)) > CONNECTION_LIMITS.manifestBytes)
          throw Error('Catalog limit');
        await send({ type: 'discovered', status: 'connected', manifest });
      } else {
        const command = session.extensionRunner.getCommand('mcp');
        if (!command) throw Error('Native MCP command unavailable');
        const ctx = session.extensionRunner.createCommandContext();
        let ok = false;
        await command.handler(`${raw.kind} ${entry.name}`, {
          ...ctx,
          mode: 'rpc',
          hasUI: true,
          ui: {
            ...ctx.ui,
            notify: (text, type) => {
              if (
                type === 'info' &&
                (text.startsWith(`Signed in to MCP server "${entry.name}"`) ||
                  text.startsWith(`Signed out of MCP server "${entry.name}"`) ||
                  text.startsWith(`No stored credentials for MCP server "${entry.name}"`))
              )
                ok = true;
            },
            input: async (_title, _placeholder, options) => {
              if (options?.signal?.aborted) return undefined;
              return new Promise<string | undefined>((resolve) => {
                const id = crypto.randomUUID();
                const finish = (value: string | undefined) => {
                  options?.signal?.removeEventListener('abort', cancel);
                  if (input?.id === id) input = undefined;
                  void send({ type: 'input-ended', id });
                  resolve(value);
                };
                const cancel = () => finish(undefined);
                input = { id, resolve: finish };
                options?.signal?.addEventListener('abort', cancel, { once: true });
                void send({ type: 'input-needed', id });
              });
            },
            confirm: async () => false,
            select: async () => undefined,
          },
        });
        await send({ type: 'done', ok });
      }
    } catch {
      await send({ type: 'done', ok: false });
    } finally {
      clearTimeout(deadline);
      await shutdown();
      if (process.connected) process.disconnect();
      process.exit(0);
    }
  });
}
