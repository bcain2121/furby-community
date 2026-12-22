import type { AppStore, AppRun } from './store.js';
import type { AppExecutionContext } from './runtime-tools.js';
import { AppError } from './errors.js';

/** A session or worker job must never borrow a replacement context in the same conversation. */
export class AppExecutionScope {
  readonly current: () => AppExecutionContext | undefined;
  readonly runId: string;
  readonly threadId: string;
  readonly agentId: string;
  constructor(
    private readonly store: AppStore,
    run: AppRun,
    read: () => AppExecutionContext | undefined,
  ) {
    const expected = read();
    this.runId = run.id;
    this.threadId = run.threadId;
    this.agentId = run.agentId;
    const { runId, threadId, agentId } = this;
    this.current = () => {
      const active = read();
      return active === expected &&
        active?.run.id === runId &&
        active.run.threadId === threadId &&
        active.run.agentId === agentId
        ? active
        : undefined;
    };
  }
  assert() {
    const active = this.current();
    if (
      !active ||
      active.signal.aborted ||
      this.store.run(this.runId).status !== 'running' ||
      this.store.agent(this.agentId).status !== 'active'
    )
      throw new AppError(409, 'This execution context ended', 'execution_scope_ended');
    this.store.claims.assertWorker(this.runId);
    this.store.peers.assertReturnRun(this.runId);
    return active;
  }
}
