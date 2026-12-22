import { z } from 'zod';
import {
  hostedAuthEventSchema,
  hostedAuthPromptSchema,
  hostedAuthRequestSchema,
  type ProviderAuthOperation,
  type ProviderAuthNotice,
  type ProviderAuthRequest,
} from './provider-auth-operation.js';
import { PROVIDER_LIMITS } from './provider-contracts.js';

type Dependencies = {
  start(
    input: ProviderAuthRequest,
    signal: AbortSignal,
    origin: (value: string) => void,
  ): Promise<unknown>;
  request(method: string, input: unknown, signal: AbortSignal, timeoutMs: number): Promise<unknown>;
  close(): Promise<void>;
};
type Waiting = { id: string; resolve: (value: string) => void; reject: (error: Error) => void };
type Auth = {
  origin?: string;
  closed: boolean;
  stop: AbortController;
  waiting?: Waiting;
  notify: (notice: ProviderAuthNotice) => void;
};

/** Parent-owned protected input only. Exact invocation binding prevents another caller borrowing a prompt. */
export class HostedProviderAuth {
  private readonly active = new Map<string, Auth>();
  private closed = false;
  constructor(private readonly dependencies: Dependencies) {}
  start(
    raw: ProviderAuthRequest,
    notify: (event: ProviderAuthNotice) => void,
  ): ProviderAuthOperation {
    const input = hostedAuthRequestSchema.parse(raw);
    if (this.closed || this.active.has(input.id) || this.active.size >= 1)
      throw Error('Provider sign-in admission ended or reached its limit');
    const auth: Auth = { closed: false, stop: new AbortController(), notify };
    this.active.set(input.id, auth);
    const cancel = () => {
      if (auth.closed) return;
      auth.closed = true;
      const waiting = auth.waiting;
      auth.waiting = undefined;
      waiting?.reject(Error('Provider sign-in ended'));
      auth.stop.abort(Error('Provider sign-in ended'));
    };
    const done = (ok: boolean) => {
      if (auth.closed) return;
      try {
        notify({ type: 'done', ok });
      } catch {
        cancel();
      }
    };
    const result = Promise.resolve()
      .then(() =>
        this.dependencies.start(input, auth.stop.signal, (origin) => {
          auth.origin = origin;
        }),
      )
      .then((raw) => z.object({ ok: z.boolean() }).strict().parse(raw));
    void result.then(
      (value) => done(value.ok),
      () => done(false),
    );
    const settled = (async () => {
      await result.catch(() => undefined);
      try {
        z.object({ settled: z.literal(true) })
          .strict()
          .parse(
            await this.dependencies.request(
              'provider.auth-settled',
              { id: input.id },
              AbortSignal.timeout(2500),
              2500,
            ),
          );
        z.object({ released: z.literal(true) })
          .strict()
          .parse(
            await this.dependencies.request(
              'provider.auth-release',
              { id: input.id },
              AbortSignal.timeout(2500),
              2500,
            ),
          );
      } catch {
        await this.dependencies.close();
      } finally {
        cancel();
        this.active.delete(input.id);
      }
    })();
    void settled.catch(() => {});
    return {
      settled,
      cancel,
      input: async (promptId, value) => {
        const waiting = auth.waiting;
        if (auth.closed || !waiting || waiting.id !== promptId)
          throw Error('Provider sign-in step ended');
        if (
          Buffer.byteLength(value) > PROVIDER_LIMITS.inputBytes ||
          value.includes('\0') ||
          value.trimStart().startsWith('!')
        )
          throw Error('Provider input must be a bounded literal');
        auth.waiting = undefined;
        waiting.resolve(value);
      },
    };
  }
  async callback(
    method: string,
    raw: unknown,
    origin: string,
    signal: AbortSignal,
  ): Promise<unknown> {
    const packet =
      method === 'provider.auth-prompt'
        ? hostedAuthPromptSchema.parse(raw)
        : hostedAuthEventSchema.parse(raw);
    const auth = this.active.get(packet.authId);
    if (!auth || auth.closed || auth.origin !== origin)
      throw Error('Provider sign-in caller ended or changed');
    signal.throwIfAborted();
    if ('event' in packet) {
      auth.notify(packet.event);
      return { accepted: true };
    }
    if (auth.waiting) throw Error('A provider input step is already pending');
    let resolve!: (value: string) => void, reject!: (error: Error) => void;
    const pending = new Promise<string>((done, fail) => {
      resolve = done;
      reject = fail;
    });
    const waiting = { id: packet.prompt.id, resolve, reject };
    const abort = () => {
      if (auth.waiting === waiting) {
        auth.waiting = undefined;
        if (!auth.closed) {
          try {
            auth.notify({ type: 'prompt-ended', id: waiting.id });
          } catch {}
        }
      }
      reject(Error('Provider input step ended'));
    };
    auth.waiting = waiting;
    signal.addEventListener('abort', abort, { once: true });
    try {
      auth.notify({ type: 'prompt', prompt: packet.prompt });
      return await pending;
    } finally {
      signal.removeEventListener('abort', abort);
      if (auth.waiting === waiting) auth.waiting = undefined;
    }
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    for (const auth of this.active.values()) {
      if (!auth.closed) {
        try {
          auth.notify({ type: 'done', ok: false });
        } catch {}
        auth.closed = true;
      }
      const waiting = auth.waiting;
      auth.waiting = undefined;
      waiting?.reject(Error('Provider sign-in host closed'));
      auth.stop.abort(Error('Provider sign-in host closed'));
    }
  }
}
