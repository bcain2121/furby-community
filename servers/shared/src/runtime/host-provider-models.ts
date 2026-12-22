import { z } from 'zod';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import {
  NativeProviderModelAccess,
  type ProviderProbeResult,
} from '../app/provider-model-access.js';
import { PROVIDER_LIMITS, providerIdSchema } from '../app/provider-contracts.js';

const provider = z.object({ providerId: providerIdSchema }).strict();
const selected = provider.extend({ model: z.string().min(3).max(300) }).strict();
const probe = selected.extend({ id: z.uuid() }).strict();
type Probe = { fingerprint: string; done: boolean; operation: Promise<ProviderProbeResult> };

/** Actual model callbacks remain in the shared runtime; only public metadata and usage leave it. */
export class HostProviderModels {
  private readonly probes = new Map<string, Probe>();
  constructor(private readonly runtime: () => ModelRuntime) {}
  async request(method: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
    const runtime = this.runtime(),
      access = new NativeProviderModelAccess(runtime);
    if (method === 'provider.catalog') {
      z.object({}).strict().parse(raw);
      return access.catalog(signal);
    }
    if (method === 'provider.refresh') {
      const { providerId } = provider.parse(raw);
      if (!runtime.getProvider(providerId)) return { refreshed: false, missing: true };
      await access.refresh(providerId, signal);
      return { refreshed: true };
    }
    if (method === 'provider.available') {
      const input = selected.parse(raw);
      return access.availablePhysicalModel(input.providerId, input.model, signal);
    }
    if (method === 'provider.probe') {
      const input = probe.parse(raw),
        fingerprint = JSON.stringify([input.providerId, input.model]);
      const prior = this.probes.get(input.id);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw Error('Provider probe identity changed');
        return prior.operation;
      }
      if (this.probes.size >= 16) throw Error('Provider probe receipt limit reached');
      let entry: Probe;
      const operation = Promise.resolve()
        .then(async () => {
          if (!(await access.availablePhysicalModel(input.providerId, input.model, signal)))
            throw Error('An available physical provider model is required');
          signal.throwIfAborted();
          const model = runtime.getPhysicalModel(
            input.providerId,
            input.model.slice(input.providerId.length + 1),
          );
          if (!model) throw Error('Provider model is no longer available');
          const result = await runtime.completeSimple(
            model,
            {
              messages: [{ role: 'user', content: 'Reply only READY.', timestamp: Date.now() }],
            },
            {
              signal,
              maxTokens: PROVIDER_LIMITS.testOutputTokens,
              maxRetries: 0,
              cacheRetention: 'none',
            },
          );
          return {
            ok: ['stop', 'length'].includes(result.stopReason),
            usage: { input: result.usage.input, output: result.usage.output },
          };
        })
        .finally(() => {
          entry.done = true;
        });
      entry = { fingerprint, done: false, operation };
      this.probes.set(input.id, entry);
      return entry.operation;
    }
    if (method === 'provider.probe-settled' || method === 'provider.probe-release') {
      const { id } = z.object({ id: z.uuid() }).strict().parse(raw),
        entry = this.probes.get(id);
      if (!entry) throw Error('Provider probe is not known');
      if (method === 'provider.probe-settled') {
        await entry.operation.catch(() => undefined);
        return { settled: true };
      }
      if (!entry.done) throw Error('Provider probe is still running');
      this.probes.delete(id);
      return { released: true };
    }
    throw Error('Unknown provider model operation');
  }
}
