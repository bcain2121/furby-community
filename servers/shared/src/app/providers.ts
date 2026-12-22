import type { ProviderAuthOperation } from './provider-auth-operation.js';
import { workerModule, workerNodeArgs } from '../runtime/worker-module.js';
import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork, type ChildProcess } from 'node:child_process';
import { providerModelAccess, type ProviderModelAccess } from './provider-model-access.js';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { config } from '../config/env.js';
import {
  PROVIDER_LIMITS,
  providerPromptSchema,
  providerLinkSchema,
  type startProviderAuthSchema,
  type providerTestRequestSchema,
} from './provider-contracts.js';
import {
  providerAuthUrl,
  providerCallbackExpectation,
  validateProviderCallback,
  type CallbackExpectation,
} from './provider-auth-input.js';

type Prompt = z.infer<typeof providerPromptSchema>;
type Link = z.infer<typeof providerLinkSchema>;
type Start = z.infer<typeof startProviderAuthSchema>;
interface Row {
  id: string;
  device_id: string;
  provider_id: string;
  operation: 'login' | 'logout';
  method: 'api_key' | 'oauth' | null;
  status: string;
  request_key: string;
  payload_hash: string;
  created_at: string;
  updated_at: string;
  expires_at: number;
  refresh_needed: number;
  reason: string | null;
}
interface Live {
  operation?: ProviderAuthOperation;
  prompt: Prompt | null;
  link: Link | null;
  expected?: CallbackExpectation;
  steps: number;
  prompts: number;
  timer: NodeJS.Timeout;
  deadline: NodeJS.Timeout;
}
export interface ProviderWorkerOptions {
  workerPath?: string;
  env?: NodeJS.ProcessEnv;
  authPath?: string;
  modelsPath?: string;
  allowLoopbackAuth?: boolean;
  timeoutMs?: number;
}
const terminal = (status: string) => !['starting', 'running', 'waiting'].includes(status);
const stopChild = (child: ChildProcess, exited: Promise<void>) => {
  const kill = (signal: NodeJS.Signals) => {
    try {
      if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch {}
  };
  kill('SIGTERM');
  const forced = setTimeout(() => kill('SIGKILL'), 1000);
  forced.unref();
  void exited.then(() => clearTimeout(forced));
};
export class AppProviders {
  private live = new Map<string, Live>();
  private closed = false;
  private cleanupFailed = false;
  private children = new Set<Promise<void>>();
  private tests = new Map<string, { stop: () => void }>();
  private fork() {
    const child = fork(
      this.options.workerPath ??
        workerModule('../scripts/provider-auth-worker.ts', import.meta.url),
      [],
      {
        cwd: path.resolve(fileURLToPath(new URL('../..', import.meta.url))),
        execArgv: workerNodeArgs(
          this.options.workerPath ??
            workerModule('../scripts/provider-auth-worker.ts', import.meta.url),
        ),
        env: this.options.env ?? process.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      },
    );
    const exited = new Promise<void>((resolve) => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
    this.children.add(exited);
    void exited.then(() => this.children.delete(exited));
    return { child, exited };
  }
  private workerFields() {
    return {
      installationId: this.store.installationId,
      authPath: this.options.authPath ?? config.piAuthPath,
      modelsPath:
        this.options.modelsPath ??
        config.piModelsPath ??
        path.join(config.piAgentDir, 'models.json'),
      modelsStorePath: path.join(this.store.root, '.data/provider-models-store.json'),
    };
  }
  constructor(
    private store: AppStore,
    private runtime: () => Promise<ModelRuntime | ProviderModelAccess>,
    private options: ProviderWorkerOptions = {},
  ) {
    store.db.exec(`CREATE TABLE IF NOT EXISTS app_provider_attempts(
      id TEXT PRIMARY KEY,device_id TEXT NOT NULL REFERENCES app_devices(id),provider_id TEXT NOT NULL,operation TEXT NOT NULL,method TEXT,
      status TEXT NOT NULL,request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,expires_at INTEGER NOT NULL,refresh_needed INTEGER NOT NULL DEFAULT 0,reason TEXT);`);
    if (
      !(
        store.db.prepare('PRAGMA table_info(app_provider_attempts)').all() as { name: string }[]
      ).some((column) => column.name === 'reason')
    )
      store.db.exec('ALTER TABLE app_provider_attempts ADD COLUMN reason TEXT');
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS app_provider_tests(id TEXT PRIMARY KEY,provider_id TEXT NOT NULL,model TEXT NOT NULL,status TEXT NOT NULL,
      request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,input_tokens INTEGER NOT NULL DEFAULT 0,output_tokens INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);`);
    store.db
      .prepare(
        "UPDATE app_provider_attempts SET status='uncertain',reason='server-restart',updated_at=? WHERE status IN ('starting','running','waiting')",
      )
      .run(new Date().toISOString());
    store.db
      .prepare(
        "UPDATE app_provider_tests SET status='uncertain',updated_at=? WHERE status='running'",
      )
      .run(new Date().toISOString());
  }
  private row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_provider_attempts WHERE id=?').get(id) as
      Row | undefined;
    if (!row) throw new AppError(404, 'Provider setup was not found');
    return row;
  }
  get(id: string, deviceId: string) {
    let row = this.row(id);
    if (row.device_id !== deviceId)
      throw new AppError(403, 'Continue this setup from the phone that started it');
    if (!terminal(row.status) && Date.now() >= row.expires_at) {
      this.finish(id, 'expired', 'setup-expired');
      row = this.row(id);
    }
    const live = this.live.get(id);
    return {
      id: row.id,
      providerId: row.provider_id,
      operation: row.operation,
      method: row.method,
      status: row.status,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at,
      refreshNeeded: !!row.refresh_needed,
      reason: row.reason,
      prompt: terminal(row.status) ? null : (live?.prompt ?? null),
      link: terminal(row.status) ? null : (live?.link ?? null),
    };
  }
  private assertCleanup() {
    if (this.cleanupFailed)
      throw new AppError(
        503,
        'Shutdown of the previous provider operation was not confirmed. No new operation was started.',
      );
  }
  async catalog() {
    const access = providerModelAccess(await this.runtime());
    return access.catalog(AbortSignal.timeout(5000));
  }
  async refresh(providerId: string) {
    this.assertCleanup();
    try {
      const access = providerModelAccess(await this.runtime());
      await access.refresh(providerId, AbortSignal.timeout(5000));
      if (this.closed) throw new AppError(503, 'Provider administration is shutting down');
      this.store.event('provider.updated', { providerId });
      return { refreshed: true };
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError(
        503,
        'Provider configuration could not be refreshed. No model test was sent.',
      );
    }
  }
  async start(deviceId: string, input: Start, authorize: () => void) {
    if (this.closed) throw new AppError(503, 'Provider setup is shutting down');
    const payload = JSON.stringify({
      deviceId,
      providerId: input.providerId,
      operation: input.operation,
      method: input.operation === 'login' ? input.method : null,
    });
    const hash = crypto.createHash('sha256').update(payload).digest('hex');
    const replay = this.store.db
      .prepare('SELECT id,payload_hash FROM app_provider_attempts WHERE request_key=?')
      .get(input.requestKey) as { id: string; payload_hash: string } | undefined;
    if (replay) {
      if (replay.payload_hash !== hash)
        throw new AppError(409, 'This setup request was already used with different settings');
      return this.get(replay.id, deviceId);
    }
    this.assertCleanup();
    const access = providerModelAccess(await this.runtime());
    const catalog = await access.catalog(AbortSignal.timeout(5000));
    authorize();
    const provider = catalog.providers.find((p) => p.id === input.providerId);
    if (!provider) throw new AppError(404, 'Provider was not found');
    if (input.operation === 'login' && !provider.methods.includes(input.method))
      throw new AppError(422, 'This provider does not support that native Pi sign-in method');
    if (input.operation === 'logout' && !provider.storedType)
      throw new AppError(
        409,
        'No stored credential exists for this provider. Environment and runtime configuration have separate authority.',
      );
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const expires = Date.now() + (this.options.timeoutMs ?? PROVIDER_LIMITS.attemptSeconds * 1000);
    this.store.db.transaction(() => {
      this.assertCleanup();
      if (this.closed) throw new AppError(503, 'Provider setup is shutting down');
      if (this.children.size)
        throw new AppError(409, 'Wait for the previous provider worker to finish shutting down');
      const existing = this.store.db
        .prepare('SELECT id,payload_hash FROM app_provider_attempts WHERE request_key=?')
        .get(input.requestKey) as { id: string; payload_hash: string } | undefined;
      if (existing)
        throw new AppError(
          409,
          'This setup was admitted concurrently. Recover the original request.',
        );
      if (
        (
          this.store.db
            .prepare(
              "SELECT count(*) AS n FROM app_provider_attempts WHERE status IN ('starting','running','waiting')",
            )
            .get() as { n: number }
        ).n
      )
        throw new AppError(409, 'Finish or cancel the current provider setup first');
      if (
        (
          this.store.db
            .prepare("SELECT count(*) AS n FROM app_provider_tests WHERE status='running'")
            .get() as { n: number }
        ).n
      )
        throw new AppError(
          409,
          'Wait for the current provider test before changing shared credentials',
        );
      if (
        (
          this.store.db.prepare('SELECT count(*) AS n FROM app_provider_attempts').get() as {
            n: number;
          }
        ).n >= PROVIDER_LIMITS.attempts
      )
        throw new AppError(
          429,
          'Provider setup receipt limit reached; review retained receipts before continuing',
        );
      this.store.db
        .prepare(
          'INSERT INTO app_provider_attempts(id,device_id,provider_id,operation,method,status,request_key,payload_hash,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        )
        .run(
          id,
          deviceId,
          input.providerId,
          input.operation,
          input.operation === 'login' ? input.method : null,
          'starting',
          input.requestKey,
          hash,
          now,
          now,
          expires,
        );
    })();
    try {
      const live: Live = {
        prompt: null,
        link: null,
        steps: 0,
        prompts: 0,
        timer: setInterval(() => {
          const device = this.store.device(deviceId);
          if (device.status !== 'active') this.finish(id, 'cancelled', 'device-revoked');
        }, 250),
        deadline: setTimeout(
          () => this.finish(id, 'expired', 'setup-expired'),
          Math.max(0, expires - Date.now()),
        ),
      };
      live.timer.unref();
      live.deadline.unref();
      this.live.set(id, live);
      const receive = (raw: any) => {
        if (this.live.get(id) !== live) return;
        try {
          if (++live.steps > PROVIDER_LIMITS.promptSteps * 4)
            throw new Error('Too many auth events');
          if (raw?.type === 'prompt') {
            if (++live.prompts > PROVIDER_LIMITS.promptSteps)
              throw new Error('Too many auth prompts');
            const prompt = providerPromptSchema.parse(raw.prompt);
            if (prompt.type === 'select' && !prompt.options?.length)
              throw new Error('Unsupported selection');
            live.prompt = prompt;
            this.status(id, 'waiting');
          } else if (raw?.type === 'prompt-ended') {
            if (live.prompt?.id === raw.id) {
              live.prompt = null;
              this.status(id, 'running');
            }
          } else if (raw?.type === 'link') {
            const link = providerLinkSchema.parse(raw.link);
            providerAuthUrl(link.url, this.options.allowLoopbackAuth);
            if (link.type === 'auth_url')
              live.expected = providerCallbackExpectation(link.url, this.options.allowLoopbackAuth);
            else if (!link.userCode) throw new Error('Missing device code');
            live.link = link;
          } else if (raw?.type === 'done') {
            this.finish(
              id,
              raw.ok === true ? 'succeeded' : 'uncertain',
              raw.ok === true ? undefined : 'native-operation-incomplete',
            );
            if (raw.ok === true)
              void this.refresh(input.providerId).catch(() => {
                if (!this.closed)
                  this.store.db
                    .prepare('UPDATE app_provider_attempts SET refresh_needed=1 WHERE id=?')
                    .run(id);
              });
          }
        } catch (error) {
          this.finish(
            id,
            'uncertain',
            error instanceof AppError && error.status === 422
              ? 'unsupported-method'
              : 'worker-stopped',
          );
        }
      };
      this.status(id, 'running');
      if (access.startAuth) {
        const operation = access.startAuth(
          {
            id,
            installationId: this.store.installationId,
            providerId: input.providerId,
            ...(input.operation === 'login'
              ? { operation: 'login', method: input.method }
              : { operation: 'logout', method: null }),
          },
          receive,
        );
        live.operation = operation;
        this.children.add(operation.settled);
        void operation.settled.then(
          () => {
            this.children.delete(operation.settled);
            if (this.live.get(id) === live) this.finish(id, 'uncertain');
          },
          () => {
            this.cleanupFailed = true;
            this.finish(id, 'uncertain');
          },
        );
      } else {
        const { child, exited } = this.fork();
        live.operation = {
          settled: exited,
          input: (promptId, value) =>
            new Promise((resolve, reject) => {
              child.send({ type: 'input', promptId, value }, (error) =>
                error ? reject(error) : resolve(),
              );
            }),
          cancel: () => stopChild(child, exited),
        };
        child.on('message', receive);
        child.once('error', () => this.finish(id, 'uncertain'));
        child.once('exit', () => {
          if (this.live.get(id) === live) this.finish(id, 'uncertain');
        });
        child.send({
          type: 'start',
          providerId: input.providerId,
          operation: input.operation,
          method: input.operation === 'login' ? input.method : null,
          ...this.workerFields(),
        });
      }
      if (this.live.get(id) !== live) live.operation?.cancel();
    } catch {
      this.finish(id, 'uncertain');
    }
    return this.get(id, deviceId);
  }
  private status(id: string, status: string) {
    this.store.db
      .prepare('UPDATE app_provider_attempts SET status=?,updated_at=? WHERE id=?')
      .run(status, new Date().toISOString(), id);
  }
  private finish(id: string, status: string, reason?: string) {
    if (terminal(this.row(id).status)) return;
    this.status(id, status);
    this.store.db
      .prepare('UPDATE app_provider_attempts SET reason=? WHERE id=?')
      .run(reason ?? (status === 'uncertain' ? 'worker-stopped' : null), id);
    const live = this.live.get(id);
    if (!live) return;
    this.live.delete(id);
    clearInterval(live.timer);
    clearTimeout(live.deadline);
    live.prompt = null;
    live.link = null;
    live.expected = undefined;
    live.operation?.cancel();
  }
  input(id: string, deviceId: string, promptId: string, raw: string) {
    this.get(id, deviceId);
    const live = this.live.get(id);
    const prompt = live?.prompt;
    if (!live || !prompt || prompt.id !== promptId)
      throw new AppError(
        409,
        'This sign-in step changed or was already submitted. Refresh its status before entering another value.',
      );
    if (
      Buffer.byteLength(raw) > PROVIDER_LIMITS.inputBytes ||
      raw.includes('\0') ||
      raw.trimStart().startsWith('!')
    )
      throw new AppError(
        400,
        'Enter a bounded literal value; command expressions are not supported in phone setup.',
      );
    if (prompt.type === 'select' && !prompt.options?.some((option) => option.id === raw))
      throw new AppError(400, 'Choose one of this step’s supported options');
    const value =
      prompt.type === 'manual_code' ? validateProviderCallback(raw, live.expected) : raw;
    live.prompt = null;
    this.status(id, 'running');
    void live.operation!.input(promptId, value).catch(() => {
      if (this.live.get(id) === live) this.finish(id, 'uncertain');
    });
    return { accepted: true };
  }
  cancel(id: string, deviceId: string) {
    this.get(id, deviceId);
    this.finish(id, 'cancelled', 'owner-cancelled');
    return this.get(id, deviceId);
  }
  testResult(id: string) {
    const row = this.store.db
      .prepare(
        'SELECT id,provider_id AS providerId,model,status,input_tokens AS inputTokens,output_tokens AS outputTokens,created_at AS createdAt,updated_at AS updatedAt FROM app_provider_tests WHERE id=?',
      )
      .get(id);
    if (!row) throw new AppError(404, 'Provider test receipt was not found');
    return row;
  }
  cancelTest(id: string) {
    this.testResult(id);
    this.tests.get(id)?.stop();
    return this.testResult(id);
  }
  async test(
    deviceId: string,
    input: z.infer<typeof providerTestRequestSchema>,
    authorize: () => void,
  ) {
    const payload = JSON.stringify({ providerId: input.providerId, model: input.model });
    const hash = crypto.createHash('sha256').update(payload).digest('hex');
    const replay = () => {
      const row = this.store.db
        .prepare('SELECT id,payload_hash FROM app_provider_tests WHERE request_key=?')
        .get(input.requestKey) as { id: string; payload_hash: string } | undefined;
      if (row && row.payload_hash !== hash)
        throw new AppError(409, 'This test request was already used with another model');
      return row;
    };
    const prior = replay();
    if (prior) return this.testResult(prior.id);
    this.assertCleanup();
    const access = providerModelAccess(await this.runtime());
    const available = await access.availablePhysicalModel(
      input.providerId,
      input.model,
      AbortSignal.timeout(5000),
    );
    authorize();
    if (!available)
      throw new AppError(422, 'Choose an available physical chat model from this provider');
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    const existing = this.store.db.transaction(() => {
      this.assertCleanup();
      if (this.closed) throw new AppError(503, 'Provider administration is shutting down');
      const current = replay();
      if (current) return current.id;
      if (
        (
          this.store.db
            .prepare(
              "SELECT count(*) AS n FROM app_provider_attempts WHERE status IN ('starting','running','waiting')",
            )
            .get() as { n: number }
        ).n ||
        this.children.size
      )
        throw new AppError(409, 'Finish the current provider operation first');
      if (
        (
          this.store.db.prepare('SELECT count(*) AS n FROM app_provider_tests').get() as {
            n: number;
          }
        ).n >= PROVIDER_LIMITS.attempts
      )
        throw new AppError(429, 'Provider test receipt limit reached');
      this.store.db
        .prepare(
          'INSERT INTO app_provider_tests(id,provider_id,model,status,request_key,payload_hash,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)',
        )
        .run(id, input.providerId, input.model, 'running', input.requestKey, hash, now, now);
      return undefined;
    })();
    if (existing) return this.testResult(existing);
    let settled = false,
      cancel = () => {};
    const finish = (ok = false, usage?: { input: number; output: number }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearInterval(authority);
      this.tests.delete(id);
      this.store.db
        .prepare(
          'UPDATE app_provider_tests SET status=?,input_tokens=?,output_tokens=?,updated_at=? WHERE id=?',
        )
        .run(
          ok ? 'succeeded' : 'uncertain',
          usage?.input ?? 0,
          usage?.output ?? 0,
          new Date().toISOString(),
          id,
        );
      cancel();
    };
    const result = (raw: any) => {
      const usage = raw?.usage;
      if (
        !usage ||
        !Number.isSafeInteger(usage.input) ||
        usage.input < 0 ||
        !Number.isSafeInteger(usage.output) ||
        usage.output < 0
      ) {
        finish();
        return;
      }
      finish(raw.ok === true && usage.output <= PROVIDER_LIMITS.testOutputTokens, usage);
    };
    const timeout = setTimeout(() => finish(), PROVIDER_LIMITS.testSeconds * 1000);
    timeout.unref();
    const authority = setInterval(() => {
      if (this.store.device(deviceId).status !== 'active') finish();
    }, 250);
    authority.unref();
    this.tests.set(id, { stop: () => finish() });
    try {
      if (access.startProbe) {
        const operation = access.startProbe(id, input.providerId, input.model);
        cancel = () => operation.cancel();
        this.children.add(operation.settled);
        void operation.settled.then(
          () => this.children.delete(operation.settled),
          () => {
            this.cleanupFailed = true;
            finish(); /* Keep failed cleanup admission-blocking until administration restarts. */
          },
        );
        void operation.result.then(result, () => finish());
      } else {
        const { child, exited } = this.fork();
        cancel = () => stopChild(child, exited);
        child.once('error', () => finish());
        child.once('exit', () => finish());
        child.on('message', (raw: any) => {
          if (raw?.type === 'done') result(raw);
        });
        child.send({
          type: 'start',
          operation: 'model-test',
          providerId: input.providerId,
          model: input.model,
          ...this.workerFields(),
        });
      }
    } catch {
      finish();
    }
    return this.testResult(id);
  }
  async close() {
    this.closed = true;
    for (const [id] of [...this.live]) this.finish(id, 'uncertain', 'server-stopped');
    for (const test of [...this.tests.values()]) test.stop();
    const stopped = await Promise.allSettled([...this.children]);
    if (stopped.some((result) => result.status === 'rejected'))
      throw Error('Provider operation cleanup could not be confirmed');
  }
}
