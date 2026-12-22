import crypto from 'node:crypto';
import { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import {
  currentWorkerClaim,
  withWorkerClaim,
  withUnclaimedWorkerInvocation,
  type WorkerClaim,
} from './work-claims.js';

const packet = z.object({ origin: z.uuid(), input: z.unknown() }).strict();
type Entry = {
  claim?: WorkerClaim;
  signal: AbortSignal;
  stop: AbortController;
  closed: boolean;
  pending: Set<Promise<unknown>>;
};

/**
 * Parent-issued invocation lifetimes for a shared execution/model host. A child cannot supply a
 * run/identity/claim. Tokens correlate trusted host operations; they are not an OS security sandbox.
 */
export class AppWorkerInvocations {
  private readonly entries = new Map<string, Entry>();
  private readonly pending = new Set<Promise<unknown>>();
  private closed = false;
  constructor(private readonly store: AppStore) {}
  get stats() {
    return { closed: this.closed, invocations: this.entries.size, active: this.pending.size };
  }
  private assert(entry: Entry) {
    if (this.closed || entry.closed) throw new AppError(409, 'This model invocation ended');
    entry.stop.signal.throwIfAborted();
    this.assertScope(entry);
  }
  private assertScope(entry: Entry) {
    entry.signal.throwIfAborted();
    if (entry.claim) {
      const run = this.store.run(entry.claim.runId);
      if (
        !this.store.claims.current(entry.claim) ||
        run.threadId !== entry.claim.threadId ||
        run.status !== 'running' ||
        this.store.agent(run.agentId).status !== 'active'
      )
        throw new AppError(409, 'This model invocation no longer owns its run');
    }
  }
  async run<T>(signal: AbortSignal, operation: (origin: string) => Promise<T>): Promise<T> {
    if (this.closed) throw new AppError(409, 'The execution host invocation registry is closed');
    if (this.entries.size >= 32)
      throw new AppError(429, 'The execution host invocation limit was reached');
    const claim = currentWorkerClaim();
    const entry: Entry = {
      ...(claim ? { claim: { ...claim } } : {}),
      signal,
      stop: new AbortController(),
      closed: false,
      pending: new Set(),
    };
    this.assert(entry);
    const origin = crypto.randomUUID();
    this.entries.set(origin, entry);
    let value: T;
    try {
      value = await operation(origin);
      this.assert(entry);
    } finally {
      entry.closed = true;
      entry.stop.abort(Error('Model invocation ended'));
      // Transport bookkeeping may already be empty. Wait for actual parent effect handlers.
      while (entry.pending.size) await Promise.allSettled([...entry.pending]);
      this.entries.delete(origin);
    }
    if (this.closed)
      throw new AppError(409, 'The execution host closed before invocation settlement');
    this.assertScope(entry);
    return value;
  }
  dispatch(
    raw: unknown,
    signal: AbortSignal,
    operation: (input: unknown, signal: AbortSignal) => Promise<unknown>,
  ): Promise<unknown> {
    const parsed = packet.safeParse(raw);
    const entry = parsed.success ? this.entries.get(parsed.data.origin) : undefined;
    if (!parsed.success || !entry) throw new AppError(403, 'Unknown execution host invocation');
    this.assert(entry);
    if (this.pending.size >= 32)
      throw new AppError(429, 'The execution host callback limit was reached');
    const combined = AbortSignal.any([signal, entry.signal, entry.stop.signal]);
    combined.throwIfAborted();
    const perform = () => {
      let pending: Promise<unknown>;
      pending = Promise.resolve()
        .then(async () => {
          this.assert(entry);
          combined.throwIfAborted();
          const value = await operation(parsed.data.input, combined);
          this.assert(entry);
          combined.throwIfAborted();
          return value;
        })
        .finally(() => {
          entry.pending.delete(pending);
          this.pending.delete(pending);
        });
      entry.pending.add(pending);
      this.pending.add(pending);
      return pending;
    };
    // A stream callback may inherit the context in which its process was spawned. Only this
    // parent-known invocation supplies the actual actor; the channel's ambient context does not.
    return entry.claim
      ? withWorkerClaim(entry.claim, perform)
      : withUnclaimedWorkerInvocation(perform);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const entry of this.entries.values()) {
      entry.closed = true;
      entry.stop.abort(Error('Execution host closed'));
    }
  }
  async drain() {
    if (!this.closed) throw Error('Close invocation admission before draining');
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
