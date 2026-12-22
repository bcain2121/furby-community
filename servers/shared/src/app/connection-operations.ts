import { ServiceKeyRedactor } from './environment-shell.js';
import {
  OWNER_OPERATION_LIMITS,
  type OwnerEnvironmentAdapter,
  type OwnerMcpAdapter,
  type OwnerNativeContext,
  type OwnerNativeResult,
  type OwnerOperationPayload,
} from './owner-tool-operation-contracts.js';
import { workerModule, workerNodeArgs } from '../runtime/worker-module.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fork, type ChildProcess } from 'node:child_process';
import { config } from '../config/env.js';
import type { z } from 'zod';
import { AppError } from './errors.js';
import { uuid, now } from './store.js';
import { AppConnections } from './connections.js';
import {
  CONNECTION_LIMITS,
  connectionManifestSchema,
  type startConnectionOperationSchema,
} from './connection-contracts.js';
import { connectionHash, stableConnectionJson } from './connection-manifest.js';
import {
  providerCallbackExpectation,
  validateProviderCallback,
  type CallbackExpectation,
} from './provider-auth-input.js';
type Live = {
  child: ChildProcess;
  exited: Promise<void>;
  connectionId: string;
  timer: NodeJS.Timeout;
  deadline: NodeJS.Timeout;
  expected?: CallbackExpectation;
  prompt: any;
  link: any;
};
export interface ConnectionWorkerOptions {
  workerPath?: string;
  agentDir?: string;
  authPath?: string;
  modelsPath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}
export class ConnectionOperations {
  private live = new Map<string, Live>();
  private children = new Set<Promise<void>>();
  private closed = false;
  constructor(
    private connections: AppConnections,
    private options: ConnectionWorkerOptions = {},
  ) {
    connections.store.db
      .prepare(
        "UPDATE app_connection_operations SET status='uncertain',reason='server-restart',updated_at=? WHERE status='running'",
      )
      .run(now());
    connections.store.db
      .prepare(
        "UPDATE app_connection_calls SET status='uncertain',updated_at=? WHERE status='started'",
      )
      .run(now());
    connections.onChange = (id) => {
      for (const [op, live] of this.live)
        if (live.connectionId === id) this.finish(op, 'cancelled', 'configuration-changed');
    };
  }
  private forkTracked(file: string, args: string[], options: import('node:child_process').ForkOptions) {
    const leave = this.connections.store.desktopWork?.enter();
    try {
      const child = fork(file, args, options);
      // IPC errors and cancellation do not prove the process stopped.
      if (leave) child.once('close', leave);
      return child;
    } catch (error) {
      leave?.();
      throw error;
    }
  }
  get(id: string, deviceId: string) {
    const row = this.connections.store.db
      .prepare('SELECT device_id FROM app_connection_operations WHERE id=?')
      .get(id) as { device_id: string } | undefined;
    if (!row) throw new AppError(404, 'Connection operation was not found');
    if (row.device_id !== deviceId)
      throw new AppError(403, 'Continue this operation from its initiating phone');
    const result = this.connections.operation(id);
    const live = this.live.get(id);
    return { ...result, prompt: live?.prompt ?? null, link: live?.link ?? null };
  }
  start(id: string, deviceId: string, input: z.infer<typeof startConnectionOperationSchema>) {
    if (this.closed) throw new AppError(503, 'Connections are shutting down');
    const store = this.connections.store;
    const hash = connectionHash({ id, deviceId, ...input });
    const replay = store.db
      .prepare('SELECT id,payload_hash FROM app_connection_operations WHERE request_key=?')
      .get(input.requestKey) as any;
    if (replay) {
      if (replay.payload_hash !== hash)
        throw new AppError(409, 'This request key was used for another connection operation');
      return this.get(replay.id, deviceId);
    }
    if (store.desktopWork?.blocked) throw new AppError(409, 'Desktop work is paused', 'desktop_paused');
    const row = this.connections.row(id);
    if (row.status === 'removed' || row.revision !== input.revision)
      throw new AppError(409, 'Connection changed. Refresh and review the current configuration');
    if (this.children.size)
      throw new AppError(409, 'Finish or cancel the current connection operation first');
    const saved = JSON.parse(row.config_json);
    if (
      input.kind !== 'discover' &&
      (!saved.url ||
        saved.auth ||
        Object.keys(saved.headers ?? {}).some((key) => key.toLowerCase() === 'authorization'))
    )
      throw new AppError(
        422,
        'Native sign-in requires an HTTP OAuth connection without static Authorization or provider-credential forwarding',
      );
    if (
      (
        store.db.prepare('SELECT count(*) AS n FROM app_connection_operations').get() as {
          n: number;
        }
      ).n >= CONNECTION_LIMITS.operations
    )
      throw new AppError(429, 'Connection operation receipt limit reached');
    // Any account change suspends standing access until discovery and a new owner review.
    if (input.kind !== 'discover') this.connections.invalidate(id);
    const current = this.connections.row(id);
    const operation = uuid();
    const timeout =
      this.options.timeoutMs ??
      (input.kind === 'login'
        ? CONNECTION_LIMITS.authSeconds
        : CONNECTION_LIMITS.discoverySeconds) * 1000;
    const expires = Date.now() + timeout;
    store.db
      .prepare(
        'INSERT INTO app_connection_operations(id,connection_id,device_id,kind,status,revision,config_hash,request_key,payload_hash,created_at,updated_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        operation,
        id,
        deviceId,
        input.kind,
        'running',
        current.revision,
        current.config_hash,
        input.requestKey,
        hash,
        now(),
        now(),
        expires,
      );
    try {
      const child = this.forkTracked(
        this.options.workerPath ?? workerModule('../scripts/app-mcp-worker.ts', import.meta.url),
        [],
        {
          cwd: path.resolve(fileURLToPath(new URL('../..', import.meta.url))),
          execArgv: workerNodeArgs(
            this.options.workerPath ??
              workerModule('../scripts/app-mcp-worker.ts', import.meta.url),
            ['--max-old-space-size=256'],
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
      const live: Live = {
        child,
        exited,
        connectionId: id,
        prompt: null,
        link: null,
        timer: setInterval(() => {
          if (store.device(deviceId).status !== 'active')
            this.finish(operation, 'cancelled', 'device-revoked');
        }, 250),
        deadline: setTimeout(() => this.finish(operation, 'expired', 'deadline'), timeout),
      };
      live.timer.unref();
      live.deadline.unref();
      this.live.set(operation, live);
      child.on('message', (raw: any) => {
        if (this.live.get(operation) !== live) return;
        try {
          if (raw?.type === 'authorize') {
            live.expected = providerCallbackExpectation(raw.url, true);
            if (!live.expected) throw Error('Unsupported callback');
            live.link = { type: 'auth_url', url: raw.url };
          } else if (raw?.type === 'input-needed') {
            live.prompt = {
              id: raw.id,
              type: 'manual_code',
              message: 'Paste the complete callback URL from this sign-in',
            };
          } else if (raw?.type === 'input-ended') {
            if (live.prompt?.id === raw.id) live.prompt = null;
          } else if (raw?.type === 'discovered') {
            if (input.kind !== 'discover') throw Error('Invalid worker response');
            if (raw.status === 'connected') {
              const manifest = connectionManifestSchema.parse(raw.manifest);
              if (
                Buffer.byteLength(stableConnectionJson(manifest)) > CONNECTION_LIMITS.manifestBytes
              )
                throw Error('Catalog limit');
              store.db
                .prepare('UPDATE app_connection_operations SET manifest_json=? WHERE id=?')
                .run(JSON.stringify(manifest), operation);
              this.finish(operation, 'connected');
              const access = this.connections.get(id).access;
              if (
                access &&
                connectionHash(this.connections.operation(access.discoveryId).manifest) !==
                  connectionHash(manifest)
              )
                this.connections.invalidate(id);
            } else
              this.finish(
                operation,
                raw.status === 'needs-auth' ? 'needs-auth' : 'failed',
                'discovery-incomplete',
              );
          } else if (raw?.type === 'done')
            this.finish(
              operation,
              raw.ok === true ? 'succeeded' : 'uncertain',
              raw.ok === true ? null : 'native-operation-incomplete',
            );
        } catch {
          this.finish(operation, 'uncertain', 'unsupported-control-or-catalog');
        }
      });
      child.once('error', () => this.finish(operation, 'uncertain', 'worker-stopped'));
      child.once('exit', () => {
        if (this.live.get(operation) === live)
          this.finish(operation, 'uncertain', 'worker-stopped');
      });
      child.send({
        type: 'start',
        kind: input.kind,
        entry: { name: row.name, config: saved, source: 'furby-app-local:' + id, scope: 'global' },
        root: store.root,
        agentDir: this.options.agentDir ?? config.piAgentDir,
        authPath: this.options.authPath ?? config.piAuthPath,
        modelsPath:
          this.options.modelsPath ??
          config.piModelsPath ??
          path.join(config.piAgentDir, 'models.json'),
        modelsStorePath: path.join(store.root, '.data/connection-models-store.json'),
      });
    } catch {
      this.finish(operation, 'uncertain', 'worker-stopped');
    }
    return this.get(operation, deviceId);
  }
  private finish(id: string, status: string, reason: string | null = null) {
    const store = this.connections.store;
    if (this.connections.operation(id).status !== 'running') return;
    store.db
      .prepare(
        "UPDATE app_connection_operations SET status=?,reason=?,updated_at=? WHERE id=? AND status='running'",
      )
      .run(status, reason, now(), id);
    const live = this.live.get(id);
    if (live) {
      this.live.delete(id);
      clearInterval(live.timer);
      clearTimeout(live.deadline);
      live.prompt = null;
      live.link = null;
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
    const op = this.connections.operation(id);
    store.event('connection.operation', { id, connectionId: op.connectionId, status });
  }
  input(id: string, deviceId: string, promptId: string, value: string) {
    this.get(id, deviceId);
    const live = this.live.get(id);
    if (!live?.prompt || live.prompt.id !== promptId)
      throw new AppError(409, 'This sign-in step changed or was already submitted');
    const url = validateProviderCallback(value, live.expected);
    live.prompt = null;
    live.child.send({ type: 'input', promptId, value: url }, (error) => {
      if (error && this.live.get(id) === live) this.finish(id, 'uncertain', 'worker-stopped');
    });
    return { accepted: true };
  }
  cancel(id: string, deviceId: string) {
    this.get(id, deviceId);
    this.finish(id, 'cancelled', 'owner-cancelled');
    return this.get(id, deviceId);
  }
  createOwnerMcpAdapter(envAdapter?: OwnerEnvironmentAdapter): OwnerMcpAdapter {
    const store = this.connections.store;
    const findEnvRefsInArgs = (value: unknown, out: { entryId: string; revision: number }[] = []): { entryId: string; revision: number }[] => {
      if (Array.isArray(value)) {
        for (const item of value) findEnvRefsInArgs(item, out);
        return out;
      }
      if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if ('$environmentKey' in record) {
          if (
            Object.keys(record).length !== 2 ||
            typeof record.$environmentKey !== 'string' ||
            typeof record.revision !== 'number'
          )
            throw new AppError(400, 'Invalid $environmentKey placeholder shape in MCP arguments');
          out.push({ entryId: record.$environmentKey, revision: record.revision });
          return out;
        }
        for (const v of Object.values(record)) findEnvRefsInArgs(v, out);
      }
      return out;
    };
    const substituteEnvRefs = (value: unknown, resolvedById: Map<string, string>): any => {
      if (Array.isArray(value)) return value.map((item) => substituteEnvRefs(item, resolvedById));
      if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        if ('$environmentKey' in record && typeof record.$environmentKey === 'string') {
          const secret = resolvedById.get(`${record.$environmentKey}:${record.revision}`);
          if (secret === undefined)
            throw new AppError(409, 'Referenced service key was not declared in environmentKeys');
          return secret;
        }
        return Object.fromEntries(
          Object.entries(record).map(([k, v]) => [k, substituteEnvRefs(v, resolvedById)]),
        );
      }
      return value;
    };
    const redactString = (text: string, secrets: string[]): string => {
      if (!secrets.length || !text) return text;
      const expanded = secrets.flatMap((v) => {
        const jsonEscaped = JSON.stringify(v).slice(1, -1);
        return jsonEscaped !== v ? [v, jsonEscaped] : [v];
      });
      const chunks: Buffer[] = [];
      const redactor = new ServiceKeyRedactor(expanded, (chunk) => chunks.push(Buffer.from(chunk)));
      redactor.push(Buffer.from(text, 'utf8'));
      redactor.end();
      return Buffer.concat(chunks).toString('utf8');
    };
    const sanitizeOutput = (value: unknown, secrets: string[]): any => {
      if (!secrets.length || value === null || value === undefined) return value;
      if (typeof value === 'string') return redactString(value, secrets);
      if (Array.isArray(value)) return value.map((item) => sanitizeOutput(item, secrets));
      if (typeof value === 'object')
        return Object.fromEntries(
          Object.entries(value as Record<string, unknown>).map(([k, v]) => [
            redactString(k, secrets),
            sanitizeOutput(v, secrets),
          ]),
        );
      return value;
    };
    const validateAndLoad = (payload: Extract<OwnerOperationPayload, { kind: 'mcp' }>) => {
      if (this.closed) throw new AppError(503, 'Connections are shutting down');
      const conn = this.connections.get(payload.connectionId);
      if (
        conn.status !== 'enabled' ||
        conn.revision !== payload.connectionRevision ||
        conn.name !== payload.server ||
        conn.configHash !== payload.configHash ||
        !conn.access?.discoveryId
      )
        throw new AppError(409, 'Approved MCP connection configuration changed or is disabled');
      const discovery = this.connections.operation(conn.access.discoveryId);
      if (
        discovery.status !== 'connected' ||
        discovery.configHash !== payload.configHash ||
        !discovery.manifest
      )
        throw new AppError(409, 'MCP connection manifest needs fresh discovery review');
      const toolItem = (discovery.manifest.tools as any[]).find(
        (t) => t.key === payload.tool || t.name === payload.tool,
      );
      if (!toolItem || toolItem.fingerprint !== payload.toolFingerprint)
        throw new AppError(409, 'MCP tool fingerprint changed since review');
      if (
        !Array.isArray(conn.access.tools) ||
        !conn.access.tools.some((approved: any) => approved.key === toolItem.key)
      )
        throw new AppError(
          403,
          'Selected MCP tool is not enabled in this connection’s approved access',
        );
      const expectedSchemaHash = connectionHash(toolItem.declaration?.parameters ?? null);
      if (expectedSchemaHash !== connectionHash(payload.inputSchema))
        throw new AppError(409, 'MCP tool input schema changed since review');
      const argRefs = findEnvRefsInArgs(payload.arguments);
      for (const argRef of argRefs) {
        if (
          !payload.environmentKeys.some(
            (r) => r.entryId === argRef.entryId && r.revision === argRef.revision,
          )
        )
          throw new AppError(400, 'Every $environmentKey argument reference must appear in environmentKeys');
      }
      if (payload.environmentKeys.length) {
        if (!envAdapter)
          throw new AppError(422, 'Owner environment adapter is unavailable for MCP key bindings');
        envAdapter.validate(payload.environmentKeys);
      }
      return { conn, toolItem };
    };
    const verifyPrincipal = (context: OwnerNativeContext) => {
      const p = context.principal;
      const device = store.device(p.actorId);
      if (device.status !== 'active' || p.decision !== 'approve')
        throw new AppError(403, 'Owner MCP execution requires an active paired approving device');
      if (
        !store.db
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_task_capability_requests'")
          .get()
      )
        throw new AppError(403, 'Capability approval custody table is unavailable');
      const row = store.db
        .prepare(
          `SELECT id FROM app_task_capability_requests
           WHERE decision_actor_id=? AND decision_key=? AND decision_choice='approve' AND grant_key=? AND integrity_blocked=0`,
        )
        .get(p.actorId, p.requestKey, p.operationKey);
      if (!row)
        throw new AppError(403, 'Durable owner approval custody was not found for this MCP call');
    };
    return {
      validate: (payload) => {
        validateAndLoad(payload);
      },
      execute: async (
        payload: Extract<OwnerOperationPayload, { kind: 'mcp' }>,
        context: OwnerNativeContext,
      ): Promise<OwnerNativeResult> => {
        verifyPrincipal(context);
        context.assertCurrent();
        const { conn } = validateAndLoad(payload);
        let childEnvMap: Record<string, string> = {};
        const resolvedById = new Map<string, string>();
        if (payload.environmentKeys.length) {
          childEnvMap = envAdapter!.resolve(payload.environmentKeys, context.principal);
          for (const ref of payload.environmentKeys) {
            const entryRow = store.db
              .prepare('SELECT name FROM app_environment_entries WHERE id=?')
              .get(ref.entryId) as { name: string } | undefined;
            if (entryRow && entryRow.name in childEnvMap)
              resolvedById.set(`${ref.entryId}:${ref.revision}`, childEnvMap[entryRow.name]);
          }
        }
        const effectiveArgs = substituteEnvRefs(payload.arguments, resolvedById);
        const workerFile =
          this.options.workerPath ?? workerModule('../scripts/app-mcp-worker.ts', import.meta.url);
        const minimalBaseEnv: NodeJS.ProcessEnv = {
          PATH: (this.options.env ?? process.env).PATH,
          HOME: (this.options.env ?? process.env).HOME,
          TMPDIR: (this.options.env ?? process.env).TMPDIR,
          NODE_ENV: (this.options.env ?? process.env).NODE_ENV,
        };
        const child = this.forkTracked(workerFile, [], {
          cwd: path.resolve(fileURLToPath(new URL('../..', import.meta.url))),
          execArgv: workerNodeArgs(workerFile, ['--max-old-space-size=256']),
          env: minimalBaseEnv,
          detached: process.platform !== 'win32',
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        const exited = new Promise<void>((resolve) => {
          child.once('exit', () => resolve());
          child.once('error', () => resolve());
        });
        this.children.add(exited);
        void exited.then(() => this.children.delete(exited));
        const killChild = (sig: NodeJS.Signals) => {
          try {
            if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, sig);
            else child.kill(sig);
          } catch {}
        };
        let dispatchedGo = false;
        let settled = false;
        const timeoutMs = Math.min(
          this.options.timeoutMs ?? OWNER_OPERATION_LIMITS.timeoutSeconds * 1000,
          OWNER_OPERATION_LIMITS.timeoutSeconds * 1000,
        );
        const selectedSecrets = Object.values(childEnvMap).filter(
          (v): v is string => typeof v === 'string' && v.length > 0,
        );
        return await new Promise<OwnerNativeResult>((resolve) => {
          const done = (res: OwnerNativeResult) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            context.signal.removeEventListener('abort', onAbort);
            killChild('SIGTERM');
            const force = setTimeout(() => killChild('SIGKILL'), 1000);
            force.unref();
            void exited.then(() => clearTimeout(force));
            resolve({
              status: res.status,
              result: sanitizeOutput(res.result, selectedSecrets),
            });
          };
          const onAbort = () => {
            done({
              status: dispatchedGo ? 'uncertain' : 'failed',
              result: { error: dispatchedGo ? 'Aborted after MCP dispatch started' : 'Aborted before MCP dispatch' },
            });
          };
          if (context.signal.aborted) {
            onAbort();
            return;
          }
          context.signal.addEventListener('abort', onAbort, { once: true });
          const timer = setTimeout(() => {
            done({
              status: dispatchedGo ? 'uncertain' : 'failed',
              result: { error: dispatchedGo ? 'Timed out after MCP dispatch started' : 'Timed out before MCP dispatch' },
            });
          }, timeoutMs);
          timer.unref();

          child.on('message', (raw: any) => {
            if (settled) return;
            if (raw?.type === 'owner-op-ready') {
              try {
                verifyPrincipal(context);
                context.assertCurrent();
                validateAndLoad(payload);
                dispatchedGo = true;
                child.send({ type: 'owner-op-go' });
              } catch (err) {
                try {
                  child.send({ type: 'input', promptId: 'cancel' });
                } catch {}
                done({
                  status: 'failed',
                  result: { error: err instanceof Error ? err.message : 'Custody changed before MCP call' },
                });
              }
            } else if (raw?.type === 'owner-op-result') {
              const st = raw.status === 'applied' || raw.status === 'failed' ? raw.status : 'uncertain';
              done({ status: st, result: raw.result ?? null });
            }
          });
          child.once('error', () => {
            done({
              status: dispatchedGo ? 'uncertain' : 'failed',
              result: { error: 'MCP worker process error' },
            });
          });
          child.once('exit', () => {
            done({
              status: dispatchedGo ? 'uncertain' : 'failed',
              result: { error: 'MCP worker exited before returning a result' },
            });
          });
          child.send({
            type: 'start',
            kind: 'owner-operation',
            tool: payload.tool,
            toolFingerprint: payload.toolFingerprint,
            arguments: effectiveArgs,
            maxResultBytes: OWNER_OPERATION_LIMITS.resultBytes,
            childEnv: childEnvMap,
            entry: {
              name: conn.name,
              config: conn.config,
              source: 'furby-app-local:' + conn.id,
              scope: 'global',
            },
            root: store.root,
            agentDir: this.options.agentDir ?? config.piAgentDir,
            authPath: this.options.authPath ?? config.piAuthPath,
            modelsPath:
              this.options.modelsPath ??
              config.piModelsPath ??
              path.join(config.piAgentDir, 'models.json'),
            modelsStorePath: path.join(store.root, '.data/connection-models-store.json'),
          });
        });
      },
    };
  }
  async close() {
    this.closed = true;
    for (const id of [...this.live.keys()]) this.finish(id, 'uncertain', 'server-stopped');
    await Promise.all([...this.children]);
  }
}
