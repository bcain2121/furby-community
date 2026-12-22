export class PiInteractionTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PiInteractionTimeoutError';
  }
}

/** Bounds the whole operation. Cancellation does not imply external side effects were rolled back. */
export async function runWithDeadline<T>(
  operation: Promise<T>,
  options: {
    timeoutMs: number | null;
    timeoutMessage: string;
    onTimeout: () => Promise<unknown> | unknown;
    signal?: AbortSignal;
  },
) {
  let timer: NodeJS.Timeout | undefined;
  let aborted: () => void = () => {};
  const deadline = new Promise<never>((_resolve, reject) => {
    aborted = () => reject(options.signal?.reason ?? new Error('Operation cancelled'));
    options.signal?.addEventListener('abort', aborted, { once: true });
    if (options.signal?.aborted) {
      aborted();
      return;
    }
    if (options.timeoutMs === null) return;
    timer = setTimeout(() => {
      reject(new PiInteractionTimeoutError(options.timeoutMessage));
      try {
        void Promise.resolve(options.onTimeout()).catch(() => undefined);
      } catch {
        /* preserve original timeout */
      }
    }, options.timeoutMs);
  });
  try {
    return await Promise.race([operation, deadline]);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', aborted);
  }
}
