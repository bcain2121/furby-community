import crypto from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import { jsonWithinStructureLimits } from './json-structure.js';
import { encodeWorkerFrame, WorkerFrameLimitError } from './worker-frame.js';

export const WORKER_WIRE_LIMITS = Object.freeze({
  frameBytes: 16 * 1024 * 1024,
  queuedBytes: 32 * 1024 * 1024,
  incomingBytes: 64 * 1024 * 1024,
  calls: 32,
  deadlineMs: 60 * 60 * 1000,
  abortGraceMs: 2000,
  depth: 128,
  structuralTokens: 250000,
});
const id = z.uuid();
const frameSchema = z.union([
  z
    .object({
      kind: z.literal('request'),
      id,
      method: z.string().regex(/^[a-z][a-z0-9_.-]{0,63}$/u),
      input: z.unknown(),
    })
    .strict(),
  z.object({ kind: z.literal('result'), id, ok: z.literal(true), value: z.unknown() }).strict(),
  z.object({ kind: z.literal('result'), id, ok: z.literal(false) }).strict(),
  z.object({ kind: z.literal('cancel'), id }).strict(),
]);
type Frame = z.infer<typeof frameSchema>;
type CloseReason = 'closed' | 'protocol' | 'overflow' | 'deadline' | 'cancel-timeout' | 'io';
type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  cancelled: boolean;
  signal?: AbortSignal;
  abort?: () => void;
};
type Queued = { bytes: Buffer; resolve: () => void; reject: (error: Error) => void };
export type WorkerWireOptions = {
  request: (method: string, input: unknown, signal: AbortSignal) => Promise<unknown>;
  closed?: (reason: CloseReason) => void | Promise<void>;
  frameBytes?: number;
  queuedBytes?: number;
  incomingBytes?: number;
  calls?: number;
  abortGraceMs?: number;
};
export class WorkerWireError extends Error {
  constructor(readonly code: CloseReason | 'request-failed' | 'cancelled') {
    super('Execution worker channel: ' + code);
    this.name = 'WorkerWireError';
  }
}

/**
 * Bounded, strict UTF-8 JSONL in both directions. Treat every request as untrusted input: callers
 * must dispatch explicit methods and recheck the real job, claim and grants. No retry is performed.
 * A wire does not start a process, confer effect authority or supply OS resource containment.
 */
export class WorkerWire {
  private readonly pending = new Map<string, Pending>();
  private readonly incoming = new Map<string, { abort: AbortController; bytes: number }>();
  private readonly queue: Queued[] = [];
  private queued = 0;
  private receiving = 0;
  private writing = false;
  private partial = Buffer.alloc(0);
  private used = 0;
  private reason?: CloseReason;
  private readonly limits;
  constructor(
    private readonly input: Readable,
    private readonly output: Writable,
    private readonly options: WorkerWireOptions,
  ) {
    this.limits = {
      frameBytes: options.frameBytes ?? WORKER_WIRE_LIMITS.frameBytes,
      queuedBytes: options.queuedBytes ?? WORKER_WIRE_LIMITS.queuedBytes,
      incomingBytes: options.incomingBytes ?? WORKER_WIRE_LIMITS.incomingBytes,
      calls: options.calls ?? WORKER_WIRE_LIMITS.calls,
      abortGraceMs: options.abortGraceMs ?? WORKER_WIRE_LIMITS.abortGraceMs,
    };
    for (const [key, value] of Object.entries(this.limits))
      if (
        !Number.isSafeInteger(value) ||
        value < (key === 'abortGraceMs' ? 0 : 1) ||
        value > (key === 'abortGraceMs' ? 5000 : key === 'calls' ? 64 : 64 * 1024 * 1024)
      )
        throw Error('Use bounded execution-worker wire limits');
    if (
      this.limits.frameBytes > WORKER_WIRE_LIMITS.frameBytes ||
      this.limits.queuedBytes < this.limits.frameBytes ||
      this.limits.incomingBytes < this.limits.frameBytes
    )
      throw Error('Use consistent execution-worker wire limits');
    input.on('data', this.read);
    input.on('end', this.end);
    input.on('close', this.end);
    input.on('error', this.io);
    output.on('error', this.io);
    output.on('close', this.io);
  }
  get stats() {
    return {
      closed: !!this.reason,
      pending: this.pending.size,
      incoming: this.incoming.size,
      queuedBytes: this.queued,
      incomingBytes: this.receiving,
      partialBytes: this.used,
    };
  }
  private readonly io = () => this.close('io');
  private readonly end = () => this.close(this.used ? 'protocol' : 'closed');
  private readonly read = (chunk: Buffer | string) => {
    if (this.reason) return;
    if (!Buffer.isBuffer(chunk)) {
      this.close('protocol');
      return;
    }
    let start = 0;
    while (!this.reason && start < chunk.length) {
      const end = chunk.indexOf(10, start);
      const stop = end < 0 ? chunk.length : end;
      const length = stop - start;
      if (this.used + length > this.limits.frameBytes) {
        this.close('overflow');
        return;
      }
      if (this.partial.length < this.used + length) {
        const next = Buffer.allocUnsafe(
          Math.min(
            this.limits.frameBytes,
            Math.max(1024, this.partial.length * 2, this.used + length),
          ),
        );
        this.partial.copy(next, 0, 0, this.used);
        this.partial = next;
      }
      chunk.copy(this.partial, this.used, start, stop);
      this.used += length;
      if (end < 0) return;
      try {
        const bytes = this.used;
        if (!jsonWithinStructureLimits(this.partial.subarray(0, bytes), WORKER_WIRE_LIMITS)) {
          this.close('overflow');
          return;
        }
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(
          this.partial.subarray(0, bytes),
        );
        const frame = frameSchema.parse(JSON.parse(decoded));
        this.used = 0;
        this.accept(frame, bytes);
      } catch {
        this.close('protocol');
        return;
      }
      start = end + 1;
    }
  };
  private accept(frame: Frame, bytes: number) {
    if (frame.kind === 'result') {
      const pending = this.pending.get(frame.id);
      if (!pending) {
        this.close('protocol');
        return;
      }
      this.pending.delete(frame.id);
      clearTimeout(pending.timer);
      if (pending.abort) pending.signal?.removeEventListener('abort', pending.abort);
      if (!pending.cancelled) {
        if (frame.ok) pending.resolve(frame.value);
        else pending.reject(new WorkerWireError('request-failed'));
      }
      return;
    }
    if (frame.kind === 'cancel') {
      this.incoming.get(frame.id)?.abort.abort();
      return;
    }
    if (
      this.incoming.has(frame.id) ||
      this.incoming.size >= this.limits.calls ||
      this.receiving + bytes > this.limits.incomingBytes
    ) {
      this.close('overflow');
      return;
    }
    const abort = new AbortController();
    this.incoming.set(frame.id, { abort, bytes });
    this.receiving += bytes;
    void Promise.resolve()
      .then(() => {
        if (this.reason || abort.signal.aborted) throw new WorkerWireError('cancelled');
        return this.options.request(frame.method, frame.input, abort.signal);
      })
      .then(
        (value) => this.send({ kind: 'result', id: frame.id, ok: true, value }),
        () => this.send({ kind: 'result', id: frame.id, ok: false }),
      )
      .catch(() => {})
      .finally(() => {
        if (this.incoming.delete(frame.id)) this.receiving -= bytes;
      });
  }
  private send(frame: Frame): Promise<void> {
    if (this.reason) return Promise.reject(new WorkerWireError(this.reason));
    let bytes: Buffer;
    try {
      bytes = encodeWorkerFrame(frame, {
        bytes: this.limits.frameBytes,
        depth: WORKER_WIRE_LIMITS.depth,
        structuralTokens: WORKER_WIRE_LIMITS.structuralTokens,
      });
    } catch (error) {
      const reason = error instanceof WorkerFrameLimitError ? 'overflow' : 'protocol';
      this.close(reason);
      return Promise.reject(new WorkerWireError(reason));
    }
    if (
      bytes.length - 1 > this.limits.frameBytes ||
      this.queued + bytes.length > this.limits.queuedBytes
    ) {
      this.close('overflow');
      return Promise.reject(new WorkerWireError('overflow'));
    }
    const ready = new Promise<void>((resolve, reject) => {
      this.queue.push({ bytes, resolve, reject });
      this.queued += bytes.length;
    });
    this.pump();
    return ready;
  }
  private pump() {
    if (this.writing || this.reason || !this.queue.length) return;
    const item = this.queue[0];
    this.writing = true;
    // One write at a time: retain accounting until its callback, including Writable's buffer.
    try {
      this.output.write(item.bytes, (error) => {
        if (this.reason) return;
        if (error) {
          this.close('io');
          return;
        }
        this.queue.shift();
        this.queued -= item.bytes.length;
        this.writing = false;
        item.resolve();
        this.pump();
      });
    } catch {
      this.close('io');
    }
  }
  async request(
    method: string,
    input: unknown,
    options: { timeoutMs: number; signal?: AbortSignal },
  ) {
    if (this.reason) throw new WorkerWireError(this.reason);
    if (
      !Number.isSafeInteger(options.timeoutMs) ||
      options.timeoutMs < 1 ||
      options.timeoutMs > WORKER_WIRE_LIMITS.deadlineMs
    )
      throw Error('Use a bounded execution-worker request deadline');
    if (options.signal?.aborted) throw new WorkerWireError('cancelled');
    if (this.pending.size >= this.limits.calls) throw new WorkerWireError('overflow');
    const requestId = crypto.randomUUID();
    // Validate the envelope before it reaches the other endpoint.
    const frame = frameSchema.parse({ kind: 'request', id: requestId, method, input });
    const response = new Promise<unknown>((resolve, reject) => {
      const pending: Pending = {
        resolve,
        reject,
        cancelled: false,
        signal: options.signal,
        timer: setTimeout(() => this.close('deadline'), options.timeoutMs),
      };
      pending.abort = () => {
        if (pending.cancelled || !this.pending.has(requestId)) return;
        pending.cancelled = true;
        pending.reject(new WorkerWireError('cancelled'));
        clearTimeout(pending.timer);
        pending.timer = setTimeout(() => this.close('cancel-timeout'), this.limits.abortGraceMs);
        // Retain the call until its actual handler finishes, or close the host after the grace.
        void this.send({ kind: 'cancel', id: requestId }).catch(() => {});
      };
      this.pending.set(requestId, pending);
      options.signal?.addEventListener('abort', pending.abort, { once: true });
    });
    void this.send(frame).catch(() => {});
    return response;
  }
  close(reason: CloseReason = 'closed') {
    if (this.reason) return;
    this.reason = reason;
    const error = new WorkerWireError(reason);
    this.input.off('data', this.read);
    this.input.off('end', this.end);
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      if (pending.abort) pending.signal?.removeEventListener('abort', pending.abort);
      pending.reject(error);
    }
    this.pending.clear();
    for (const incoming of this.incoming.values()) incoming.abort.abort();
    this.incoming.clear();
    this.receiving = 0;
    for (const queued of this.queue) queued.reject(error);
    this.queue.length = 0;
    this.queued = 0;
    this.used = 0;
    this.partial = Buffer.alloc(0);
    this.input.destroy();
    this.output.destroy();
    try {
      void Promise.resolve(this.options.closed?.(reason)).catch(() => {});
    } catch {
      /* A lifecycle callback cannot escape into HTTP. */
    }
  }
}
