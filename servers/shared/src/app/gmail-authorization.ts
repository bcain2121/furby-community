import { workerModule, workerNodeArgs } from '../runtime/worker-module.js';
import crypto from 'node:crypto';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { fork, type ChildProcess } from 'node:child_process';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { googleCliCatalog } from '../integrations/google-cli.js';
import {
  providerCallbackExpectation,
  validateProviderCallback,
  type CallbackExpectation,
} from './provider-auth-input.js';
import { GMAIL_AUTH_LIMITS, type startGmailAuthSchema } from './gmail-contracts.js';

type Status =
  'running' | 'waiting' | 'succeeded' | 'failed' | 'uncertain' | 'cancelled' | 'expired';
interface Row {
  id: string;
  device_id: string;
  account: string;
  status: Status;
  reason: string | null;
  request_key: string;
  payload_hash: string;
  created_at: string;
  updated_at: string;
  expires_at: number;
}
interface Live {
  child: ChildProcess;
  exited: Promise<void>;
  timer: NodeJS.Timeout;
  deadline: NodeJS.Timeout;
  expected?: CallbackExpectation;
  promptId?: string;
  url?: string;
  submitted: boolean;
}
/** Endpoint overrides are private test infrastructure, never request fields. */
export interface GmailWorkerOptions {
  home?: string;
  timeoutMs?: number;
  tokenUrl?: string;
  profileUrl?: string;
}
export class GmailAuthorizationOperations {
  private readonly live = new Map<string, Live>();
  private readonly children = new Set<Promise<void>>();
  private closed = false;
  busy() {
    return this.children.size > 0 || this.live.size > 0;
  }
  constructor(
    private readonly store: AppStore,
    private readonly options: GmailWorkerOptions = {},
  ) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS app_gmail_authorizations(id TEXT PRIMARY KEY,device_id TEXT NOT NULL REFERENCES app_devices(id),account TEXT NOT NULL,
      status TEXT NOT NULL,reason TEXT,request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,expires_at INTEGER NOT NULL);`);
    store.db
      .prepare(
        "UPDATE app_gmail_authorizations SET status='uncertain',reason='server-restart',updated_at=? WHERE status IN ('running','waiting')",
      )
      .run(new Date().toISOString());
  }
  catalog() {
    const [gmail, drive] = googleCliCatalog(this.options.home ?? os.homedir());
    return {
      ...gmail,
      suggestedAccounts: drive.accounts.map((row) => row.email),
      checkedAt: new Date().toISOString(),
    };
  }
  private row(id: string) {
    const row = this.store.db
      .prepare('SELECT * FROM app_gmail_authorizations WHERE id=?')
      .get(id) as Row | undefined;
    if (!row) throw new AppError(404, 'Google sign-in was not found');
    return row;
  }
  get(id: string, deviceId: string) {
    let row = this.row(id);
    if (row.device_id !== deviceId)
      throw new AppError(403, 'Continue Google sign-in from its initiating phone');
    if (['running', 'waiting'].includes(row.status) && Date.now() >= row.expires_at) {
      this.finish(id, 'expired', 'setup-expired');
      row = this.row(id);
    }
    const live = this.live.get(id);
    return {
      id: row.id,
      account: row.account,
      status: row.status,
      reason: row.reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
      prompt:
        live?.promptId && !live.submitted
          ? {
              id: live.promptId,
              type: 'manual_code' as const,
              message: 'Complete Google callback URL',
            }
          : null,
      link: live?.url && !live.submitted ? { type: 'auth_url' as const, url: live.url } : null,
    };
  }
  start(deviceId: string, input: z.infer<typeof startGmailAuthSchema>) {
    if (this.closed) throw new AppError(503, 'Google sign-in is stopping');
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ deviceId, account: input.account }))
      .digest('hex');
    const prior = this.store.db
      .prepare('SELECT id,payload_hash FROM app_gmail_authorizations WHERE request_key=?')
      .get(input.requestKey) as { id: string; payload_hash: string } | undefined;
    if (prior) {
      if (prior.payload_hash !== hash)
        throw new AppError(409, 'This sign-in key was used for another account or phone');
      return this.get(prior.id, deviceId);
    }
    if (this.children.size || this.live.size)
      throw new AppError(409, 'Finish or cancel the current Google sign-in first');
    const catalog = this.catalog();
    if (!catalog.installed || !catalog.clientConfigured || catalog.problem)
      throw new AppError(
        422,
        'Configure the existing Gmail CLI client on this server before signing in',
      );
    if (
      (
        this.store.db.prepare('SELECT count(*) AS n FROM app_gmail_authorizations').get() as {
          n: number;
        }
      ).n >= GMAIL_AUTH_LIMITS.attempts
    )
      throw new AppError(429, 'Google sign-in receipt limit reached');
    const id = crypto.randomUUID();
    const at = new Date().toISOString();
    const timeout = this.options.timeoutMs ?? GMAIL_AUTH_LIMITS.seconds * 1000;
    const expires = Date.now() + timeout;
    this.store.db
      .prepare(
        'INSERT INTO app_gmail_authorizations(id,device_id,account,status,reason,request_key,payload_hash,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      .run(id, deviceId, input.account, 'running', null, input.requestKey, hash, at, at, expires);
    try {
      const child = fork(workerModule('../scripts/gmail-auth-worker.ts', import.meta.url), [], {
        cwd: path.resolve(fileURLToPath(new URL('../..', import.meta.url))),
        execArgv: workerNodeArgs(workerModule('../scripts/gmail-auth-worker.ts', import.meta.url), [
          '--max-old-space-size=128',
        ]),
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      const exited = new Promise<void>((resolve) => {
        child.once('exit', () => resolve());
        child.once('error', () => resolve());
      });
      this.children.add(exited);
      void exited.then(() => this.children.delete(exited));
      const live: Live = {
        child,
        exited,
        submitted: false,
        timer: setInterval(() => {
          if (this.store.device(deviceId).status !== 'active')
            this.finish(id, 'cancelled', 'device-revoked');
        }, 200),
        deadline: setTimeout(() => this.finish(id, 'expired', 'setup-expired'), timeout),
      };
      live.timer.unref();
      live.deadline.unref();
      this.live.set(id, live);
      child.on('message', (raw: any) => {
        if (this.live.get(id) !== live) return;
        try {
          if (raw?.type === 'authorize') {
            if (live.url || live.submitted) throw Error();
            const url = new URL(raw.url);
            if (url.protocol !== 'https:' || url.hostname !== 'accounts.google.com') throw Error();
            live.expected = providerCallbackExpectation(raw.url);
            if (!live.expected) throw Error();
            live.url = raw.url;
            live.promptId = crypto.randomUUID();
            this.status(id, 'waiting');
          } else if (raw?.type === 'done')
            this.finish(
              id,
              raw.ok === true ? 'succeeded' : 'uncertain',
              raw.ok === true ? null : 'google-operation-incomplete',
            );
          else throw Error();
        } catch {
          this.finish(id, 'uncertain', 'unsupported-control');
        }
      });
      child.once('error', () => this.finish(id, 'uncertain', 'worker-stopped'));
      child.once('exit', () => {
        if (this.live.get(id) === live) this.finish(id, 'uncertain', 'worker-stopped');
      });
      child.send({
        type: 'start',
        account: input.account,
        options: {
          home: this.options.home ?? os.homedir(),
          ...(this.options.tokenUrl ? { tokenUrl: this.options.tokenUrl } : {}),
          ...(this.options.profileUrl ? { profileUrl: this.options.profileUrl } : {}),
        },
      });
    } catch {
      this.finish(id, 'uncertain', 'worker-stopped');
    }
    return this.get(id, deviceId);
  }
  input(id: string, deviceId: string, promptId: string, value: string) {
    this.get(id, deviceId);
    const live = this.live.get(id);
    if (!live || live.submitted || live.promptId !== promptId)
      throw new AppError(409, 'This Google sign-in step changed or was already submitted');
    if (Buffer.byteLength(value) > GMAIL_AUTH_LIMITS.inputBytes)
      throw new AppError(400, 'Use the bounded complete Google callback URL');
    const callback = validateProviderCallback(value, live.expected);
    live.submitted = true;
    live.promptId = undefined;
    live.url = undefined;
    live.expected = undefined;
    this.status(id, 'running');
    live.child.send({ type: 'input', value: callback }, (error) => {
      if (error && this.live.get(id) === live) this.finish(id, 'uncertain', 'worker-stopped');
    });
    return { accepted: true };
  }
  cancel(id: string, deviceId: string) {
    this.get(id, deviceId);
    this.finish(id, 'cancelled', 'owner-cancelled');
    return this.get(id, deviceId);
  }
  private status(id: string, status: Status) {
    this.store.db
      .prepare('UPDATE app_gmail_authorizations SET status=?,updated_at=? WHERE id=?')
      .run(status, new Date().toISOString(), id);
  }
  private finish(id: string, status: Status, reason: string | null) {
    const row = this.row(id);
    if (!['running', 'waiting'].includes(row.status)) return;
    this.store.db
      .prepare('UPDATE app_gmail_authorizations SET status=?,reason=?,updated_at=? WHERE id=?')
      .run(status, reason, new Date().toISOString(), id);
    const live = this.live.get(id);
    if (live) {
      this.live.delete(id);
      clearInterval(live.timer);
      clearTimeout(live.deadline);
      live.promptId = undefined;
      live.url = undefined;
      live.expected = undefined;
      const kill = (signal: NodeJS.Signals) => {
        try {
          if (process.platform !== 'win32' && live.child.pid) process.kill(-live.child.pid, signal);
          else live.child.kill(signal);
        } catch {}
      };
      kill('SIGTERM');
      const force = setTimeout(() => kill('SIGKILL'), 1000);
      force.unref();
      void live.exited.then(() => clearTimeout(force));
    }
    this.store.event('gmail.authorization', { id, status });
  }
  async close() {
    this.closed = true;
    for (const id of [...this.live.keys()]) this.finish(id, 'uncertain', 'server-stopped');
    await Promise.all([...this.children]);
  }
}
