import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WorkerWire, type WorkerWireOptions } from './worker-wire.js';
import { workerNodeArgs } from './worker-module.js';
import {
  cleanupOwnedProcessGroup,
  signalOwnedChild,
  supportsProcessGroups,
} from '../platform/child-process.js';

type CloseReason = Parameters<NonNullable<WorkerWireOptions['closed']>>[0];
export type WorkerProcessExit = { code: number | null; signal: NodeJS.Signals | null };
export type WorkerProcessOptions = {
  entry: string;
  cwd: string;
  /** Explicit caller-selected environment; never merged with the server's credentials/environment. */
  environment: NodeJS.ProcessEnv;
  heapMb?: number;
  request: WorkerWireOptions['request'];
  /** Close parent admission and await actual effect handlers, independently of channel bookkeeping. */
  closed?: (reason: CloseReason) => void | Promise<void>;
};

/**
 * Pinned Node, bounded wire, parent deadlines and owned process/stdio lifetime.
 * Old-space is not a native-memory limit; OS resource enforcement remains the host adapter's job.
 * The native session owner must emit/await session_shutdown before normal transport teardown.
 */
export class WorkerProcess {
  readonly exited: Promise<WorkerProcessExit>;
  private readonly child;
  private readonly wire: WorkerWire;
  private readonly admissionClosed: WorkerProcessOptions['closed'];
  private stopping?: Promise<void>;
  private closeReason?: CloseReason;
  private stderrBytes = 0;
  constructor(options: WorkerProcessOptions) {
    const heap = options.heapMb ?? 256;
    if (!Number.isInteger(heap) || heap < 64 || heap > 4096)
      throw Error('Use an execution-worker old-space limit from 64 through 4096 MiB');
    if (
      !path.isAbsolute(options.entry) ||
      !fs.statSync(options.entry).isFile() ||
      !path.isAbsolute(options.cwd) ||
      !fs.statSync(options.cwd).isDirectory()
    )
      throw Error('Use explicit execution-worker code and working-directory paths');
    for (const name of Object.keys(options.environment))
      if (/^(?:NODE_OPTIONS|NODE_PATH|LD_PRELOAD|LD_LIBRARY_PATH|DYLD_.*)$/u.test(name))
        throw Error('Execution-worker startup injection variables are unavailable');
    this.admissionClosed = options.closed;
    this.child = spawn(
      process.execPath,
      [...workerNodeArgs(options.entry, ['--max-old-space-size=' + heap]), options.entry],
      {
        cwd: options.cwd,
        detached: supportsProcessGroups(),
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...options.environment },
      },
    );
    const child = this.child;
    this.exited = new Promise((resolve) => {
      child.once('exit', (code, signal) => resolve({ code, signal }));
      child.once('error', () => resolve({ code: null, signal: null }));
    });
    // Drain without retaining or echoing raw SDK/provider/extension stderr or credential-bearing errors.
    child.stderr!.on('data', (chunk: Buffer) => {
      this.stderrBytes = Math.min(Number.MAX_SAFE_INTEGER, this.stderrBytes + chunk.length);
    });
    this.wire = new WorkerWire(child.stdout!, child.stdin!, {
      request: options.request,
      closed: (reason) => {
        void this.close(reason).catch(() => {});
      },
    });
    child.once('error', () => {
      void this.close('io').catch(() => {});
    });
    child.once('exit', (code) => {
      void this.close(code === 0 ? 'closed' : 'io').catch(() => {});
    });
  }
  get stats() {
    return {
      pid: this.child.pid,
      reason: this.closeReason,
      stderrBytes: this.stderrBytes,
      ...this.wire.stats,
    };
  }
  request(method: string, input: unknown, options: Parameters<WorkerWire['request']>[2]) {
    return this.wire.request(method, input, options);
  }
  close(reason: CloseReason = 'closed'): Promise<void> {
    if (this.stopping) return this.stopping;
    let resolve!: () => void, reject!: (error: Error) => void;
    const stopping = new Promise<void>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    this.stopping = stopping;
    this.closeReason = reason;
    this.wire.close(reason);
    this.child.stderr?.destroy();
    const settling = Promise.resolve().then(() => this.admissionClosed?.(reason));
    const processCleanup = (async () => {
      signalOwnedChild(this.child, 'SIGKILL', supportsProcessGroups());
      await this.exited;
      await cleanupOwnedProcessGroup(this.child, 0);
    })();
    void Promise.allSettled([settling, processCleanup]).then((results) => {
      if (results.some((result) => result.status === 'rejected'))
        reject(
          Error('Execution-worker cleanup or parent effect settlement did not finish cleanly'),
        );
      else resolve();
    });
    return stopping;
  }
}
