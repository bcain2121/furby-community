import { AsyncLocalStorage } from 'node:async_hooks';
import type { Extension, ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { WorkerInvocationContext } from './worker-invocation.js';

type Job = { id: string; sequence: number; timeoutMs: number; signal: AbortSignal };

/** Phase authority is acknowledged in the parent before invoking any owner callback. */
export class WorkerExecutionPhases {
  private readonly current = new AsyncLocalStorage<Job>();
  private readonly jobs = new Map<string, Job>();
  constructor(private readonly invocation: WorkerInvocationContext) {}
  async job<T>(
    id: string,
    timeoutMs: number,
    signal: AbortSignal,
    operation: () => T,
  ): Promise<Awaited<T>> {
    if (this.jobs.has(id)) throw Error('This execution phase job is already active');
    const job = { id, sequence: 0, timeoutMs, signal };
    this.jobs.set(id, job);
    try {
      return await this.current.run(job, operation);
    } finally {
      this.jobs.delete(id);
    }
  }
  forJob<T>(id: string, operation: () => T): T {
    const job = this.jobs.get(id);
    if (!job) throw Error('This execution phase job ended');
    return this.current.run(job, operation);
  }
  private request(input: Record<string, unknown>) {
    const job = this.current.getStore();
    if (!job) return Promise.resolve();
    job.signal.throwIfAborted();
    return this.invocation.request(
      'job.phase',
      { ...input, jobId: job.id },
      { timeoutMs: job.timeoutMs, signal: job.signal },
    );
  }
  lifecycle(phase: 'bind' | 'running' | 'shutdown' | 'finished') {
    return this.request({ kind: 'lifecycle', phase });
  }
  async operation<T>(
    phase: 'hook' | 'tool' | 'model',
    operation: () => T | Promise<T>,
  ): Promise<T> {
    const job = this.current.getStore();
    if (!job) return operation();
    const sequence = ++job.sequence;
    await this.request({ kind: 'begin', sequence, phase });
    try {
      return await operation();
    } finally {
      await this.request({ kind: 'finish', sequence });
    }
  }
  extensions(extensions: Extension[], paths: readonly string[]) {
    const owned = new Set(paths);
    for (const extension of extensions) {
      if (!owned.has(extension.path) && !owned.has(extension.resolvedPath)) continue;
      // SDK 1.5 snapshots handlers with slice(). Keep original registrations in the live arrays,
      // so on() unsubscribe and hooks registered after binding retain their native identities.
      const handlers = extension.handlers;
      const arrays = new WeakMap<object, any[]>(),
        proxies = new WeakMap<any[], any[]>();
      const wrap = (list: any[]) => {
        const raw = arrays.get(list) ?? list;
        let proxy = proxies.get(raw);
        if (!proxy) {
          proxy = new Proxy(raw, {
            get: (array, property, receiver) =>
              property === 'slice'
                ? (start?: number, end?: number) =>
                    array.slice(start, end).map(
                      (handler) =>
                        (...args: unknown[]) =>
                          this.operation('hook', () => handler(...args)),
                    )
                : Reflect.get(array, property, receiver),
          });
          arrays.set(proxy, raw);
          proxies.set(raw, proxy);
        }
        return proxy;
      };
      extension.handlers = new Proxy(handlers, {
        get: (target, key) => {
          if (key === 'get')
            return (event: string) => {
              const list = target.get(event);
              return list ? wrap(list) : list;
            };
          if (key === 'set')
            return (event: string, list: any[]) => target.set(event, arrays.get(list) ?? list);
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const tools = extension.tools,
        guarded = new WeakSet<object>();
      const guardTool = (tool: any) => {
        if (guarded.has(tool.definition)) return tool;
        guarded.add(tool.definition);
        const execute = tool.definition.execute;
        tool.definition.execute = (...args: unknown[]) =>
          this.operation('tool', () => execute.apply(tool.definition, args));
        return tool;
      };
      for (const tool of tools.values()) guardTool(tool);
      extension.tools = new Proxy(tools, {
        get: (target, key) => {
          if (key === 'set') return (name: string, tool: any) => target.set(name, guardTool(tool));
          const value = Reflect.get(target, key, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      for (const name of ['commands', 'shortcuts'] as const) {
        const callbacks = extension[name];
        const guard = (entry: any) => {
          if (guarded.has(entry)) return entry;
          guarded.add(entry);
          const handler = entry.handler;
          entry.handler = (...args: unknown[]) =>
            this.operation('hook', () => handler.apply(entry, args));
          return entry;
        };
        for (const entry of callbacks.values()) guard(entry);
        extension[name] = new Proxy(callbacks, {
          get: (target, key) => {
            if (key === 'set') return (id: any, entry: any) => target.set(id, guard(entry));
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }) as any;
      }
    }
  }
  modelRuntime(runtime: ModelRuntime): ModelRuntime {
    return new Proxy(runtime, {
      get: (target, key) => {
        if (
          [
            'resolveModel',
            'complete',
            'completeSimple',
            'fetchDeferred',
            'cancelDeferred',
            'generateImages',
            'classify',
          ].includes(String(key))
        )
          return (...args: any[]) => this.operation('model', () => (target as any)[key](...args));
        if (['stream', 'streamSimple', 'streamDeferred'].includes(String(key)))
          return (model: any, ...args: any[]) => {
            const output = createAssistantMessageEventStream();
            let terminal: any;
            void this.operation('model', async () => {
              for await (const event of (target as any)[key](model, ...args)) {
                if (event.type === 'done' || event.type === 'error') terminal = event;
                else output.push(event);
              }
              if (!terminal) throw Error('The model stream ended without a terminal event');
            }).then(
              () => {
                output.push(terminal);
                output.end();
              },
              () => {
                const error: AssistantMessage = {
                  role: 'assistant',
                  content: [],
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                  stopReason: 'error',
                  errorMessage: 'The isolated model operation did not finish',
                  timestamp: Date.now(),
                };
                output.push({ type: 'error', reason: 'error', error });
                output.end();
              },
            );
            return output;
          };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
}
