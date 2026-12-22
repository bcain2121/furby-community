// Isolated, bounded native-Pi OAuth controller. Never starts Telegram or calls a model.
import path from 'node:path';
import { devNull } from 'node:os';
import {
  createAgentSession,
  createMcpExtension,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type McpServerEntry,
} from '@earendil-works/pi-coding-agent';
import { config } from '../config/env.js';

let session: AgentSession | undefined;
let resolveInput: ((text: string | undefined) => void) | undefined;
let queuedRedirect: string | undefined;
let started = false;
const send = (value: unknown) => {
  if (process.connected) process.send?.(value as any);
};
const emergency = setTimeout(() => process.exit(1), 360000);
process.once('disconnect', () => process.exit(1));
process.once('SIGTERM', () => process.exit(1));

process.on('message', async (raw: unknown) => {
  if (!raw || typeof raw !== 'object') return;
  const message = raw as any;
  if (
    message.type === 'redirect' &&
    typeof message.url === 'string' &&
    message.url.length <= 8192
  ) {
    if (resolveInput) resolveInput(message.url);
    else queuedRedirect = message.url;
    return;
  }
  if (message.type !== 'start' || started) return;
  started = true;
  try {
    const entry = message.entry as McpServerEntry;
    const action = message.action;
    if (
      !entry ||
      !/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(entry.name) ||
      !['login', 'logout'].includes(action) ||
      !('url' in entry.config)
    )
      throw Error('Invalid worker request');
    const runtime = await ModelRuntime.create({
      authPath: config.piAuthPath,
      modelsPath: config.piModelsPath ?? path.join(config.piAgentDir, 'models.json'),
      modelsStorePath: path.join(config.piAgentDir, 'models-store.json'),
      allowModelNetwork: false,
    });
    const loader = new DefaultResourceLoader({
      cwd: config.rootDir,
      agentDir: config.piAgentDir,
      noExtensions: true,
      noSkills: true,
      noThemes: true,
      noPromptTemplates: true,
      extensionFactories: [
        createMcpExtension({
          loadConfig: () => ({ servers: [entry], errors: [], autoEnableCodemode: false }),
          openUrl: (url) => send({ type: 'authorize', url }),
          logPath: devNull, // Provider notifications must not turn the OAuth worker into a secret log.
          updateConfig: () => {
            throw Error('Worker cannot alter configuration');
          },
        }),
      ],
    });
    await loader.reload();
    ({ session } = await createAgentSession({
      cwd: config.rootDir,
      agentDir: config.piAgentDir,
      modelRuntime: runtime,
      resourceLoader: loader,
      sessionManager: SessionManager.inMemory(config.rootDir),
      settingsManager: SettingsManager.inMemory({
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
      tools: [],
    }));
    await session.bindExtensions({});
    const command = session.extensionRunner.getCommand('mcp');
    if (!command) throw Error('Native MCP command unavailable');
    const ctx = session.extensionRunner.createCommandContext();
    let success = false;
    await command.handler(`${action} ${entry.name}`, {
      ...ctx,
      mode: 'rpc',
      hasUI: true,
      ui: {
        ...ctx.ui,
        notify: (text, type) => {
          // Raw SDK errors can contain provider responses, URLs or tokens. Never forward them.
          if (
            type === 'info' &&
            (text.startsWith(`Signed in to MCP server "${entry.name}"`) ||
              text.startsWith(`Signed out of MCP server "${entry.name}"`) ||
              text.startsWith(`No stored credentials for MCP server "${entry.name}"`))
          )
            success = true;
        },
        input: async (_title, _placeholder, options) => {
          if (queuedRedirect) {
            const value = queuedRedirect;
            queuedRedirect = undefined;
            return value;
          }
          if (options?.signal?.aborted) return undefined;
          return new Promise<string | undefined>((resolve) => {
            const finish = (value: string | undefined) => {
              options?.signal?.removeEventListener('abort', abort);
              resolveInput = undefined;
              resolve(value);
            };
            const abort = () => finish(undefined);
            resolveInput = finish;
            options?.signal?.addEventListener('abort', abort, { once: true });
          });
        },
        confirm: async () => false,
        select: async () => undefined,
      },
    });
    send({ type: 'done', ok: success });
  } catch {
    send({ type: 'done', ok: false });
  } finally {
    resolveInput?.(undefined);
    try {
      await session?.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
    } catch {
      /* private worker ends */
    }
    session?.dispose();
    clearTimeout(emergency);
    process.exit(0);
  }
});
