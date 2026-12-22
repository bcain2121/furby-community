import { workerModule, workerNodeArgs } from './worker-module.js';
import { signalOwnedChild, supportsProcessGroups } from '../platform/child-process.js';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork, type ChildProcess } from 'node:child_process';
import type { McpServerEntry } from '@earendil-works/pi-coding-agent';

export type McpNotify = (text: string) => Promise<unknown>;
type Attempt = {
  id: string;
  child: ChildProcess;
  timer: NodeJS.Timeout;
  exited: Promise<void>;
  expected?: { redirect: string; state: string };
  submitted: boolean;
  complete: (ok: boolean) => void;
  result: Promise<boolean>;
};

export function isMcpAuthReply(text: string) {
  return (
    /^[!/]mcp(?:@[^\s]+)?\s+auth(?:\s|$)/i.test(text) ||
    /https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\/\S*[?&](?:code|state|error)=/i.test(
      text,
    ) ||
    /https?:\/\/\S*[?#&](?:code|access_token|id_token|refresh_token)=/i.test(text)
  );
}

/** One bounded native-Pi OAuth worker, never a bot/model process. No URLs or tokens are logged. */
export class McpPhoneAuth {
  private active?: Attempt;
  constructor(
    private readonly options: {
      agentDir: string;
      timeoutMs?: number;
      workerPath?: string;
      env?: NodeJS.ProcessEnv;
    },
  ) {}

  async start(
    entry: McpServerEntry,
    action: 'login' | 'logout',
    notify: McpNotify,
  ): Promise<string> {
    await this.cancel();
    if (
      !('url' in entry.config) ||
      !entry.config.enabled ||
      entry.config.auth ||
      Object.keys(entry.config.headers ?? {}).some((key) => key.toLowerCase() === 'authorization')
    )
      throw Error(
        'Choose an enabled HTTP server using OAuth, not a static Authorization header or provider-auth forwarding.',
      );
    const id = crypto.randomBytes(8).toString('hex');
    const worker =
      this.options.workerPath ?? workerModule('../scripts/mcp-auth-worker.ts', import.meta.url);
    const child = fork(worker, [], {
      cwd: path.resolve(fileURLToPath(new URL('../..', import.meta.url))),
      execArgv: workerNodeArgs(worker),
      detached: supportsProcessGroups(),
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      env: { ...(this.options.env ?? process.env), PI_CODING_AGENT_DIR: this.options.agentDir },
    });
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
    let complete!: (ok: boolean) => void;
    const result = new Promise<boolean>((resolve) => {
      complete = resolve;
    });
    const attempt: Attempt = {
      id,
      child,
      exited,
      complete,
      result,
      submitted: false,
      timer: setTimeout(
        () => {
          if (this.active === attempt) {
            void this.cancel()
              .then(() =>
                notify(
                  action === 'login'
                    ? 'MCP sign-in timed out. Use !mcp login NAME to start again.'
                    : 'MCP logout timed out. Check status and try again.',
                ),
              )
              .catch(() => undefined);
          }
        },
        action === 'login' ? (this.options.timeoutMs ?? 300000) : 30000,
      ),
    };
    this.active = attempt;
    const finish = (ok: boolean) => {
      if (this.active !== attempt) return;
      this.active = undefined;
      clearTimeout(attempt.timer);
      complete(ok);
      // Even a successful worker must not keep its callback listener/transports alive.
      void this.terminate(attempt);
    };
    child.on('message', (raw: unknown) => {
      if (this.active !== attempt || !raw || typeof raw !== 'object') return;
      const message = raw as Record<string, unknown>;
      if (message.type === 'authorize') {
        try {
          if (typeof message.url !== 'string' || message.url.length > 3000) throw Error();
          const url = new URL(message.url);
          if ([...url.searchParams].length > 32) throw Error();
          if (
            !['https:', 'http:'].includes(url.protocol) ||
            url.username ||
            url.password ||
            (url.protocol === 'http:' &&
              !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))
          )
            throw Error();
          const state = url.searchParams.get('state');
          const redirect = url.searchParams.get('redirect_uri');
          if (!state || !redirect) throw Error();
          const target = new URL(redirect);
          if (
            target.protocol !== 'http:' ||
            !['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ||
            target.username ||
            target.password ||
            target.search ||
            target.hash
          )
            throw Error();
          attempt.expected = { state, redirect: target.href };
          void notify(
            `Sign in to ${entry.name} on your phone:\n${url.href}\n\nIf the browser ends on an unreachable localhost page, copy its ENTIRE address and send:\n!mcp auth ${id} REDIRECT_URL\nYou may also paste that loopback URL by itself. Do not send a password or access token. This expires in 5 minutes; !mcp cancel stops it. Callback messages are best-effort deleted from Telegram.`,
          ).catch(() => this.cancel());
        } catch {
          finish(false);
          void notify(
            'MCP sign-in returned an unsupported authorization link. No link was forwarded.',
          ).catch(() => undefined);
        }
      } else if (message.type === 'done') {
        const ok = message.ok === true;
        finish(ok);
        if (action === 'login')
          void notify(
            ok
              ? `Signed in to ${entry.name}. Use !mcp reconnect, then !mcp status.`
              : `MCP sign-in for ${entry.name} did not complete. Check the server’s OAuth configuration and try again.`,
          ).catch(() => undefined);
      }
    });
    child.once('error', () => {
      finish(false);
      if (action === 'login')
        void notify('MCP login worker could not start.').catch(() => undefined);
    });
    child.once('exit', () => {
      if (this.active === attempt) {
        finish(false);
        if (action === 'login')
          void notify('MCP login worker stopped before sign-in completed.').catch(() => undefined);
      }
    });
    try {
      child.send({ type: 'start', entry, action }, (error) => {
        if (error) finish(false);
      });
    } catch {
      finish(false);
    }
    if (action === 'logout')
      return (await result)
        ? `Signed out of ${entry.name}. Local credentials removed; revoke the grant at the provider if needed.`
        : 'MCP logout did not complete. Check status and try again.';
    return `Starting phone sign-in for ${entry.name}. A browser link will follow; no model is involved.`;
  }

  accept(text: string) {
    const attempt = this.active;
    if (!attempt?.expected || attempt.submitted)
      throw Error('No sign-in is waiting for a callback. Use !mcp login NAME.');
    let urlText = text.trim();
    const command = /^[!/]mcp(?:@[^\s]+)?\s+auth\s+([a-f0-9]{16})\s+(\S+)$/i.exec(urlText);
    if (command) {
      if (command[1] !== attempt.id) throw Error('That callback is for another sign-in.');
      urlText = command[2];
    }
    if (urlText.length > 8192) throw Error('Callback URL is too long.');
    let url: URL;
    try {
      url = new URL(urlText);
    } catch {
      throw Error(
        'Send the full loopback redirect URL, not a password or authorization code alone.',
      );
    }
    const expected = new URL(attempt.expected.redirect);
    if (
      url.origin !== expected.origin ||
      url.pathname !== expected.pathname ||
      url.username ||
      url.password ||
      url.hash ||
      url.searchParams.getAll('state').length !== 1 ||
      url.searchParams.get('state') !== attempt.expected.state ||
      (!url.searchParams.get('code') && !url.searchParams.get('error')) ||
      url.searchParams.getAll('code').length > 1 ||
      url.searchParams.getAll('error').length > 1
    )
      throw Error(
        'Callback address/state does not match this sign-in. Copy the full address from the browser.',
      );
    attempt.submitted = true;
    try {
      attempt.child.send({ type: 'redirect', url: url.href }, (error) => {
        if (error) void this.cancel();
      });
    } catch {
      void this.cancel();
      throw Error('Login worker stopped. Start a new sign-in.');
    }
    return 'Callback received by the login worker—not sent to the model. Waiting for the provider.';
  }

  async cancel() {
    const attempt = this.active;
    if (!attempt) return;
    this.active = undefined;
    clearTimeout(attempt.timer);
    attempt.complete(false);
    await this.terminate(attempt);
  }

  private async terminate(attempt: Attempt) {
    const kill = (signal: NodeJS.Signals) => {
      signalOwnedChild(attempt.child, signal, true);
    };
    kill('SIGTERM');
    const force = setTimeout(() => kill('SIGKILL'), 1000);
    try {
      await attempt.exited;
    } finally {
      clearTimeout(force);
    }
  }
}
