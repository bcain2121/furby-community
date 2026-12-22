import {
  createBashToolDefinition,
  createLocalBashOperations,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import type { AppStore } from './store.js';
import { ENVIRONMENT_LIMITS } from './environment-contracts.js';

/** Scrub selected literal keys before Pi's streaming collector, truncation file and native session persistence. */
export class ServiceKeyRedactor {
  private pending = Buffer.alloc(0);
  private readonly patterns: Buffer[];
  private readonly keep: number;
  constructor(
    values: string[],
    private readonly output: (data: Buffer) => void,
  ) {
    this.patterns = [
      ...new Set(
        values.flatMap((value) => [
          value,
          encodeURIComponent(value),
          Buffer.from(value).toString('base64'),
        ]),
      ),
    ]
      .filter(Boolean)
      .map((value) => Buffer.from(value))
      .sort((a, b) => b.length - a.length);
    this.keep = Math.max(0, ...this.patterns.map((value) => value.length - 1));
  }
  push(data: Buffer) {
    this.pending = Buffer.concat([this.pending, data]);
    this.flush(false);
  }
  end() {
    this.flush(true);
  }
  private flush(final: boolean) {
    const end = final ? this.pending.length : Math.max(0, this.pending.length - this.keep);
    let cursor = 0;
    while (cursor < end) {
      let index = -1;
      let match: Buffer | undefined;
      for (const pattern of this.patterns) {
        const found = this.pending.indexOf(pattern, cursor);
        if (found >= 0 && (index < 0 || found < index)) {
          index = found;
          match = pattern;
        }
      }
      if (index < 0 || index >= end) break;
      if (index > cursor) this.output(this.pending.subarray(cursor, index));
      this.output(Buffer.from('[protected service key]'));
      cursor = index + match!.length;
    }
    if (cursor < end) {
      this.output(this.pending.subarray(cursor, end));
      cursor = end;
    }
    this.pending = this.pending.subarray(cursor);
  }
}

const selection = z.array(z.uuid()).max(ENVIRONMENT_LIMITS.selectedKeys).default([]);
/** Keeps Pi's native bash semantics and directory gate. Explicit key IDs affect only this one child process. */
export function environmentShell(
  store: AppStore,
  runId: string,
  cwd: string,
): ToolDefinition<any, any, any> {
  const base = createBashToolDefinition(cwd);
  const { renderCall, renderResult, ...definition } = base;
  const properties = (base.parameters as any).properties;
  return {
    ...definition,
    description:
      base.description +
      ' Optional environmentKeys selects saved main-Companion service-key IDs for this command only. Use $VARIABLE_NAME in the command; values never need to enter arguments or chat. This does not bypass directory approvals or external-action review.',
    parameters: {
      ...base.parameters,
      properties: { ...properties, environmentKeys: z.toJSONSchema(selection, { io: 'input' }) },
    } as any,
    execute: async (callId: string, args: any, signal: any, onUpdate: any, ctx: any) => {
      const ids = selection.parse(args.environmentKeys);
      if (!ids.length) return base.execute(callId, args, signal, onUpdate, ctx);
      const secrets = store.environment.forShell(runId, ids);
      const local = createLocalBashOperations();
      const revoked = new AbortController();
      const unchanged = () => {
        const current = store.environment.forShell(runId, ids);
        return JSON.stringify(current) === JSON.stringify(secrets);
      };
      let changed = false;
      const timer = setInterval(() => {
        try {
          if (unchanged()) return;
        } catch {}
        changed = true;
        revoked.abort();
      }, 250);
      timer.unref();
      try {
        const tool = createBashToolDefinition(cwd, {
          operations: {
            exec: async (command, working, options) => {
              if (!unchanged()) throw Error('Selected service-key access changed before dispatch');
              const redactor = new ServiceKeyRedactor(Object.values(secrets), options.onData);
              try {
                return await local.exec(command, working, {
                  ...options,
                  env: { ...options.env, ...secrets },
                  signal: options.signal
                    ? AbortSignal.any([options.signal, revoked.signal])
                    : revoked.signal,
                  onData: (data) => redactor.push(data),
                });
              } finally {
                redactor.end();
              }
            },
          },
        });
        const result = await tool.execute(
          callId,
          { command: args.command, timeout: args.timeout },
          signal,
          onUpdate,
          ctx,
        );
        if (changed)
          throw Error(
            'Selected service-key access changed during execution. The command was interrupted; check its actual result before retrying an external effect.',
          );
        return result;
      } finally {
        clearInterval(timer);
      }
    },
  };
}
