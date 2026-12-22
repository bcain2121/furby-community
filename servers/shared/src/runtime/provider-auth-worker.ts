import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { AuthEvent, AuthPrompt } from '@earendil-works/pi-ai';
import crypto from 'node:crypto';

/** Native provider auth only: no AgentSession, model request, resources, extensions or MCP. */
export async function runProviderAuthWorker(extend?: (runtime: ModelRuntime) => void) {
  const abort = new AbortController();
  let started = false;
  let waiting:
    { id: string; resolve: (value: string) => void; reject: (error: Error) => void } | undefined;
  const send = (value: unknown) => {
    if (process.connected) process.send?.(value);
  };
  const done = (ok: boolean, usage?: { input: number; output: number }) =>
    new Promise<void>((resolve) => {
      if (process.connected)
        process.send?.({ type: 'done', ok, ...(usage ? { usage } : {}) }, () => resolve());
      else resolve();
    });
  const emergency = () => {
    abort.abort();
    waiting?.reject(new Error('Cancelled'));
    setTimeout(() => process.exit(0), 1000).unref();
  };
  process.once('SIGTERM', emergency);
  process.once('disconnect', emergency);
  const timer = setTimeout(emergency, 360_000);
  timer.unref();
  const prompt = (value: AuthPrompt) =>
    new Promise<string>((resolve, reject) => {
      if (abort.signal.aborted || value.signal?.aborted) {
        reject(new Error('Cancelled'));
        return;
      }
      const id = crypto.randomUUID();
      const cancel = () => {
        if (waiting?.id === id) waiting = undefined;
        send({ type: 'prompt-ended', id });
        reject(new Error('Cancelled'));
      };
      const clear = () => {
        abort.signal.removeEventListener('abort', cancel);
        value.signal?.removeEventListener('abort', cancel);
      };
      waiting = {
        id,
        resolve: (input) => {
          clear();
          resolve(input);
        },
        reject: (error) => {
          clear();
          reject(error);
        },
      };
      abort.signal.addEventListener('abort', cancel, { once: true });
      value.signal?.addEventListener('abort', cancel, { once: true });
      send({
        type: 'prompt',
        prompt: {
          id,
          type: value.type,
          message: value.message,
          ...(value.type === 'select'
            ? { options: value.options.map((option) => ({ id: option.id, label: option.label })) }
            : {}),
        },
      });
    });
  const notify = (event: AuthEvent) => {
    // Raw provider progress/errors may include payloads. Only the protected sign-in controls receive these fields.
    if (event.type === 'auth_url')
      send({ type: 'link', link: { type: 'auth_url', url: event.url } });
    if (event.type === 'device_code')
      send({
        type: 'link',
        link: { type: 'device_code', url: event.verificationUri, userCode: event.userCode },
      });
  };
  process.on('message', async (raw: any) => {
    if (
      raw?.type === 'input' &&
      waiting &&
      waiting.id === raw.promptId &&
      typeof raw.value === 'string'
    ) {
      const step = waiting;
      waiting = undefined;
      step.resolve(raw.value);
      return;
    }
    if (raw?.type !== 'start' || started) return;
    started = true;
    try {
      const runtime = await ModelRuntime.create({
        authPath: raw.authPath,
        modelsPath: raw.modelsPath,
        modelsStorePath: raw.modelsStorePath,
        allowModelNetwork: false,
        signal: abort.signal,
      });
      extend?.(runtime);
      if (raw.operation === 'model-test') {
        const model = runtime.getPhysicalModel(
          raw.providerId,
          String(raw.model).slice(String(raw.providerId).length + 1),
        );
        if (!model) throw new Error('Unavailable model');
        const result = await runtime.completeSimple(
          model,
          { messages: [{ role: 'user', content: 'Reply only READY.', timestamp: Date.now() }] },
          { signal: abort.signal, maxTokens: 16, maxRetries: 0, cacheRetention: 'none' },
        );
        await done(['stop', 'length'].includes(result.stopReason), {
          input: result.usage.input,
          output: result.usage.output,
        });
        return;
      } else if (raw.operation === 'logout')
        await runtime.logout(raw.providerId, { signal: abort.signal });
      else
        await runtime.login(
          raw.providerId,
          raw.method,
          { signal: abort.signal, prompt, notify },
          { getDeviceId: () => raw.installationId },
        );
      await done(true);
    } catch {
      await done(false);
    } finally {
      clearTimeout(timer);
      if (process.connected) process.disconnect();
      process.exit(0);
    }
  });
}
