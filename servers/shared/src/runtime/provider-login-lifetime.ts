import type { ModelRuntime } from '@earendil-works/pi-coding-agent';

/**
 * The SDK races login against cancellation. Observe the actual selected provider callback as well,
 * without replacing the SDK runtime, credential store or login implementation. If provider
 * recomposition bypasses this hook, settlement must instead be proved by stopping the host.
 */
export function providerLoginLifetime(
  runtime: ModelRuntime,
  providerId: string,
  method: 'api_key' | 'oauth',
) {
  const auth = runtime.getProvider(providerId)?.auth[method === 'api_key' ? 'apiKey' : 'oauth'];
  const original = auth?.login;
  if (!auth || !original) throw Error('Native sign-in method is unavailable');
  const descriptor = Object.getOwnPropertyDescriptor(auth, 'login');
  if (descriptor && !('value' in descriptor))
    throw Error('Native sign-in callback cannot be observed');
  const active = new Set<Promise<unknown>>();
  let closed = false,
    entered = 0;
  const wrapped = function (this: unknown, ...args: unknown[]) {
    if (closed || entered >= 16)
      throw Error('Native sign-in callback lifetime ended or exceeded its limit');
    entered++;
    let pending: Promise<unknown>;
    try {
      pending = Promise.resolve(Reflect.apply(original, this, args));
    } catch (error) {
      pending = Promise.reject(error);
    }
    active.add(pending);
    void pending.then(
      () => active.delete(pending),
      () => active.delete(pending),
    );
    return pending;
  };
  if (!Reflect.set(auth, 'login', wrapped) || auth.login !== wrapped)
    throw Error('Native sign-in callback cannot be observed');
  return {
    async settle() {
      closed = true;
      while (active.size) await Promise.allSettled([...active]);
      let restored = true;
      try {
        if (auth.login === wrapped) {
          if (descriptor) Object.defineProperty(auth, 'login', descriptor);
          else if (!Reflect.deleteProperty(auth, 'login')) restored = false;
        }
      } catch {
        restored = false;
      }
      return entered > 0 && restored;
    },
  };
}
