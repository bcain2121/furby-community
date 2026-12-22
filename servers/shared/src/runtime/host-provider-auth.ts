import { providerLoginLifetime } from './provider-login-lifetime.js';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { AuthPrompt, AuthEvent } from '@earendil-works/pi-ai';
import { hostedAuthRequestSchema } from '../app/provider-auth-operation.js';
import type { WorkerInvocationContext } from './worker-invocation.js';
type Auth = {
  fingerprint: string;
  done: boolean;
  cleanupConfirmed: boolean;
  operation: Promise<{ ok: boolean }>;
};

/** Native SDK login/logout on the actual shared runtime. Credentials never become RPC results. */
export class HostProviderAuth {
  private readonly active = new Map<string, Auth>();
  constructor(
    private readonly runtime: () => ModelRuntime,
    private readonly invocation: () => WorkerInvocationContext,
  ) {}
  async request(method: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
    if (method === 'provider.auth-start') {
      const input = hostedAuthRequestSchema.parse(raw),
        fingerprint = JSON.stringify(input);
      const previous = this.active.get(input.id);
      if (previous) {
        if (previous.fingerprint !== fingerprint) throw Error('Provider auth identity changed');
        return previous.operation;
      }
      if ([...this.active.values()].some((entry) => !entry.done))
        throw Error('A native provider authentication is still settling');
      if (this.active.size >= 16) throw Error('Provider auth operation limit reached');
      let entry: Auth;
      const operation = Promise.resolve()
        .then(async () => {
          const local = new AbortController(),
            combined = AbortSignal.any([signal, local.signal]);
          const notifications = new Set<Promise<unknown>>(),
            prompts = new Set<Promise<unknown>>();
          let notificationFailed = false;
          let lifetime: ReturnType<typeof providerLoginLifetime> | undefined;
          const event = (event: unknown) => {
            const pending = this.invocation().request(
              'provider.auth-event',
              { authId: input.id, event },
              { timeoutMs: 300000, signal: combined },
            );
            notifications.add(pending);
            void pending
              .catch(() => {
                notificationFailed = true;
                local.abort();
              })
              .finally(() => notifications.delete(pending));
          };
          const prompt = async (value: AuthPrompt) => {
            const id = crypto.randomUUID();
            const stepSignal = value.signal ? AbortSignal.any([combined, value.signal]) : combined;
            stepSignal.throwIfAborted();
            const pending = this.invocation().request(
              'provider.auth-prompt',
              {
                authId: input.id,
                prompt: {
                  id,
                  type: value.type,
                  message: value.message,
                  ...(value.type === 'select'
                    ? {
                        options: value.options.map((option) => ({
                          id: option.id,
                          label: option.label,
                        })),
                      }
                    : {}),
                },
              },
              { timeoutMs: 300000, signal: stepSignal },
            );
            prompts.add(pending);
            try {
              return z.string().parse(await pending);
            } finally {
              prompts.delete(pending);
            }
          };
          const notify = (value: AuthEvent) => {
            if (value.type === 'auth_url')
              event({ type: 'link', link: { type: 'auth_url', url: value.url } });
            if (value.type === 'device_code')
              event({
                type: 'link',
                link: {
                  type: 'device_code',
                  url: value.verificationUri,
                  userCode: value.userCode,
                },
              });
          };
          try {
            if (input.operation === 'logout')
              await this.runtime().logout(input.providerId, { signal: combined });
            else {
              const runtime = this.runtime();
              lifetime = providerLoginLifetime(runtime, input.providerId, input.method);
              await runtime.login(
                input.providerId,
                input.method,
                { signal: combined, prompt, notify },
                { getDeviceId: () => input.installationId },
              );
            }
            await Promise.allSettled([...notifications]);
            combined.throwIfAborted();
            return { ok: !notificationFailed };
          } catch {
            return { ok: false };
          } finally {
            local.abort(Error('Provider authentication ended'));
            await Promise.allSettled([...notifications, ...prompts]);
            if (lifetime) entry.cleanupConfirmed = await lifetime.settle();
          }
        })
        .finally(() => {
          entry.done = true;
        });
      entry = { fingerprint, done: false, cleanupConfirmed: true, operation };
      this.active.set(input.id, entry);
      return operation;
    }
    if (method === 'provider.auth-settled' || method === 'provider.auth-release') {
      const { id } = z.object({ id: z.uuid() }).strict().parse(raw),
        entry = this.active.get(id);
      if (!entry) throw Error('Provider authentication is not known');
      if (method === 'provider.auth-settled') {
        await entry.operation.catch(() => undefined);
        if (!entry.cleanupConfirmed)
          throw Error('Native provider login settlement requires host cleanup');
        return { settled: true };
      }
      if (!entry.done) throw Error('Provider authentication is still running');
      this.active.delete(id);
      return { released: true };
    }
    throw Error('Unknown provider authentication operation');
  }
}
