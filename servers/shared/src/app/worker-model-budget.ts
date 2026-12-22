import { PeerModelBudget } from './peer-model-budget.js';
import crypto from 'node:crypto';
import { modelBudgetRequestSchema } from '../runtime/model-budget-contracts.js';
import type { AppExecutionToolServices } from './execution-tools.js';
import { AppExecutionScope } from './execution-scope.js';
import {
  currentWorkerClaim,
  withWorkerClaim,
  isUnclaimedWorkerInvocation,
  type WorkerClaim,
} from './work-claims.js';
type Entry = {
  fingerprint: string;
  reservation: { sequence: number; maxTokens: number };
  settlement?: { fingerprint: string; pending: Promise<unknown> };
};

/** Durable model reservations stay in the parent and follow the actual invoking run. */
export class AppWorkerModelBudget {
  private readonly scope: AppExecutionScope;
  private readonly claim: WorkerClaim;
  private readonly calls = new Map<string, Entry>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly stop = new AbortController();
  private closed = false;
  private failure?: Error;
  private refused = false;
  private readonly peer?: PeerModelBudget;
  constructor(
    private readonly services: AppExecutionToolServices,
    private readonly jobId: string,
    selectedModel?: {
      provider: string;
      id: string;
      virtual?: boolean;
      physicalModels?: ReadonlySet<string>;
    },
  ) {
    const claim = currentWorkerClaim();
    if (
      !claim ||
      claim.runId !== services.run.id ||
      claim.threadId !== services.run.threadId ||
      !services.store.claims.current(claim)
    )
      throw Error('Model budgets require the actual current run claim');
    this.claim = { ...claim };
    this.scope = new AppExecutionScope(services.store, services.run, services.current);
    this.scope.assert();
    if (services.store.peers.workForRun(services.run.id)) {
      if (!selectedModel) throw Error('A peer budget requires its parent-selected effective model');
      const physicalModels = new Set(selectedModel.physicalModels ?? []);
      this.peer = new PeerModelBudget(
        services.store,
        services.run.id,
        selectedModel,
        selectedModel.virtual === true,
        (model) => physicalModels.has(model.provider + '/' + model.id),
      );
    } else if (!services.store.modelPolicies.info(services.run.id))
      throw Error('This run has no durable model budget');
  }
  reservationRefused() {
    return !!this.failure && this.refused;
  }
  assertHealthy() {
    if (this.failure) throw this.failure;
  }
  private assert() {
    if (this.closed) throw Error('This model budget is closed');
    this.assertHealthy();
    const active = this.scope.assert();
    this.peer?.assertScope();
    return active;
  }
  private assertCaller() {
    const caller = currentWorkerClaim();
    if (
      isUnclaimedWorkerInvocation() ||
      !caller ||
      caller.runId !== this.claim.runId ||
      caller.threadId !== this.claim.threadId ||
      caller.workerId !== this.claim.workerId ||
      caller.fence !== this.claim.fence
    )
      throw Error('This model budget caller does not own the bound run');
  }
  assertPeerRoute(model: { provider: string; id: string }) {
    this.assertCaller();
    this.assert();
    if (!this.peer) throw Error('This is not a closed peer model route');
    this.peer.assertRoute(model);
  }
  request(raw: unknown, signal: AbortSignal): Promise<unknown> {
    this.assertCaller();
    const input = modelBudgetRequestSchema.parse(raw);
    if (input.jobId !== this.jobId) throw Error('Model budget job identity changed');
    return withWorkerClaim(this.claim, () => {
      const active = this.assert(),
        combined = AbortSignal.any([signal, active.signal, this.stop.signal]);
      combined.throwIfAborted();
      if (this.pending.size >= 16) throw Error('Model budget bridge concurrency reached its limit');
      const operation = Promise.resolve()
        .then(async () => {
          this.assert();
          combined.throwIfAborted();
          const fingerprint = crypto
            .createHash('sha256')
            .update(JSON.stringify(input))
            .digest('hex');
          const previous = this.calls.get(input.callId);
          if (input.kind === 'reserve') {
            if (previous) {
              if (previous.fingerprint !== fingerprint)
                throw Error('Model budget reservation identity changed');
              return previous.reservation;
            }
            if (this.calls.size >= 64) throw Error('Model budget reservation limit reached');
            if (!this.peer && input.routedFrom)
              throw Error('Ordinary task budgets do not authorize virtual model routing');
            const reservation = this.peer
              ? this.peer.reserve(
                  input.model,
                  input.context,
                  input.wanted,
                  input.purpose,
                  input.routedFrom,
                )
              : this.services.store.modelPolicies.reserve(
                  this.services.run.id,
                  input.model.provider + '/' + input.model.id,
                  input.purpose,
                  input.context,
                  input.wanted,
                );
            this.calls.set(input.callId, { fingerprint, reservation });
            this.assert();
            combined.throwIfAborted();
            return reservation;
          }
          if (!previous || previous.reservation.sequence !== input.sequence)
            throw Error('Model budget reservation is unavailable');
          if (previous.settlement) {
            if (previous.settlement.fingerprint !== fingerprint)
              throw Error('Model budget usage receipt changed');
            return previous.settlement.pending;
          }
          const settled = Promise.resolve().then(() => {
            this.assert();
            combined.throwIfAborted();
            if (input.stopReason === 'error' || input.stopReason === 'aborted')
              throw Error('Provider request did not finish; its reservation is retained');
            if (this.peer) this.peer.settle(input.sequence, input.usage.output);
            else
              this.services.store.modelPolicies.settle(
                this.services.run.id,
                input.sequence,
                input.usage,
              );
            this.assert();
            combined.throwIfAborted();
            return { settled: true };
          });
          previous.settlement = { fingerprint, pending: settled };
          return settled;
        })
        .catch((error) => {
          if (!this.failure) {
            this.failure = error instanceof Error ? error : Error('Task budget did not finish');
            this.refused = input.kind === 'reserve';
          }
          throw error;
        })
        .finally(() => this.pending.delete(operation));
      this.pending.add(operation);
      return operation;
    });
  }
  close() {
    this.closed = true;
    this.stop.abort();
  }
  async drain() {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
