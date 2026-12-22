import { recheckPeerModelContext } from './peer-session.js';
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

const contextSchema = z
  .object({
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
const schema = z.discriminatedUnion('kind', [
  contextSchema.extend({ kind: z.literal('project') }).strict(),
  contextSchema
    .extend({
      kind: z.literal('route'),
      model: z
        .object({ provider: z.string().min(1).max(128), id: z.string().min(1).max(512) })
        .strict(),
    })
    .strict(),
]);

/** Closed peer data rechecks its exact approved file versions without identity projection or summaries. */
export class AppWorkerPeerContextBroker {
  private readonly claim: WorkerClaim;
  private readonly scope: AppExecutionScope;
  private readonly workId: string;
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
      route?: (model: { provider: string; id: string }) => void;
    },
  ) {
    const { services, handoff } = options,
      { store, run } = services;
    const claim = currentWorkerClaim(),
      work = store.peers.workForRun(run.id);
    if (
      !claim ||
      claim.runId !== run.id ||
      claim.threadId !== run.threadId ||
      !store.claims.current(claim) ||
      !work ||
      work.thread_id !== run.threadId ||
      handoff.runId !== run.id
    )
      throw Error('A peer context broker requires its actual bound run and claim');
    this.claim = { ...claim };
    this.workId = work.id;
    this.scope = new AppExecutionScope(store, run, services.current);
    this.assert();
  }
  assertHealthy() {
    if (this.failure) throw this.failure;
    const { store, run } = this.options.services;
    if (store.peers.workForRun(run.id)?.id !== this.workId)
      throw Error('The peer work binding changed');
    store.peers.assertRun(run.id);
  }
  private assert() {
    if (this.closed) throw Error('This peer context broker is closed');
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
      throw Error('This peer context caller does not own the bound run');
    const input = schema.parse(raw);
    if (input.jobId !== this.options.jobId) throw Error('Peer context job identity changed');
    return withWorkerClaim(this.claim, () => {
      const active = this.assert(),
        combined = AbortSignal.any([signal, active.signal, this.stop.signal]);
      combined.throwIfAborted();
      if (this.pending.size) throw Error('A peer context operation is already running');
      const operation = Promise.resolve()
        .then(async () => {
          this.assert();
          combined.throwIfAborted();
          const { services, handoff, checkpoints } = this.options,
            { store, run } = services;
          const native = checkpoints.workerContext(run.id, handoff.id, input.completion);
          await recheckPeerModelContext(
            store,
            input.messages,
            () => {
              this.assert();
              combined.throwIfAborted();
              if (input.kind === 'route') {
                if (!this.options.route)
                  throw Error('This peer context has no native routing authority');
                this.options.route(input.model);
              }
              return store.peers.executionContext(run.id);
            },
            native.branch.flatMap((entry) => (entry.type === 'message' ? [entry.message] : [])),
          );
          checkpoints.workerContext(run.id, handoff.id, input.completion);
          this.assert();
          combined.throwIfAborted();
          return { messages: input.messages, abort: false };
        })
        .catch((error) => {
          this.failure ??= error instanceof Error ? error : Error('Peer context is unavailable');
          throw error;
        })
        .finally(() => this.pending.delete(operation));
      this.pending.add(operation);
      return operation;
    });
  }
  close() {
    this.closed = true;
    this.stop.abort(Error('Peer context channel closed'));
  }
  async drain() {
    if (!this.closed) throw Error('Close peer context admission before draining');
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
