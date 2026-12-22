import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { WorkerWire } from '../runtime/worker-wire.js';
import type { NativeWorkerCompletion } from './native-checkpoints.js';

/** The closed loader guards the final SDK context without enabling ordinary context projection. */
export function workerClosedContextProxy(
  wire: Pick<WorkerWire, 'request'>,
  jobId: string,
  completion: () => NativeWorkerCompletion,
  timeoutMs: number,
): ExtensionFactory {
  return (pi) => {
    pi.on('context_with_system', async (event, ctx) => {
      try {
        const result = (await wire.request(
          'context',
          {
            kind: 'project',
            jobId,
            completion: completion(),
            messages: event.messages,
          },
          { timeoutMs, signal: ctx.signal },
        )) as any;
        if (!Array.isArray(result?.messages) || result.abort !== false)
          throw Error('Invalid parent closed context response');
        return { messages: result.messages };
      } catch (error) {
        ctx.abort();
        throw error;
      }
    });
    pi.on('session_before_compact', () => ({ cancel: true }));
  };
}
