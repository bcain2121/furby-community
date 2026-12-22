import type {
  ProviderAuthRequest,
  ProviderAuthOperation,
  ProviderAuthNotice,
} from './provider-auth-operation.js';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { z } from 'zod';
import { AppError } from './errors.js';
import { providerSchema, providerCatalogSchema } from './provider-contracts.js';

export type ProviderCatalog = z.infer<typeof providerCatalogSchema>;
export type ProviderProbeResult = { ok: boolean; usage: { input: number; output: number } };
export type ProviderProbeOperation = {
  result: Promise<ProviderProbeResult>;
  /** Actual remote handler settlement/cache release or confirmed host cleanup, not caller cancellation. */
  settled: Promise<void>;
  cancel(): void;
};
/** Data-focused administration; this is deliberately not a fabricated SDK ModelRuntime. */
export interface ProviderModelAccess {
  catalog(signal: AbortSignal): Promise<ProviderCatalog>;
  refresh(providerId: string, signal: AbortSignal): Promise<void>;
  availablePhysicalModel(providerId: string, model: string, signal: AbortSignal): Promise<boolean>;
  startProbe?(id: string, providerId: string, model: string): ProviderProbeOperation;
  startAuth?(
    input: ProviderAuthRequest,
    notify: (event: ProviderAuthNotice) => void,
  ): ProviderAuthOperation;
}

/** Existing in-process metadata behavior. Tests still use their separately bounded native worker. */
export class NativeProviderModelAccess implements ProviderModelAccess {
  constructor(private readonly runtime: ModelRuntime) {}
  async catalog(signal: AbortSignal) {
    const credentials = await this.runtime.listCredentials({ signal });
    const types = new Map(credentials.map((item) => [item.providerId, item.type]));
    const providers = this.runtime
      .getProviders()
      .filter((provider) => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/u.test(provider.id))
      .map((provider) => {
        const status = this.runtime.getProviderAuthStatus(provider.id);
        return providerSchema.parse({
          id: provider.id,
          name: provider.name.slice(0, 200),
          configured: status.configured,
          source: status.source ?? null,
          storedType: types.get(provider.id) ?? null,
          methods: [
            ...(provider.auth.apiKey?.login ? ['api_key'] : []),
            ...(provider.auth.oauth?.login ? ['oauth'] : []),
          ],
          chatModels: this.runtime.getModels(provider.id).length,
        });
      });
    if (providers.length > 1024)
      throw new AppError(503, 'Provider catalog exceeds the supported limit');
    signal.throwIfAborted();
    return { providers, checkedAt: new Date().toISOString() };
  }
  async refresh(providerId: string, signal: AbortSignal) {
    if (!this.runtime.getProvider(providerId)) throw new AppError(404, 'Provider was not found');
    const result = await this.runtime.refresh({
      providers: [providerId],
      allowNetwork: false,
      signal,
    });
    if (result.aborted || result.errors.size) throw Error('Provider refresh unavailable');
    signal.throwIfAborted();
  }
  async availablePhysicalModel(providerId: string, canonical: string, signal: AbortSignal) {
    const available = await this.runtime.getAvailable(providerId, { signal });
    signal.throwIfAborted();
    return available.some(
      (model) =>
        model.provider + '/' + model.id === canonical &&
        !!this.runtime.getPhysicalModel(model.provider, model.id),
    );
  }
}
export function providerModelAccess(
  runtime: ModelRuntime | ProviderModelAccess,
): ProviderModelAccess {
  return 'catalog' in runtime ? runtime : new NativeProviderModelAccess(runtime);
}
