import fs from 'node:fs';
import path from 'node:path';
import {
  createMcpExtension,
  type AgentSession,
  type McpExtensionOptions,
} from '@earendil-works/pi-coding-agent';
import { McpConfigStore } from './mcp-config.js';
import { runWithDeadline } from './deadline.js';

const bound = new WeakSet<AgentSession>();
const closing = new WeakMap<AgentSession, Promise<void>>();

export function mcpEligible(purpose: string, mode: string, user: number, owner: number) {
  return purpose === 'interactive' && mode === 'coding' && user === owner;
}

export function furbyMcpExtension(
  store: McpConfigStore,
  transport?: McpExtensionOptions['createTransport'],
) {
  const directory = path.dirname(store.file);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(directory).isSymbolicLink()) throw Error('MCP directory must not be a symlink.');
  fs.chmodSync(directory, 0o700);
  return createMcpExtension({
    loadConfig: () => store.load(), // Never inherit global or project servers.
    createTransport: transport,
    logPath: path.join(directory, 'mcp.log'),
    openUrl: () => {}, // No browser/UI side effects in a headless bot.
    updateConfig: () => {
      throw Error('Use Furby Telegram MCP controls.');
    },
    startupWaitMs: 5000,
  });
}

export async function bindFurbyMcp(session: AgentSession) {
  bound.add(session);
  try {
    await session.bindExtensions({});
  } catch (error) {
    await closeFurbySession(session);
    throw error;
  }
}

/** SDK dispose alone does not emit session_shutdown; transports must close first. */
export function closeFurbySession(session: AgentSession): Promise<void> {
  if (!bound.has(session)) {
    session.dispose();
    return Promise.resolve();
  }
  const existing = closing.get(session);
  if (existing) return existing;
  const operation = (async () => {
    try {
      await runWithDeadline(
        session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' }),
        {
          timeoutMs: 5000,
          timeoutMessage: 'MCP shutdown timed out',
          onTimeout: () => undefined,
        },
      );
    } finally {
      bound.delete(session);
      session.dispose();
    }
  })();
  closing.set(session, operation);
  return operation;
}

export async function mcpReconnect(session: AgentSession, name: string) {
  const command = session.extensionRunner.getCommand('mcp');
  if (!command || !/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(name)) throw Error('Invalid MCP server.');
  const ctx = session.extensionRunner.createCommandContext();
  await runWithDeadline(
    command.handler(`reconnect ${name}`, {
      ...ctx,
      mode: 'rpc',
      hasUI: false,
      ui: { ...ctx.ui, notify: () => {} },
    }),
    {
      timeoutMs: 15000,
      timeoutMessage: 'MCP reconnect timed out. Check status or disable the server.',
      onTimeout: () => undefined,
    },
  );
}

export async function mcpSessionStatus(session: AgentSession, names: string[]) {
  const command = session.extensionRunner.getCommand('mcp');
  if (!command) throw Error('MCP is not loaded in this session.');
  const ctx = session.extensionRunner.createCommandContext();
  const notifications: string[] = [];
  // Invoke an extension command directly, never session.prompt(): no model, transcript or token use.
  await runWithDeadline(
    command.handler('', {
      ...ctx,
      mode: 'rpc',
      hasUI: false,
      ui: {
        ...ctx.ui,
        notify: (text) => {
          notifications.push(text);
        },
      },
    }),
    {
      timeoutMs: 15000,
      timeoutMessage: 'MCP servers are still connecting. Try status later or disable the server.',
      onTimeout: () => undefined,
    },
  );
  // Do not forward untrusted errors, stderr, credential-bearing URLs, or server instructions to Telegram.
  return (
    names
      .map((name) => {
        const line = notifications
          .flatMap((text) => text.split('\n'))
          .find((text) => text.startsWith(`${name}: `));
        const state =
          line
            ?.slice(name.length + 2)
            .match(
              /^(disabled|connected|connecting|closed|failed|starting|disconnected|needs sign-in)\b/,
            )?.[1] ?? 'unknown';
        const count = state === 'connected' ? line?.match(/, (\d+) tools/)?.[1] : undefined;
        return `${name}: ${state}${count ? ` (${count} tools)` : ''}${state === 'needs sign-in' ? ` — use !mcp login ${name}` : ''}`;
      })
      .join('\n') || 'No Furby MCP servers configured.'
  );
}
