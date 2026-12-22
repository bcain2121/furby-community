import { AsyncLocalStorage } from 'node:async_hooks';
import type { WorkerWire } from './worker-wire.js';

/** One shared host changes origin around each trusted incoming operation, never at tool registration. */
export class WorkerInvocationContext {
  private readonly active = new AsyncLocalStorage<string>();
  constructor(private readonly wire: Pick<WorkerWire, 'request'>) {}
  run<T>(origin: string, operation: () => T): T {
    if (!/^[a-f0-9-]{36}$/u.test(origin)) throw Error('Invalid parent invocation origin');
    return this.active.run(origin, operation);
  }
  request(method: string, input: unknown, options: Parameters<WorkerWire['request']>[2]) {
    const origin = this.active.getStore();
    if (!origin) return Promise.reject(Error('No parent invocation is active'));
    return this.wire.request(method, { origin, input }, options);
  }
}
