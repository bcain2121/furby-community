import { z } from 'zod';
import { AppExecutionScope } from './execution-scope.js';
import type { AppExecutionToolServices } from './execution-tools.js';
import type { NativeAppCheckpoints, NativeWorkerHandoff } from './native-checkpoints.js';
import {
  currentWorkerClaim,
  withWorkerClaim,
  isUnclaimedWorkerInvocation,
  type WorkerClaim,
} from './work-claims.js';

const schema = z
  .object({
    kind: z.literal('project'),
    jobId: z.uuid(),
    completion: z
      .object({
        sessionId: z.string().min(1).max(200),
        leafId: z.string().min(1).max(128).nullable(),
        sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      })
      .strict(),
    messages: z.array(z.json()).max(20000),
  })
  .strict();

/** Closed watch data bypasses identity history, learning, artifact projection and summaries. */
export class AppWorkerWatchContextBroker {
  private readonly claim: WorkerClaim;
  private readonly scope: AppExecutionScope;
  private readonly analysisId: string;
  private readonly stop = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  private closed = false;
  private failure?: Error;
  constructor(
    private readonly options: {
      services: AppExecutionToolServices;
      jobId: string;
      handoff: NativeWorkerHandoff;
      checkpoints: NativeAppCheckpoints;
    },
  ) {
    const { services, handoff } = options,
      { store, run } = services;
    const claim = currentWorkerClaim(),
      analysis = store.watchAnalysis.forRun(run.id);
    if (
      !claim ||
      claim.runId !== run.id ||
      claim.threadId !== run.threadId ||
      !store.claims.current(claim) ||
      !analysis ||
      analysis.thread_id !== run.threadId ||
      handoff.runId !== run.id
    )
      throw Error('A watch context broker requires its actual bound run and claim');
    this.claim = { ...claim };
    this.analysisId = analysis.id;
    this.scope = new AppExecutionScope(store, run, services.current);
    this.assert();
  }
  assertHealthy() {
    if (this.failure) throw this.failure;
    const { store, run } = this.options.services;
    if (store.watchAnalysis.forRun(run.id)?.id !== this.analysisId)
      throw Error('The watch observation binding changed');
    store.watchAnalysis.assertRun(run.id);
  }
  private assert() {
    if (this.closed) throw Error('This watch context broker is closed');
    const active = this.scope.assert();
    this.assertHealthy();
    return active;
  }
  request(raw: unknown, signal: AbortSignal): Promise<unknown> {
    const caller = currentWorkerClaim();
    if (
      isUnclaimedWorkerInvocation() ||
      !caller ||
      caller.runId !== this.claim.runId ||
      caller.threadId !== this.claim.threadId ||
      caller.workerId !== this.claim.workerId ||
      caller.fence !== this.claim.fence
    )
      throw Error('This watch context caller does not own the bound run');
    const input = schema.parse(raw);
    if (input.jobId !== this.options.jobId) throw Error('Watch context job identity changed');
    return withWorkerClaim(this.claim, () => {
      const active = this.assert(),
        combined = AbortSignal.any([signal, active.signal, this.stop.signal]);
      combined.throwIfAborted();
      if (this.pending.size) throw Error('A watch context operation is already running');
      const operation = Promise.resolve()
        .then(() => {
          this.assert();
          combined.throwIfAborted();
          const { services, handoff, checkpoints } = this.options,
            { store, run } = services;
          checkpoints.workerContext(run.id, handoff.id, input.completion);
          if (
            input.messages.some(
              (message) =>
                !message ||
                typeof message !== 'object' ||
                Array.isArray(message) ||
                typeof (message as any).role !== 'string',
            )
          )
            throw Error('Invalid watch model messages');
          const budget = store.modelPolicies.info(run.id);
          if (!budget)
            throw Error('Watch model budget is unavailable');
          this.assert();
          combined.throwIfAborted();
          return { messages: input.messages, abort: false };
        })
        .catch((error) => {
          this.failure ??= error instanceof Error ? error : Error('Watch context is unavailable');
          throw error;
        })
        .finally(() => this.pending.delete(operation));
      this.pending.add(operation);
      return operation;
    });
  }
  close() {
    this.closed = true;
    this.stop.abort(Error('Watch context channel closed'));
  }
  async drain() {
    if (!this.closed) throw Error('Close watch context admission before draining');
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
