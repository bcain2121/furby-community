import crypto from 'node:crypto';
import path from 'node:path';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { currentWorkerClaim, type WorkerClaim } from './work-claims.js';
import {
  DIRECTORY_LIMITS,
  directoryRequestSchema,
  directoryGrantSchema,
  type directoryDecisionSchema,
} from './directory-contracts.js';
import {
  canonicalDirectoryPath,
  directoryTargets,
  withinDirectory,
  type DirectoryTarget,
} from './directory-paths.js';
import type { z } from 'zod';
import { canPresentChatAction } from './chat-action-scope.js';
import { stableOperationId } from './access.js';

type Row = {
  id: string;
  run_id: string;
  agent_id: string;
  thread_id: string;
  worker_id: string;
  fence: number;
  call_id: string;
  input_hash: string;
  tool: string;
  targets_json: string;
  status: string;
  expires_at: number;
  created_at: string;
  decision_key: string | null;
  decision_choice: string | null;
};
type Grant = {
  id: string;
  agent_id: string;
  path: string;
  scope: 'file' | 'directory';
  created_at: string;
};
const digest = (value: unknown): string =>
  crypto.createHash('sha256').update(stable(value)).digest('hex');
function stable(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => JSON.stringify(k) + ':' + stable(v))
        .join(',') +
      '}'
    );
  return JSON.stringify(value) ?? 'null';
}
/** Owner decisions gate tool dispatch; they do not execute or replay an action. */
export class AppDirectoryGate {
  readonly installRoot: string;
  // Commands remain transient. Neither input contents nor commands go into the DB/event journal.
  private readonly waiting = new Map<string, { command: string | null; claim: WorkerClaim }>();
  constructor(
    private readonly store: AppStore,
    installRoot: string,
    private readonly clock: () => number = Date.now,
  ) {
    this.installRoot = canonicalDirectoryPath(installRoot, process.cwd());
    // Opening the local pairing console must not mutate another live server's
    // requests. Catalog/decision reads expire requests this process cannot resume.
  }
  private row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_directory_requests WHERE id=?').get(id) as
      Row | undefined;
    if (!row) throw new AppError(404, 'Access request not found');
    return row;
  }
  private live(row: Row) {
    const run = this.store.run(row.run_id);
    return (
      row.expires_at > this.clock() &&
      run.status === 'running' &&
      run.origin === 'owner' &&
      this.store.thread(run.threadId).kind === 'main' &&
      this.store.agent(run.agentId).role === 'companion' &&
      this.store.agent(run.agentId).status === 'active' &&
      this.store.claims.current({
        runId: run.id,
        threadId: run.threadId,
        workerId: row.worker_id,
        fence: row.fence,
      }) &&
      this.waiting.has(row.id)
    );
  }
  private expire(row: Row) {
    if (['pending', 'once', 'always'].includes(row.status) && !this.live(row))
      this.setStatus(row, 'expired');
    return this.row(row.id);
  }
  private view(row: Row) {
    return directoryRequestSchema.parse({
      id: row.id,
      runId: row.run_id,
      agentId: row.agent_id,
      threadId: row.thread_id,
      tool: row.tool,
      targets: JSON.parse(row.targets_json),
      status: row.status,
      expiresAt: row.expires_at,
      createdAt: row.created_at,
      command: row.status === 'pending' ? (this.waiting.get(row.id)?.command ?? null) : null,
      decision: row.decision_choice,
    });
  }
  getForChat(threadId: string, id: string) {
    const row = this.row(id);
    if (!canPresentChatAction(this.store, threadId, row.thread_id, row.agent_id))
      throw new AppError(404, 'Permission belongs to another conversation');
    return this.view(this.expire(row));
  }
  private grants() {
    return this.store.db
      .prepare('SELECT * FROM app_directory_grants ORDER BY rowid DESC LIMIT ?')
      .all(DIRECTORY_LIMITS.grants) as Grant[];
  }
  catalog() {
    const rows = this.store.db
      .prepare("SELECT * FROM app_directory_requests WHERE status='pending' ORDER BY rowid LIMIT ?")
      .all(DIRECTORY_LIMITS.pending) as Row[];
    return {
      installationId: this.store.installationId,
      installRoot: this.installRoot,
      requests: rows
        .map((row) => this.expire(row))
        .filter((row) => row.status === 'pending')
        .map((row) => this.view(row)),
      grants: this.grants().map((row) =>
        directoryGrantSchema.parse({
          id: row.id,
          agentId: row.agent_id,
          path: row.path,
          scope: row.scope,
          createdAt: row.created_at,
        }),
      ),
      guard: 'best-effort-tool-policy' as const,
    };
  }
  private setStatus(row: Row, status: string) {
    this.store.db
      .prepare('UPDATE app_directory_requests SET status=? WHERE id=?')
      .run(status, row.id);
    this.store.event(
      'directory.updated',
      { id: row.id, status },
      row.agent_id,
      row.thread_id,
      row.run_id,
    );
  }
  decide(id: string, input: z.infer<typeof directoryDecisionSchema>) {
    return this.store.db
      .transaction(() => {
        let row = this.expire(this.row(id));
        const reused = this.store.db
          .prepare('SELECT id FROM app_directory_requests WHERE decision_key=?')
          .get(input.requestKey) as { id: string } | undefined;
        if (reused && reused.id !== id)
          throw new AppError(409, 'This decision key belongs to another access request');
        if (row.decision_key) {
          if (row.decision_key !== input.requestKey || row.decision_choice !== input.choice)
            throw new AppError(409, 'This request already has a different decision');
          return this.view(row);
        }
        if (row.status !== 'pending' || !this.live(row))
          throw new AppError(409, 'This request is no longer waiting. Nothing was dispatched.');
        if (input.choice === 'always') {
          const targets = JSON.parse(row.targets_json) as DirectoryTarget[];
          if (targets.some((target) => target.path === path.parse(target.path).root))
            throw new AppError(
              422,
              'The entire filesystem cannot be a standing grant. Use Allow once for this exact call.',
            );
          const count = (
            this.store.db.prepare('SELECT count(*) AS n FROM app_directory_grants').get() as {
              n: number;
            }
          ).n;
          if (count + targets.length > DIRECTORY_LIMITS.grants)
            throw new AppError(409, 'Remove an old standing permission before adding another');
          for (const target of targets)
            this.store.db
              .prepare('INSERT OR IGNORE INTO app_directory_grants VALUES(?,?,?,?,?)')
              .run(
                crypto.randomUUID(),
                row.agent_id,
                target.path,
                target.scope,
                new Date(this.clock()).toISOString(),
              );
        }
        this.store.db
          .prepare(
            'UPDATE app_directory_requests SET status=?,decision_key=?,decision_choice=? WHERE id=?',
          )
          .run(
            input.choice === 'deny' ? 'denied' : input.choice,
            input.requestKey,
            input.choice,
            id,
          );
        row = this.row(id);
        this.store.event(
          'directory.updated',
          { id, status: row.status },
          row.agent_id,
          row.thread_id,
          row.run_id,
        );
        return this.view(row);
      })
      .immediate();
  }
  revoke(id: string) {
    return this.store.db
      .transaction(() => {
        this.store.db.prepare('DELETE FROM app_directory_grants WHERE id=?').run(id);
        this.store.event('directory.updated', { id, status: 'revoked' });
        return this.catalog();
      })
      .immediate();
  }
  private outside(tool: string, input: Record<string, unknown>, cwd: string, agentId: string) {
    const grants = this.grants().filter((grant) => grant.agent_id === agentId);
    return directoryTargets(tool, input, cwd).filter(
      (target) =>
        !withinDirectory(target.path, this.installRoot) &&
        !grants.some(
          (grant) =>
            grant.path === target.path ||
            (grant.scope === 'directory' && withinDirectory(target.path, grant.path)),
        ),
    );
  }
  async check(
    runId: string,
    callId: string,
    tool: string,
    input: Record<string, unknown>,
    cwd: string,
    signal?: AbortSignal,
  ): Promise<{ block: true; reason: string } | undefined> {
    let row: Row | undefined;
    let waitingId: string | undefined;
    try {
      if (signal?.aborted)
        return { block: true, reason: 'This run was stopped before tool dispatch' };
      const allTargets = directoryTargets(tool, input, cwd);
      const claim = currentWorkerClaim();
      if (
        claim &&
        this.store.db
          .prepare(
            'SELECT id FROM app_directory_requests WHERE run_id=? AND worker_id=? AND fence=? AND call_id=?',
          )
          .get(runId, claim.workerId, claim.fence, callId)
      )
        return {
          block: true,
          reason:
            'This tool call already used its access request. It will not be dispatched again.',
        };
      const targets = this.outside(tool, input, cwd, this.store.run(runId).agentId);
      if (!targets.length) return;
      const run = this.store.run(runId);
      const agent = this.store.agent(run.agentId);
      if (
        !claim ||
        claim.runId !== runId ||
        !this.store.claims.current(claim) ||
        run.status !== 'running' ||
        run.origin !== 'owner' ||
        agent.role !== 'companion' ||
        agent.status !== 'active' ||
        this.store.thread(run.threadId).kind !== 'main' ||
        signal?.aborted
      )
        return {
          block: true,
          reason: 'Outside access requires the live owner Companion chat and its current worker',
        };
      if (
        targets.length > DIRECTORY_LIMITS.targets ||
        targets.some((target) => target.path.length > 4096) ||
        (tool === 'bash' && String(input.command ?? '').length > DIRECTORY_LIMITS.commandCharacters)
      )
        return {
          block: true,
          reason:
            'This call is too large for exact outside-access review. Split it into smaller calls.',
        };
      if (this.waiting.size >= DIRECTORY_LIMITS.pending)
        return { block: true, reason: 'Too many access requests are already waiting' };
      const id = crypto.randomUUID();
      const created = new Date(this.clock()).toISOString();
      waitingId = id;
      this.waiting.set(id, {
        claim,
        command: tool === 'bash' ? String(input.command ?? '') : null,
      });
      this.store.db
        .prepare(
          `INSERT INTO app_directory_requests(id,run_id,agent_id,thread_id,worker_id,fence,call_id,input_hash,tool,targets_json,status,expires_at,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,'pending',?,?)`,
        )
        .run(
          id,
          runId,
          run.agentId,
          run.threadId,
          claim.workerId,
          claim.fence,
          callId,
          digest(input),
          tool,
          JSON.stringify(targets),
          this.clock() + DIRECTORY_LIMITS.waitMs,
          created,
        );
      row = this.row(id);
      this.store.event(
        'directory.requested',
        { id, status: 'pending' },
        run.agentId,
        run.threadId,
        runId,
      );
      // Store only references so the outcome stays in chat; commands remain transient.
      this.store.chatInteractions.repost(run.threadId, {
        kind: 'directory',
        id,
        requestKey: stableOperationId('directory-card:' + id),
      });
      while (true) {
        row = this.expire(this.row(id));
        if (signal?.aborted) {
          this.setStatus(row, 'expired');
          return { block: true, reason: 'This run was stopped before outside access' };
        }
        if (row.status === 'denied')
          return {
            block: true,
            reason: 'The owner chose Not this time. This attempt was not dispatched.',
          };
        if (row.status === 'expired')
          return {
            block: true,
            reason:
              'Outside-access approval expired or worker ownership ended. Nothing was dispatched.',
          };
        if (row.status === 'once' || row.status === 'always') {
          // Re-resolve after the async owner decision; a replaced symlink must not redirect the consent.
          if (
            digest(input) !== row.input_hash ||
            digest(allTargets) !== digest(directoryTargets(tool, input, cwd))
          ) {
            this.setStatus(row, 'expired');
            return {
              block: true,
              reason:
                'The requested paths changed while waiting. Ask again for the current action.',
            };
          }
          if (row.status === 'always' && this.outside(tool, input, cwd, run.agentId).length) {
            this.setStatus(row, 'expired');
            return {
              block: true,
              reason: 'Standing access changed before dispatch. Nothing was dispatched.',
            };
          }
          this.setStatus(row, 'consumed');
          return;
        }
        await new Promise<void>((resolve) => {
          const timer = setTimeout(done, 200);
          const abort = () => done();
          function done() {
            clearTimeout(timer);
            signal?.removeEventListener('abort', abort);
            resolve();
          }
          signal?.addEventListener('abort', abort, { once: true });
        });
      }
    } catch {
      return {
        block: true,
        reason: 'Outside-access policy could not safely verify this call. Nothing was dispatched.',
      };
    } finally {
      if (waitingId) this.waiting.delete(waitingId);
      if (row && ['pending', 'once', 'always'].includes(this.row(row.id).status))
        this.setStatus(row, 'expired');
    }
  }
}
