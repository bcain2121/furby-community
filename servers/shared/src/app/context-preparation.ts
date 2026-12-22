import type { AppStore } from './store.js';
import { runWithDeadline } from '../runtime/deadline.js';

export const CONTEXT_PREPARATION_LIMITS = Object.freeze({ queued: 2, timeoutMs: 180_000 });
export interface ContextPreparationPlan {
  runId: string;
  agentId: string;
  threadId: string;
  agentRevision: number;
  headFence: number;
  headDigest: string;
  prepare: (signal: AbortSignal, assertCurrent: () => void) => Promise<unknown>;
}
/** Derived-cache work only. It owns no run slot, native journal, tools, or external-effect authority. */
export class IdleContextPreparation {
  private readonly queue = new Map<string, ContextPreparationPlan>();
  private current?: {
    plan: ContextPreparationPlan;
    controller: AbortController;
    done: Promise<void>;
  };
  private idle = false;
  private closed = false;
  constructor(
    private readonly store: AppStore,
    private readonly timeoutMs: number = CONTEXT_PREPARATION_LIMITS.timeoutMs,
  ) {}
  offer(plan: ContextPreparationPlan) {
    if (this.closed) return;
    this.queue.delete(plan.threadId);
    this.queue.set(plan.threadId, plan);
    while (this.queue.size > CONTEXT_PREPARATION_LIMITS.queued)
      this.queue.delete(this.queue.keys().next().value!);
  }
  private assertCurrent(plan: ContextPreparationPlan, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.closed || !this.idle) throw Error('Context preparation no longer owns idle time');
    const agent = this.store.agent(plan.agentId),
      thread = this.store.thread(plan.threadId),
      run = this.store.run(plan.runId);
    if (
      agent.status !== 'active' ||
      agent.revision !== plan.agentRevision ||
      thread.agentId !== agent.id ||
      thread.kind !== 'main' ||
      run.agentId !== agent.id ||
      run.threadId !== thread.id ||
      run.origin !== 'owner' ||
      run.status !== 'completed'
    )
      throw Error('The context preparation source changed');
    const head = this.store.db
      .prepare(
        "SELECT run_id,fence,digest FROM app_context_heads WHERE thread_id=? AND purpose='main'",
      )
      .get(thread.id) as { run_id: string; fence: number; digest: string } | undefined;
    if (
      !head ||
      head.run_id !== plan.runId ||
      head.fence !== plan.headFence ||
      head.digest !== plan.headDigest
    )
      throw Error('A newer native context owns this conversation');
    if (
      this.store.db
        .prepare(
          "SELECT 1 FROM app_runs r JOIN app_agents a ON a.id=r.agent_id WHERE a.status='active' AND r.status IN ('queued','running','cancel_requested') LIMIT 1",
        )
        .get()
    )
      throw Error('Interactive or scheduled work takes priority');
  }
  maintain(idle: boolean) {
    if (this.closed) return;
    this.idle = idle;
    if (!idle) {
      this.current?.controller.abort(Error('New work takes priority over context preparation'));
      return;
    }
    if (this.current) return;
    const plan = this.queue.values().next().value as ContextPreparationPlan | undefined;
    if (!plan) return;
    this.queue.delete(plan.threadId);
    const controller = new AbortController();
    try {
      this.assertCurrent(plan, controller.signal);
    } catch {
      this.maintain(true);
      return;
    }
    const current = { plan, controller, done: Promise.resolve() };
    this.current = current;
    const assert = () => this.assertCurrent(plan, controller.signal);
    // Start after current bookkeeping, and bound memory review plus summarization as one operation.
    const operation = Promise.resolve().then(() => {
      assert();
      return plan.prepare(controller.signal, assert);
    });
    current.done = runWithDeadline(operation, {
      signal: controller.signal,
      timeoutMs: this.timeoutMs,
      timeoutMessage: 'Idle context preparation reached its time limit',
      onTimeout: () => controller.abort(),
    })
      .then(() => {
        assert();
      })
      .catch(() => {
        /* A partial cache remains reusable. No owner run or alert is failed by preparation. */
      })
      .finally(() => {
        if (this.current === current) this.current = undefined;
        this.maintain(this.idle);
      });
  }
  async close() {
    this.closed = true;
    this.idle = false;
    this.queue.clear();
    const current = this.current;
    current?.controller.abort(Error('Server shutting down'));
    await current?.done;
  }
}
