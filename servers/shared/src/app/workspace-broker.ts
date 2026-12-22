import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import type { z } from 'zod';
import { config } from '../config/env.js';
import { AppError, AppStore, now } from './store.js';
import { WorkspaceAccess, stableOperationId } from './access.js';
import { WORKSPACE_LIMITS, workspacePath, workspaceRequestSchema } from './access-contracts.js';

type Request = z.input<typeof workspaceRequestSchema>;
type EffectRow = {
  id: string;
  run_id: string;
  agent_id: string;
  grant_id: string;
  resource_agent_id: string;
  path: string;
  payload_hash: string;
  content_hash: string;
  status: string;
  result_json: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
};
const hash = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
class BrokerFailure extends AppError {
  constructor(
    message: string,
    readonly uncertain: boolean,
    code: string,
  ) {
    super(
      code === 'broker_unavailable'
        ? 503
        : code === 'file_changed'
          ? 409
          : code === 'not_found'
            ? 404
            : code === 'file_too_large'
              ? 413
              : 422,
      message,
      code,
    );
  }
}

/** The model sees typed logical operations. Only this fixed stdlib helper touches approved workspace objects. */
export class WorkspaceBroker {
  private readonly root: string;
  private workers = 0;
  private readonly inFlight = new Map<string, { hash: string; result: Promise<unknown> }>();
  constructor(
    readonly store: AppStore,
    readonly access: WorkspaceAccess,
  ) {
    this.root = fs.realpathSync(store.root);
  }
  recover() {
    this.store.db
      .prepare(
        `UPDATE app_file_effects SET status='uncertain',error='The server stopped during a file write. Reconcile saved file state before any new attempt.',updated_at=? WHERE status='committing'
      AND NOT EXISTS(SELECT 1 FROM app_work_claims c WHERE c.run_id=app_file_effects.run_id AND c.status='active' AND c.lease_until>?)`,
      )
      .run(now(), this.store.claims.clock());
  }
  private launch(
    payload: Record<string, unknown>,
    signal?: AbortSignal,
    outputLimit = 2 * 1024 * 1024,
  ): Promise<any> {
    if (signal?.aborted)
      return Promise.reject(
        new BrokerFailure('Operation was interrupted before dispatch', false, 'interrupted'),
      );
    if (this.workers >= WORKSPACE_LIMITS.workers)
      return Promise.reject(new AppError(429, 'Workspace operations are busy. Try again shortly.'));
    this.workers++;
    return new Promise((resolve, reject) => {
      let stdout = '';
      let timedOut = false;
      let settled = false;
      const child = spawn(
        '/usr/bin/python3',
        ['-I', '-S', path.join(config.codeRootDir, 'scripts', 'workspace-broker.py')],
        {
          cwd: this.root,
          env: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      const finish = (error?: Error, result?: unknown) => {
        if (settled) return;
        settled = true;
        this.workers--;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(result);
      };
      const abort = () => {
        child.kill('SIGKILL');
      };
      const timer = setTimeout(() => {
        timedOut = true;
        abort();
      }, WORKSPACE_LIMITS.operationSeconds * 1000);
      signal?.addEventListener('abort', abort, { once: true });
      child.stdout.on('data', (chunk: Buffer) => {
        stdout += chunk.toString('utf8');
        if (Buffer.byteLength(stdout) > outputLimit) abort();
      });
      // Helper errors must not print input content, paths or inherited credentials.
      child.stderr.resume();
      child.stdin.on('error', () => {});
      child.on('error', () =>
        finish(new BrokerFailure('Workspace helper is unavailable', false, 'broker_unavailable')),
      );
      child.on('close', (code) => {
        if (code !== 0)
          return finish(
            new BrokerFailure(
              timedOut
                ? 'Workspace operation timed out; its outcome needs checking'
                : 'Workspace operation was interrupted; its outcome needs checking',
              true,
              'uncertain',
            ),
          );
        try {
          const response = JSON.parse(stdout);
          if (response.ok === true && response.result && typeof response.result === 'object')
            return finish(undefined, response.result);
          if (
            response.ok === false &&
            typeof response.error === 'string' &&
            typeof response.code === 'string'
          )
            return finish(
              new BrokerFailure(response.error, response.code === 'uncertain', response.code),
            );
        } catch {
          /* Treat missing/malformed acknowledgments as uncertain. */
        }
        finish(
          new BrokerFailure(
            'Workspace acknowledgment could not be read; check saved file state',
            true,
            'uncertain',
          ),
        );
      });
      child.stdin.end(JSON.stringify({ root: this.root, ...payload }));
    });
  }
  /** Read a generated binary from this run's actual cwd, never an owner-wide or sibling grant. */
  async generatedBytes(runId: string, relative: string, signal?: AbortSignal) {
    const check = () => {
      this.store.claims.assertWorker(runId);
      const run = this.store.run(runId);
      if (
        run.status !== 'running' ||
        run.origin === 'return' ||
        this.store.agent(run.agentId).status !== 'active' ||
        signal?.aborted
      )
        throw new AppError(403, 'This run cannot register a generated file');
      return run;
    };
    const run = check(),
      normalized = workspacePath(relative);
    if (normalized === '.') throw new AppError(400, 'Choose a generated file');
    const taskId = this.store.thread(run.threadId).kind === 'task' ? run.threadId : undefined;
    const result = await this.launch(
      {
        agentId: run.agentId,
        path: normalized,
        operation: 'artifact-read',
        limit: 8 * 1024 * 1024,
        ...(taskId ? { taskId } : {}),
      },
      signal,
      12 * 1024 * 1024,
    );
    check();
    if (
      typeof result.base64 !== 'string' ||
      typeof result.bytes !== 'number' ||
      result.bytes > 8 * 1024 * 1024
    )
      throw new AppError(422, 'The generated file result was invalid');
    const bytes = Buffer.from(result.base64, 'base64');
    if (
      bytes.length !== result.bytes ||
      bytes.toString('base64') !== result.base64 ||
      crypto.createHash('sha256').update(bytes).digest('hex') !== result.hash
    )
      throw new AppError(422, 'The generated file changed');
    return bytes;
  }
  async execute(runId: string, callId: string, input: Request, signal?: AbortSignal) {
    const request = workspaceRequestSchema.parse(input);
    let normalized: string;
    try {
      normalized = workspacePath(request.path);
    } catch {
      throw new AppError(400, 'Use a normalized relative workspace path');
    }
    const grant = this.access.authorize(runId, request.grantId, request.operation, normalized);
    if (request.operation !== 'write') {
      const result = await this.launch(
        {
          agentId: grant.resourceAgentId,
          path: normalized,
          operation: request.operation,
          limit: grant.maxBytes,
          ...(request.before !== undefined ? { before: request.before } : {}),
          ...(request.offset !== undefined ? { offset: request.offset } : {}),
        },
        signal,
      );
      const current = this.access.authorize(runId, grant.id, request.operation, normalized);
      if (typeof result.bytes === 'number' && result.bytes > current.maxBytes)
        throw new AppError(403, 'File result exceeds current workspace access');
      if (signal?.aborted)
        throw new AppError(409, 'This run was stopped before the file result was delivered');
      return result;
    }
    if (request.content === undefined || request.expectedHash === undefined)
      throw new AppError(
        400,
        'Writes require content and expectedHash; use null only to create a new file',
      );
    if (Buffer.byteLength(request.content) > grant.maxBytes)
      throw new AppError(413, 'Write exceeds this access limit');
    const operationId = stableOperationId(`file:${runId}:${callId}`);
    const payloadHash = hash(JSON.stringify({ runId, ...request, path: normalized }));
    const existing = this.inFlight.get(operationId);
    if (existing) {
      if (existing.hash !== payloadHash)
        throw new AppError(409, 'Operation ID was already used with different content');
      return existing.result;
    }
    const promise = this.write(
      runId,
      operationId,
      payloadHash,
      {
        ...request,
        path: normalized,
        content: request.content,
        expectedHash: request.expectedHash,
      },
      signal,
    );
    this.inFlight.set(operationId, { hash: payloadHash, result: promise });
    try {
      return await promise;
    } finally {
      this.inFlight.delete(operationId);
    }
  }
  private async write(
    runId: string,
    id: string,
    payloadHash: string,
    request: Request & { content: string; expectedHash: string | null },
    signal?: AbortSignal,
  ) {
    const prior = this.store.db.prepare('SELECT * FROM app_file_effects WHERE id=?').get(id) as
      EffectRow | undefined;
    if (prior) {
      if (prior.payload_hash !== payloadHash)
        throw new AppError(409, 'Operation ID was already used with different content');
      if (prior.status === 'completed') return JSON.parse(prior.result_json!);
      throw new AppError(
        409,
        prior.status === 'failed'
          ? 'This operation failed; inspect its receipt before making a new attempt'
          : 'This operation needs saved-state reconciliation before any new attempt',
        'effect_' + prior.status,
      );
    }
    let grant = this.access.authorize(runId, request.grantId, 'write', request.path);
    if (signal?.aborted) throw new AppError(409, 'This run was stopped before file dispatch');
    if (this.workers >= WORKSPACE_LIMITS.workers)
      throw new AppError(429, 'Workspace operations are busy. Try again shortly.');
    const run = this.store.run(runId);
    const timestamp = now();
    // This is the effect authorization boundary. Revocation blocks the next dispatch; an authorized in-flight write may settle.
    this.store.db.transaction(() => {
      grant = this.access.authorize(runId, grant.id, 'write', request.path);
      if (Buffer.byteLength(request.content) > grant.maxBytes)
        throw new AppError(403, 'Write exceeds current workspace access');
      const held = this.store.db
        .prepare(
          "SELECT id FROM app_file_effects WHERE resource_agent_id=? AND path=? COLLATE NOCASE AND status IN ('committing','uncertain') LIMIT 1",
        )
        .get(grant.resourceAgentId, request.path);
      if (held)
        throw new AppError(
          409,
          'A prior write to this file is unresolved. The owner must review saved file state before another write.',
          'effect_unresolved',
        );
      this.store.db
        .prepare(
          `INSERT INTO app_file_effects(id,run_id,agent_id,grant_id,resource_agent_id,path,payload_hash,content_hash,status,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,'committing',?,?)`,
        )
        .run(
          id,
          runId,
          run.agentId,
          grant.id,
          grant.resourceAgentId,
          request.path,
          payloadHash,
          hash(request.content),
          timestamp,
          timestamp,
        );
      this.store.event('file.effect', this.effect(id), run.agentId, run.threadId, runId);
    })();
    try {
      const result = await this.launch(
        {
          agentId: grant.resourceAgentId,
          path: request.path,
          operation: 'write',
          limit: grant.maxBytes,
          content: request.content,
          expectedHash: request.expectedHash,
          operationId: id,
        },
        signal,
      );
      this.finish(id, 'completed', result, null, true);
      return result;
    } catch (error) {
      const uncertain = !(error instanceof BrokerFailure) || error.uncertain;
      this.finish(
        id,
        uncertain ? 'uncertain' : 'failed',
        null,
        error instanceof Error ? error.message : 'File operation failed',
        true,
      );
      throw error;
    }
  }
  private finish(
    id: string,
    status: string,
    result: unknown,
    error: string | null,
    worker = false,
  ) {
    return this.store.db.transaction(() => {
      if (worker)
        this.store.claims.assertWorker(
          (
            this.store.db.prepare('SELECT run_id FROM app_file_effects WHERE id=?').get(id) as {
              run_id: string;
            }
          ).run_id,
        );
      this.store.db
        .prepare(
          'UPDATE app_file_effects SET status=?,result_json=?,error=?,updated_at=? WHERE id=?',
        )
        .run(status, result === null ? null : JSON.stringify(result), error, now(), id);
      const effect = this.effect(id);
      const run = this.store.run(effect.runId);
      this.store.event('file.effect', effect, run.agentId, run.threadId, run.id);
      return effect;
    })();
  }
  effect(id: string, actorId?: string) {
    const row = this.store.db.prepare('SELECT * FROM app_file_effects WHERE id=?').get(id) as
      EffectRow | undefined;
    if (
      !row ||
      (actorId && this.store.agent(actorId).role !== 'companion' && row.agent_id !== actorId)
    )
      throw new AppError(404, 'File operation not found');
    return {
      id: row.id,
      runId: row.run_id,
      agentId: row.agent_id,
      grantId: row.grant_id,
      resourceAgentId: row.resource_agent_id,
      path: row.path,
      status: row.status,
      result: row.result_json ? JSON.parse(row.result_json) : null,
      error: row.error,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  effects(runId: string) {
    this.store.run(runId);
    return (
      this.store.db
        .prepare('SELECT id FROM app_file_effects WHERE run_id=? ORDER BY rowid DESC LIMIT 100')
        .all(runId) as { id: string }[]
    ).map((r) => this.effect(r.id));
  }
  async reconcileOwner(id: string, reauthorize: () => void) {
    reauthorize();
    const effect = this.effect(id);
    if (effect.status !== 'uncertain') return effect;
    const row = this.store.db
      .prepare('SELECT content_hash FROM app_file_effects WHERE id=?')
      .get(id) as { content_hash: string };
    const result = await this.launch({
      agentId: effect.resourceAgentId,
      path: effect.path,
      operation: 'stat',
      limit: WORKSPACE_LIMITS.fileBytes,
    });
    reauthorize();
    if (result.hash !== row.content_hash)
      throw new AppError(
        409,
        'The current file does not match the intended write. No write was repeated.',
      );
    return this.finish(id, 'completed', { ...result, operationId: id, reconciled: true }, null);
  }
}
