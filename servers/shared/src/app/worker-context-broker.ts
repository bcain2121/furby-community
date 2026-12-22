import { z } from 'zod';
import { AppError } from './errors.js';
import { AppExecutionScope } from './execution-scope.js';
import type { AppStore, AppRun } from './store.js';
import type { AppExecutionContext } from './runtime-tools.js';
import {
  currentWorkerClaim,
  withWorkerClaim,
  isUnclaimedWorkerInvocation,
  type WorkerClaim,
} from './work-claims.js';
import { NativeAppCheckpoints, type NativeWorkerHandoff } from './native-checkpoints.js';
import { AppContextCompactor } from './compaction.js';

const native = z
  .object({
    sessionId: z.string().min(1).max(200),
    leafId: z.string().min(1).max(128).nullable(),
    sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  })
  .strict();
const fields = { jobId: z.uuid(), completion: native };
const reason = z.enum(['manual', 'threshold', 'overflow']);
const requestSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('project'), ...fields, messages: z.array(z.json()).max(20000) })
    .strict(),
  z
    .object({
      kind: z.literal('prepare'),
      ...fields,
      reason,
      firstKeptEntryId: z.string().min(1).max(128),
      tokensBefore: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
  z
    .object({
      kind: z.literal('compacted'),
      ...fields,
      reason,
      entryId: z.string().min(1).max(128),
    })
    .strict(),
]);
type Options = {
  store: AppStore;
  run: AppRun;
  jobId: string;
  handoff: NativeWorkerHandoff;
  checkpoints: NativeAppCheckpoints;
  context: AppContextCompactor;
  current: () => AppExecutionContext | undefined;
};

/** Trusted parent context operations; every native source is re-read through the actual fenced handoff. */
export class AppWorkerContextBroker {
  private readonly scope: AppExecutionScope;
  private readonly claim: WorkerClaim;
  private readonly stop = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private closed = false;
  private failure?: Error;
  constructor(private readonly options: Options) {
    const { store, run, context, handoff } = options,
      claim = currentWorkerClaim();
    if (
      !claim ||
      claim.runId !== run.id ||
      claim.threadId !== run.threadId ||
      !store.claims.current(claim)
    )
      throw Error('A worker context broker requires the actual current run claim');
    if (
      handoff.runId !== run.id ||
      context.scope.agentId !== run.agentId ||
      context.scope.threadId !== run.threadId ||
      context.scope.purpose !==
        (run.origin === 'return'
          ? 'return'
          : store.thread(run.threadId).kind === 'task'
            ? 'task'
            : 'main') ||
      !!store.peers.workForRun(run.id) ||
      !!store.watchAnalysis.forRun(run.id)
    )
      throw Error('The native context broker must match the actual app run');
    this.claim = { ...claim };
    this.scope = new AppExecutionScope(store, run, options.current);
    this.scope.assert();
  }
  get stats() {
    return { closed: this.closed, active: this.pending.size, failed: !!this.failure };
  }
  assertHealthy() {
    if (this.failure) throw this.failure;
    this.options.context.assertHealthy();
  }
  private assert() {
    if (this.closed) throw new AppError(409, 'This worker context broker is closed');
    this.assertHealthy();
    this.options.store.peers.assertReturnRun(this.options.run.id);
    return this.scope.assert();
  }
  request(raw: unknown, signal: AbortSignal): Promise<unknown> {
    if (isUnclaimedWorkerInvocation())
      throw new AppError(403, 'This model invocation has no app tool authority');
    const caller = currentWorkerClaim();
    if (
      caller &&
      (caller.runId !== this.claim.runId ||
        caller.threadId !== this.claim.threadId ||
        caller.workerId !== this.claim.workerId ||
        caller.fence !== this.claim.fence)
    )
      throw new AppError(403, 'This worker context caller does not own the bound run');
    return withWorkerClaim(this.claim, () => {
      const active = this.assert();
      signal.throwIfAborted();
      const parsed = requestSchema.safeParse(raw);
      if (!parsed.success || parsed.data.jobId !== this.options.jobId)
        throw new AppError(400, 'Invalid worker context request');
      if (this.pending.size)
        throw new AppError(409, 'A native context operation is already running');
      const input = parsed.data,
        { run, checkpoints, handoff, context } = this.options;
      const combined = AbortSignal.any([signal, active.signal, this.stop.signal]);
      const operation = Promise.resolve()
        .then(async () => {
          this.assert();
          combined.throwIfAborted();
          const source = checkpoints.workerContext(run.id, handoff.id, input.completion);
          let value: unknown;
          if (input.kind === 'project') {
            if (
              input.messages.some(
                (message) =>
                  !message ||
                  typeof message !== 'object' ||
                  Array.isArray(message) ||
                  typeof (message as any).role !== 'string',
              )
            )
              throw new AppError(400, 'Invalid native context messages');
            value = await context.projectContext(input.messages, source, combined);
          } else if (input.kind === 'prepare') {
            value = await context.beforeCompaction(
              {
                branchEntries: source.branch,
                reason: input.reason,
                signal: combined,
                preparation: {
                  firstKeptEntryId: input.firstKeptEntryId,
                  tokensBefore: input.tokensBefore,
                },
              },
              source.sessionId,
            );
          } else {
            const entry = source.branch.find((entry) => entry.id === input.entryId);
            if (entry?.type !== 'compaction')
              throw new AppError(409, 'This native compaction entry is not in the selected branch');
            context.recordCompaction({ compactionEntry: entry, reason: input.reason });
            value = { recorded: true };
          }
          // Return explicit abort/cancel directives; the owner checks health before adoption.
          if (this.closed) throw new AppError(409, 'This worker context broker is closed');
          this.scope.assert();
          combined.throwIfAborted();
          return value;
        })
        .catch((error) => {
          this.failure ??=
            error instanceof Error ? error : Error('Native context operation failed');
          throw error;
        })
        .finally(() => this.pending.delete(operation));
      this.pending.add(operation);
      return operation;
    });
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.stop.abort(Error('Execution worker context channel closed'));
  }
  async drain() {
    if (!this.closed) throw Error('Close worker context admission before draining');
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
