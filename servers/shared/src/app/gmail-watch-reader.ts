import { workerModule, workerNodeArgs } from '../runtime/worker-module.js';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork, type ChildProcess } from 'node:child_process';
import { z } from 'zod';
import { googleCliAccountRevision } from '../integrations/google-cli.js';
import {
  GMAIL_WATCH_LIMITS,
  GmailWatchError,
  gmailWatchReadSchema,
  gmailWatchResultSchema,
  gmailWatchFailureSchema,
  type GmailWatchRead,
  type GmailWatchResult,
} from '../integrations/gmail-watch-contracts.js';

/** Operator/offline-test configuration only; never accepted from a model or phone request. */
export interface GmailWatchReaderOptions {
  home?: string;
  tokenUrl?: string;
  messageBase?: string;
  workerPath?: string;
  timeoutMs?: number;
  available?: () => boolean;
}
interface Live {
  child: ChildProcess;
  exited: Promise<void>;
  abort: () => void;
}
const failureSchema = z
  .object({
    type: z.literal('failed'),
    reason: gmailWatchFailureSchema,
    retryAfterSeconds: z.number().int().min(1).max(86400).optional(),
  })
  .strict();

/** Credentials stay in the fixed native reader. Callers must supply current standing-rule authority. */
export class GmailWatchReader {
  private live?: Live;
  private closed = false;
  constructor(private readonly options: GmailWatchReaderOptions = {}) {}
  accountRevision(account: string) {
    try {
      return googleCliAccountRevision(account, this.options.home ?? os.homedir());
    } catch {
      throw new GmailWatchError('account-unavailable');
    }
  }
  busy() {
    return !!this.live;
  }
  async read(
    input: GmailWatchRead,
    accountRevision: string,
    assertAuthority: () => void,
    signal?: AbortSignal,
  ): Promise<GmailWatchResult> {
    const request = gmailWatchReadSchema.parse(input);
    const authorized = () => {
      if (this.closed || this.options.available?.() === false || signal?.aborted)
        throw new GmailWatchError('authority-changed');
      try {
        assertAuthority();
      } catch {
        throw new GmailWatchError('authority-changed');
      }
      if (this.accountRevision(request.source.account) !== accountRevision)
        throw new GmailWatchError('authority-changed');
    };
    authorized();
    if (this.live) throw new GmailWatchError('reader-busy');
    const child = fork(
      this.options.workerPath ?? workerModule('../scripts/gmail-watch-worker.ts', import.meta.url),
      [],
      {
        cwd: path.resolve(fileURLToPath(new URL('../..', import.meta.url))),
        execArgv: workerNodeArgs(
          this.options.workerPath ??
            workerModule('../scripts/gmail-watch-worker.ts', import.meta.url),
          ['--max-old-space-size=128'],
        ),
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    );
    const exited = new Promise<void>((resolve) => child.once('close', () => resolve()));
    let ready = false;
    let settled = false;
    let terminate: NodeJS.Timeout | undefined;
    let resolveResult: (value: GmailWatchResult) => void = () => {};
    let rejectResult: (error: unknown) => void = () => {};
    const result = new Promise<GmailWatchResult>((resolve, reject) => {
      resolveResult = resolve;
      rejectResult = reject;
    });
    const kill = (signal: NodeJS.Signals) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {}
    };
    const finish = (value?: GmailWatchResult, error?: unknown) => {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
      if (value) resolveResult(value);
      else rejectResult(error ?? new GmailWatchError('worker-stopped'));
      kill('SIGTERM');
      terminate = setTimeout(() => kill('SIGKILL'), 1000);
      terminate.unref();
    };
    const onAbort = () => finish(undefined, new GmailWatchError('authority-changed'));
    const timer = setInterval(() => {
      try {
        authorized();
      } catch (error) {
        finish(undefined, error);
      }
    }, 100);
    timer.unref();
    const deadline = setTimeout(
      () => finish(undefined, new GmailWatchError('worker-deadline')),
      this.options.timeoutMs ?? GMAIL_WATCH_LIMITS.workerSeconds * 1000,
    );
    deadline.unref();
    const live: Live = { child, exited, abort: onAbort };
    this.live = live;
    signal?.addEventListener('abort', onAbort, { once: true });
    child.on('message', (raw: any) => {
      if (settled) return;
      try {
        authorized();
        if (raw?.type === 'ready') {
          if (ready || Object.keys(raw).length !== 1) throw new GmailWatchError('invalid-source');
          ready = true;
          child.send({ type: 'execute' }, (error) => {
            if (error) finish(undefined, new GmailWatchError('worker-stopped'));
          });
        } else if (raw?.type === 'result') {
          if (!ready || Object.keys(raw).length !== 2) throw new GmailWatchError('invalid-source');
          const parsed = gmailWatchResultSchema.parse(raw.result);
          if (parsed.operation !== request.operation || parsed.account !== request.source.account)
            throw new GmailWatchError('invalid-source');
          if (
            parsed.operation === 'message' &&
            (request.operation !== 'message' || parsed.observation.id !== request.messageId)
          )
            throw new GmailWatchError('invalid-source');
          if (parsed.operation === 'history') {
            if (
              request.operation !== 'history' ||
              JSON.stringify(parsed.from) !== JSON.stringify(request.cursor) ||
              parsed.complete === !!parsed.next.pageToken ||
              (!parsed.complete && parsed.next.historyId !== request.cursor.historyId) ||
              BigInt(parsed.next.historyId) < BigInt(request.cursor.historyId) ||
              new Set(parsed.candidates.map((candidate) => candidate.id)).size !==
                parsed.candidates.length
            )
              throw new GmailWatchError('invalid-source');
          }
          finish(parsed);
        } else {
          const failure = failureSchema.parse(raw);
          finish(undefined, new GmailWatchError(failure.reason, failure.retryAfterSeconds));
        }
      } catch (error) {
        finish(
          undefined,
          error instanceof GmailWatchError ? error : new GmailWatchError('invalid-source'),
        );
      }
    });
    child.once('error', () => finish(undefined, new GmailWatchError('worker-stopped')));
    child.once('close', () => {
      if (this.live === live) this.live = undefined;
      if (terminate) clearTimeout(terminate);
      finish(undefined, new GmailWatchError('worker-stopped'));
    });
    child.send(
      {
        type: 'prepare',
        input: request,
        accountRevision,
        options: {
          home: this.options.home ?? os.homedir(),
          ...(this.options.tokenUrl ? { tokenUrl: this.options.tokenUrl } : {}),
          ...(this.options.messageBase ? { messageBase: this.options.messageBase } : {}),
        },
      },
      (error) => {
        if (error) finish(undefined, new GmailWatchError('worker-stopped'));
      },
    );
    let value: GmailWatchResult;
    try {
      value = await result;
    } finally {
      await exited;
    }
    authorized();
    return value;
  }
  async close() {
    this.closed = true;
    const live = this.live;
    if (live) {
      live.abort();
      await live.exited;
    }
  }
}
