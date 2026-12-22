import { config } from '../config/env.js';
import { redactText } from '../observability/logger.js';
import { runWithDeadline } from '../runtime/deadline.js';
import { AppError, AppStore, type AppRun } from './store.js';
import type { AppExecutor, ExecutionHooks } from './runtime.js';
import { APP_LIMITS } from './contracts.js';
import type { AppTasks } from './tasks.js';
import crypto from 'node:crypto';
import { APP_WORKER_LIMITS, withWorkerClaim, type WorkerClaim } from './work-claims.js';
import type { z } from 'zod';
import { chatStopRequestSchema } from './debug-contracts.js';
import { RunOutputBuffer } from './run-output-buffer.js';

export class AppRunService {
  private readonly active = new Map<
    string,
    {
      run: AppRun;
      claim: WorkerClaim;
      heartbeat: number;
      controller: AbortController;
      done: Promise<void>;
    }
  >();
  private readonly workerId = crypto.randomUUID();
  private timer?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private stopping = false;
  constructor(
    private readonly store: AppStore,
    private readonly executor: AppExecutor,
    private readonly tasks?: AppTasks,
  ) {}
  start() {
    if (this.unsubscribe || this.stopping) return;
    this.unsubscribe = this.store.changes.subscribe((types) => {
      if (
        [...types].some(
          (type) => !['run.delta', 'run.tool', 'run.progress', 'debug.input'].includes(type),
        )
      )
        this.tick();
    });
    this.store.recover();
    this.tick();
  }
  private nextCheck() {
    clearTimeout(this.timer);
    if (this.stopping || !this.unsubscribe) return;
    // Active claims retain the existing guard cadence. Idle fallback also sees workers without a signal.
    this.timer = setTimeout(() => this.tick(), this.active.size ? 200 : 1000);
    this.timer.unref();
  }
  tick() {
    if (this.stopping) return;
    try {
      this.checkSavedWork();
    } finally {
      this.nextCheck();
    }
  }
  private checkSavedWork() {
    this.store.recover(false);
    // Archive/stop intents are durable before controllers are signalled. A later tick recovers that boundary.
    for (const record of this.active.values()) {
      const { run, controller, claim } = record;
      if (!this.store.claims.current(claim)) {
        if (!controller.signal.aborted) controller.abort(Error('Worker ownership expired'));
        continue;
      }
      try {
        withWorkerClaim(claim, () => this.store.watchAnalysis.assertRun(run.id));
      } catch (error) {
        if (!controller.signal.aborted) controller.abort(error);
      }
      if (this.store.claims.clock() - record.heartbeat >= APP_WORKER_LIMITS.heartbeatMs) {
        if (!this.store.claims.renew(claim)) {
          controller.abort(Error('Worker ownership expired'));
          continue;
        }
        record.heartbeat = this.store.claims.clock();
      }
      const current = this.store.run(run.id);
      if (current.status === 'cancel_requested' && !controller.signal.aborted)
        controller.abort(Error(current.error ?? 'Stopped by owner'));
    }
    this.store.peers.sweep();
    this.tasks?.sweep();
    const busyThreads = new Set([...this.active.values()].map((v) => v.run.threadId));
    // One candidate per conversation, oldest first, except that the owner's own message goes ahead of queued
    // Minion result reports in the same chat. Owner messages keep their order among themselves.
    const first = new Map<string, AppRun>();
    const gate = this.store.desktopWork;
    for (const run of this.store.queuedRuns()) {
      // Leave work unclaimed. Only direct owner messages explicitly pinned to a
      // tool-free turn may pass; never mistake a continuation or card for chat.
      if (gate?.blocked && !(this.executor.supportsDesktopChat === true &&
          run.origin === 'owner' && !run.taskId &&
          this.store.runConfiguration(run.id).desktopChatOnly === true)) continue;
      const prior = first.get(run.threadId);
      if (!prior || (prior.origin === 'return' && run.origin !== 'return' && run.origin !== 'task'))
        first.set(run.threadId, run);
    }
    const queue = [...first.values()];
    this.executor.maintainContext?.(
      this.active.size === 0 &&
        !queue.some((run) => this.store.agent(run.agentId).status === 'active'),
    );
    const background = (run: AppRun) =>
      run.origin === 'return' || this.store.thread(run.threadId).kind === 'task';
    // Preserve FIFO within a thread. Reserve one of the two worker slots for interactive owner work.
    queue.sort((a, b) => Number(background(a)) - Number(background(b)));
    for (const run of queue) {
      if (this.active.size >= APP_LIMITS.activeRuns) break;
      if (busyThreads.has(run.threadId) || this.store.agent(run.agentId).status !== 'active')
        continue;
      if (this.store.browserHandoffs?.isDesktopHeldContinuation(run.id)) continue;
      if (background(run) && [...this.active.values()].some((v) => background(v.run))) continue;
      const claim = this.store.claims.claim(run.id, this.workerId);
      if (!claim) continue;
      const controller = new AbortController();
      // Reserve the thread before any asynchronous session/model setup.
      const record = {
        run,
        claim,
        heartbeat: this.store.claims.clock(),
        controller,
        done: Promise.resolve(),
      };
      this.active.set(run.id, record);
      busyThreads.add(run.threadId);
      const execute = () => withWorkerClaim(claim, () => this.execute(run, controller)).finally(() => {
        this.executor.releaseExecution?.(run.id);
        if (this.store.claims.release(claim)) this.executor.claimReleased?.(claim);
        this.active.delete(run.id);
        this.tick();
      });
      // No await between admission and reservation. Cover session setup, user
      // extensions, tools, abort settlement, checkpoint publication and shutdown.
      record.done = gate && !gate.blocked ? gate.run(execute) : execute();
    }
  }
  private async execute(run: AppRun, controller: AbortController) {
    let partial = '';
    let operation: Promise<string> | undefined;
    const limits = this.tasks?.limits(run);
    const outputLimit = limits?.outputCharacters ?? APP_LIMITS.outputCharacters;
    const stream = new RunOutputBuffer(this.store, run, outputLimit, (error) =>
      controller.abort(error),
    );
    let completedOutput: string | undefined;
    // Open-ended assignments are still cancellable. Stop a stalled run, not
    // a task that is still producing text or finishing operations.
    const idleTimer =
      limits?.seconds === null
        ? setTimeout(
            () => controller.abort(Error('Work stalled without progress; check the saved progress before continuing')),
            5 * 60 * 1000,
          )
        : undefined;
    try {
      this.store.runRecovery.begin(run.id);
      const hooks: ExecutionHooks & { retrySafety: (state: 'no-effects' | 'unknown') => void } = {
        retrySafety: (state) => this.store.runRecovery.observe(run.id, state),
        signal: controller.signal,
        delta: (text) => {
          if (controller.signal.aborted) return;
          try {
            stream.append(text);
            if (text.trim()) idleTimer?.refresh();
          } catch (error) {
            controller.abort(error);
          }
        },
        tool: (name, phase) => {
          try {
            this.store.runRecovery.observe(run.id, 'unknown');
          } catch (error) {
            controller.abort(error);
            return;
          }
          if (!controller.signal.aborted) {
            try {
              this.store.db.transaction(() => {
                this.store.claims.assertWorker(run.id);
                if (this.store.run(run.id).status === 'running')
                  this.store.event('run.tool', { name, phase }, run.agentId, run.threadId, run.id);
              })();
              if (phase === 'finished') idleTimer?.refresh();
            } catch (error) {
              controller.abort(error);
            }
          }
        },
        model: (effectiveModel, modelReason) => {
          if (!controller.signal.aborted) {
            try {
              this.store.claims.assertWorker(run.id);
              if (this.store.run(run.id).status === 'running')
                this.store.transition(run.id, 'running', { effectiveModel, modelReason });
            } catch (error) {
              controller.abort(error);
            }
          }
        },
      };
      if (this.store.browserHandoffs) {
        this.store.browserHandoffs.assertResumedRun(run.id);
      } else if (this.store.isBrowserHandoffContinuationRun(run.id)) {
        throw new AppError(
          409,
          'The browser session for this continuation was lost',
          'browser_session_lost',
        );
      }
      operation = this.executor.execute(run, hooks);
      const output = await runWithDeadline(operation, {
        signal: controller.signal,
        timeoutMs: limits?.seconds === null ? null : (limits?.seconds ?? config.piPromptTimeoutSeconds) * 1000,
        timeoutMessage: 'Run exceeded its time limit',
        onTimeout: () => controller.abort(Error('Run timed out')),
      });
      if (controller.signal.aborted) throw controller.signal.reason;
      if (output.length > outputLimit) throw Error('Response exceeded the output limit');
      completedOutput = output;
      stream.pause();
      this.finish(run.id, 'completed', { output }, stream);
    } catch (error) {
      stream.pause();
      // Do not publish a terminal result while a native tool can still settle an effect receipt.
      if (controller.signal.aborted && operation) await operation.catch(() => undefined);
      partial = completedOutput ?? stream.output;
      const cancelled = this.store.run(run.id).status === 'cancel_requested';
      // Recovery owns an expired run. A late worker must not replace its partial text, error or result.
      const claim = this.active.get(run.id)?.claim;
      if (!claim || !this.store.claims.current(claim)) return;
      const status = this.stopping ? 'interrupted' : cancelled ? 'cancelled' : 'failed';
      const fields = {
        output: partial,
        error: redactText(error instanceof Error ? error.message : 'Execution failed').slice(
          0,
          1000,
        ),
      };
      try {
        this.finish(run.id, status, fields, stream);
      } catch {
        this.store.claims.assertWorker(run.id);
        this.store.runRecovery.observe(run.id, 'unknown');
        this.store.transition(run.id, status, {
          ...fields,
          error: (
            fields.error +
            ' Native context was not published; inspect saved history and effect receipts before repeating work.'
          ).slice(0, 1000),
        });
      }
    } finally {
      clearTimeout(idleTimer);
      stream.discard();
    }
  }
  private finish(
    runId: string,
    status: string,
    fields: { output: string; error?: string },
    stream?: RunOutputBuffer,
  ) {
    this.executor.prepareCheckpoint?.(runId, status);
    this.store.db.transaction(() => {
      this.store.claims.assertWorker(runId);
      stream?.flush(true);
      this.executor.publishCheckpoint?.(runId);
      const watchOutput = this.store.watchAnalysis.finish(runId, status);
      this.store.runRecovery.seal(runId);
      this.store.transition(
        runId,
        status,
        watchOutput === undefined ? fields : { ...fields, output: watchOutput },
      );
    })();
  }
  private cancellationIntent(id: string, reason: string) {
    const run = this.store.run(id);
    this.store.peers.cancelSource(id);
    const peer = this.store.peers.workForRun(id);
    if (peer) this.store.peers.cancelOwner(peer.root_id);
    if (!['queued', 'running', 'cancel_requested'].includes(run.status)) return run;
    this.store.transition(id, run.status === 'queued' ? 'cancelled' : 'cancel_requested', {
      error: reason,
    });
    return this.store.run(id);
  }
  cancel(id: string, reason = 'Stopped by owner') {
    let stoppedHandoffIds: string[] = [];
    const result = this.store.db.transaction(() => {
      stoppedHandoffIds =
        this.store.browserHandoffs?.recordAtomicStopInTransaction(
          `run-stop:${id}:${crypto.randomUUID()}`,
          { kind: 'run', runId: id },
        ) ?? [];
      return this.cancellationIntent(id, reason);
    })();
    this.store.browserHandoffs?.finalizeStoppedHandoffs(stoppedHandoffIds);
    if (result.status === 'cancel_requested') this.active.get(id)?.controller.abort(Error(reason));
    return result;
  }
  stopThread(threadId: string, deviceId: string, input: z.input<typeof chatStopRequestSchema>) {
    let stoppedHandoffIds: string[] = [];
    const id = this.stopRecorded(() => {
      const command = this.store.chatStopCommands.admit(threadId, deviceId, input);
      stoppedHandoffIds = command.created
        ? (this.store.browserHandoffs?.recordAtomicStopInTransaction(
            `chat-stop:${command.receipt.id}`,
            { kind: 'thread', threadId, targetRunIds: input.targets ?? [] },
          ) ?? [])
        : (this.store.browserHandoffs?.replayedStopHandoffIds(
            `chat-stop:${command.receipt.id}`,
          ) ?? []);
      return { value: command.receipt.id, runs: command.created ? command.receipt.runs : [] };
    });
    this.store.browserHandoffs?.finalizeStoppedHandoffs(stoppedHandoffIds);
    return this.store.chatStopCommands.get(id);
  }
  /** An authenticated transport records its exact targets inside the same cancellation transaction. */
  stopRecorded<T>(admit: () => { value: T; runs: readonly { id: string; status: string }[] }) {
    const value = this.store.db.transaction(() => {
      const command = admit();
      for (const run of [...command.runs].sort(
        (a, b) => Number(b.status === 'queued') - Number(a.status === 'queued'),
      ))
        this.cancellationIntent(run.id, 'Stopped by owner');
      return command.value;
    })();
    // Signal workers only after the source receipt and all exact intents are durable.
    this.tick();
    return value;
  }
  stopAgent(agentId: string, revision: number, includeQueued: boolean) {
    const result = this.store.db.transaction(() => {
      const agent = this.store.agent(agentId);
      if (agent.revision !== revision)
        throw new AppError(409, 'Identity changed. Refresh before stopping work.');
      const rows = this.store.db
        .prepare(
          "SELECT id,status FROM app_runs WHERE agent_id=? AND status IN ('queued','running','cancel_requested') ORDER BY rowid",
        )
        .all(agentId) as { id: string; status: string }[];
      const runs = rows
        .filter((run) => includeQueued || run.status !== 'queued')
        .map((run) =>
          run.status === 'cancel_requested'
            ? this.store.run(run.id)
            : this.store.transition(
                run.id,
                run.status === 'queued' ? 'cancelled' : 'cancel_requested',
                { error: 'Stopped by owner' },
              ),
        );
      const stoppedHandoffIds =
        this.store.browserHandoffs?.recordAtomicStopInTransaction(
          `agent-stop:${agentId}:${crypto.randomUUID()}`,
          { kind: 'agent', agentId },
        ) ?? [];
      return { agentId, revision: agent.revision, runs, stoppedHandoffIds };
    })();
    this.store.browserHandoffs?.finalizeStoppedHandoffs(result.stoppedHandoffIds);
    this.tick();
    return { agentId: result.agentId, revision: result.revision, runs: result.runs };
  }
  async steer(id: string, text: string, requestKey: string) {
    this.store.run(id);
    if (!this.executor.steer) throw new AppError(409, 'This run is not accepting guidance');
    const admitted = this.store.admitGuidance(id, text, requestKey);
    if (!admitted.created) return admitted.control;
    try {
      const claim = this.active.get(id)?.claim;
      const deliver = async () => {
        this.store.claims.assertWorker(id);
        await this.executor.steer!(id, text);
        return this.store.finishGuidance(admitted.control.id, 'delivered');
      };
      return await (claim ? withWorkerClaim(claim, deliver) : deliver());
    } catch (error) {
      return this.store.finishGuidance(
        admitted.control.id,
        'interrupted',
        redactText(
          error instanceof Error ? error.message : 'Guidance delivery could not be confirmed',
        ).slice(0, 1000),
      );
    }
  }
  async stop() {
    this.stopping = true;
    this.executor.maintainContext?.(false);
    clearTimeout(this.timer);
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const { controller } of this.active.values())
      controller.abort(Error('Server shutting down'));
    await Promise.allSettled([...this.active.values()].map((v) => v.done));
    await this.executor.dispose();
  }
}
