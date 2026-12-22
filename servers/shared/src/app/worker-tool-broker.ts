import { peerRuntimeTools } from './peer-runtime-tools.js';
import { watchAnalysisTools } from './watch-analysis-tools.js';
import crypto from 'node:crypto';
import { z } from 'zod';
import { validateToolArguments } from '@earendil-works/pi-ai';
import { appExecutionTools, type AppExecutionToolServices } from './execution-tools.js';
import { AppExecutionScope } from './execution-scope.js';
import { AppError } from './errors.js';
import {
  currentWorkerClaim,
  withWorkerClaim,
  isUnclaimedWorkerInvocation,
  type WorkerClaim,
} from './work-claims.js';
import { workerToolDeclaration } from '../runtime/worker-tool-proxy.js';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { encodeWorkerFrame, WorkerFrameLimitError } from '../runtime/worker-frame.js';
import { WORKER_WIRE_LIMITS } from '../runtime/worker-wire.js';

const requestSchema = z
  .object({
    jobId: z.uuid(),
    callId: z.string().min(1).max(256),
    tool: z.string().min(1).max(128),
    arguments: z.record(z.string(), z.json()),
  })
  .strict();
export const WORKER_TOOL_BROKER_LIMITS = Object.freeze({
  calls: 32,
  identities: 4096,
  resultBytes: 32 * 1024 * 1024,
});
type Tool = ToolDefinition<any, any, any>;
type Entry = { fingerprint: string; pending?: Promise<unknown> };

/**
 * One parent-owned run's trusted tools, never a second store or a child-supplied identity.
 * Closing admission cancels cooperatively; drain tracks actual handlers through settlement.
 * This alone neither starts an execution host nor supplies native shell/resource containment.
 */
export class AppWorkerToolBroker {
  readonly jobId = crypto.randomUUID();
  readonly declarations;
  private readonly tools = new Map<string, Tool>();
  private readonly seen = new Map<string, Entry>();
  private readonly pending = new Set<Promise<unknown>>();
  private readonly results = new Map<string, Buffer>();
  private resultBytes = 0;
  private readonly stop = new AbortController();
  private readonly scope: AppExecutionScope;
  private readonly claim: WorkerClaim;
  private closed = false;
  private readonly watch: boolean;
  private readonly peer: boolean;
  constructor(private readonly services: AppExecutionToolServices) {
    const claim = currentWorkerClaim();
    if (
      !claim ||
      claim.runId !== services.run.id ||
      claim.threadId !== services.run.threadId ||
      !services.store.claims.current(claim)
    )
      throw Error('A worker tool broker requires the actual current run claim');
    this.claim = { ...claim };
    this.scope = new AppExecutionScope(services.store, services.run, services.current);
    this.peer = !!services.store.peers.workForRun(services.run.id);
    this.watch = !!services.store.watchAnalysis.forRun(services.run.id);
    if (this.peer && this.watch) throw Error('A job cannot borrow another closed scope');
    this.assert();
    const selected = this.peer
      ? peerRuntimeTools(services.store, services.run.id)
      : this.watch
        ? watchAnalysisTools(services.store, services.run.id, () => {
            this.assert();
          })
        : appExecutionTools(services);
    for (const tool of selected) {
      // Native shell spawning needs a job resource adapter; never tunnel it into an uncapped parent.
      if (tool.name === 'bash') continue;
      if (this.tools.has(tool.name)) throw Error('Duplicate trusted tool name');
      this.tools.set(tool.name, tool);
    }
    this.declarations = [...this.tools.values()].map(workerToolDeclaration);
  }
  get stats() {
    return {
      closed: this.closed,
      active: this.pending.size,
      identities: this.seen.size,
      cachedBytes: this.resultBytes,
    };
  }
  private assert() {
    if (this.closed) throw new AppError(409, 'This worker tool broker is closed');
    const active = this.scope.assert();
    if (this.watch) this.services.store.watchAnalysis.assertRun(this.services.run.id);
    if (this.peer) this.services.store.peers.assertRun(this.services.run.id);
    return active;
  }
  private assertCaller() {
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
      throw new AppError(
        403,
        'This worker tool caller does not own the bound run',
        'worker_caller_mismatch',
      );
  }
  /** Native SDK filesystem calls keep the existing exact owner directory decision in the parent. */
  authorize(raw: unknown, signal: AbortSignal): Promise<unknown> {
    this.assertCaller();
    return withWorkerClaim(this.claim, () => {
      const active = this.assert();
      const parsed = requestSchema.safeParse(raw);
      if (!parsed.success || parsed.data.jobId !== this.jobId)
        throw new AppError(400, 'Invalid native tool gate request');
      if (this.pending.size >= WORKER_TOOL_BROKER_LIMITS.calls)
        throw new AppError(429, 'This execution worker reached its tool bridge limit');
      const input = parsed.data;
      const combined = AbortSignal.any([signal, active.signal, this.stop.signal]);
      combined.throwIfAborted();
      const operation = Promise.resolve()
        .then(async () => {
          this.assert();
          combined.throwIfAborted();
          if (this.watch || this.peer)
            return this.tools.has(input.tool)
              ? { block: false }
              : { block: true, reason: 'No reviewed closed-context grant authorizes this tool' };
          const decision = await this.services.store.directoryGate.check(
            this.services.run.id,
            input.callId,
            input.tool,
            input.arguments,
            this.services.workspace,
            combined,
          );
          this.assert();
          combined.throwIfAborted();
          return decision ?? { block: false };
        })
        .finally(() => this.pending.delete(operation));
      this.pending.add(operation);
      return operation;
    });
  }
  request(raw: unknown, signal: AbortSignal): Promise<unknown> {
    this.assertCaller();
    return withWorkerClaim(this.claim, () => {
      const active = this.assert();
      signal.throwIfAborted();
      const parsed = requestSchema.safeParse(raw);
      if (!parsed.success || parsed.data.jobId !== this.jobId)
        throw new AppError(400, 'Invalid worker tool request');
      const input = parsed.data,
        tool = this.tools.get(input.tool);
      if (!tool) throw new AppError(403, 'This tool is not available to this worker job');
      const fingerprint = crypto.createHash('sha256').update(JSON.stringify(input)).digest('hex');
      const prior = this.seen.get(input.callId);
      if (prior) {
        if (prior.fingerprint !== fingerprint)
          throw new AppError(409, 'A native tool-call identity cannot be changed');
        if (prior.pending) return prior.pending;
        const saved = this.results.get(input.callId);
        if (saved) return Promise.resolve(JSON.parse(saved.toString('utf8')));
        throw new AppError(
          409,
          'This tool call already settled. Inspect its saved receipt; it was not repeated.',
        );
      }
      if (
        this.pending.size >= WORKER_TOOL_BROKER_LIMITS.calls ||
        this.seen.size >= WORKER_TOOL_BROKER_LIMITS.identities
      )
        throw new AppError(429, 'This execution worker reached its tool bridge limit');
      const combined = AbortSignal.any([signal, active.signal, this.stop.signal]);
      const entry: Entry = { fingerprint };
      this.seen.set(input.callId, entry);
      const operation = Promise.resolve()
        .then(async () => {
          this.assert();
          combined.throwIfAborted();
          let value: unknown;
          try {
            const args = validateToolArguments(tool, {
              type: 'toolCall',
              id: input.callId,
              name: tool.name,
              arguments: input.arguments,
            });
            // Current trusted app tools are headless and do not consume native callback context or updates.
            // Any future callback-bearing tool must gain an explicit bridge, never a fabricated permission UI.
            value = await tool.execute(input.callId, args, combined, undefined, undefined as any);
          } catch (error) {
            value = {
              isError: true,
              content: [
                {
                  type: 'text',
                  text: (error instanceof Error ? error.message : String(error)).slice(0, 8192),
                },
              ],
              details: {},
            };
          }
          this.assert();
          combined.throwIfAborted();
          const retained = this.remember(input.callId, value);
          this.assert();
          combined.throwIfAborted();
          return retained;
        })
        .finally(() => {
          this.pending.delete(operation);
          delete entry.pending;
        });
      entry.pending = operation;
      this.pending.add(operation);
      return operation;
    });
  }
  private remember(callId: string, value: unknown) {
    const limits = {
      bytes: WORKER_WIRE_LIMITS.frameBytes - 1024,
      depth: WORKER_WIRE_LIMITS.depth - 1,
      structuralTokens: WORKER_WIRE_LIMITS.structuralTokens - 16,
    };
    let bytes: Buffer;
    try {
      bytes = encodeWorkerFrame(value, limits);
    } catch (error) {
      if (!(error instanceof WorkerFrameLimitError)) throw error;
      value = {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'The tool returned more data than the execution worker can receive. Its operation was not repeated. Inspect the saved receipt or request a smaller page.',
          },
        ],
        details: {},
      };
      bytes = encodeWorkerFrame(value, limits);
    }
    while (
      this.results.size &&
      this.resultBytes + bytes.length > WORKER_TOOL_BROKER_LIMITS.resultBytes
    ) {
      const oldest = this.results.keys().next().value!;
      this.resultBytes -= this.results.get(oldest)!.length;
      this.results.delete(oldest);
    }
    this.results.set(callId, bytes);
    this.resultBytes += bytes.length;
    return value;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.results.clear();
    this.resultBytes = 0;
    this.stop.abort(Error('Execution worker tool channel closed'));
  }
  async drain() {
    if (!this.closed) throw Error('Close worker tool admission before draining');
    // Wire.close() discards its request bookkeeping. This separate set retains real effect promises.
    while (this.pending.size) await Promise.allSettled([...this.pending]);
  }
}
