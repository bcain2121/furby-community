import type { ExtensionFactory, SessionBeforeCompactResult } from '@earendil-works/pi-coding-agent';
import type { WorkerWire } from '../runtime/worker-wire.js';
import type { NativeWorkerCompletion } from './native-checkpoints.js';

/** Only trusted context/compaction data is brokered. Native extension callbacks stay in their host. */
export function workerContextProxy(
  wire: Pick<WorkerWire, 'request'>,
  jobId: string,
  completion: () => NativeWorkerCompletion,
  timeoutMs: number,
): ExtensionFactory {
  const call = (kind: string, fields: Record<string, unknown>, signal?: AbortSignal) =>
    wire.request(
      'context',
      { kind, jobId, completion: completion(), ...fields },
      { timeoutMs, signal },
    );
  return (pi) => {
    pi.on('context', async (event, ctx) => {
      try {
        const result = (await call('project', { messages: event.messages }, ctx.signal)) as any;
        if (!Array.isArray(result?.messages) || typeof result.abort !== 'boolean')
          throw Error('Invalid parent context response');
        if (result.abort) ctx.abort();
        return { messages: result.messages };
      } catch (error) {
        ctx.abort();
        throw error;
      }
    });
    pi.on('session_before_compact', async (event) => {
      try {
        const result = (await call(
          'prepare',
          {
            reason: event.reason,
            firstKeptEntryId: event.preparation.firstKeptEntryId,
            tokensBefore: event.preparation.tokensBefore,
          },
          event.signal,
        )) as SessionBeforeCompactResult | null;
        if (result?.cancel === true) return result;
        const compaction = result?.compaction;
        if (
          compaction &&
          typeof compaction.summary === 'string' &&
          typeof compaction.firstKeptEntryId === 'string' &&
          compaction.firstKeptEntryId.length > 0 &&
          Number.isSafeInteger(compaction.tokensBefore) &&
          compaction.tokensBefore >= 0
        )
          return result;
        return { cancel: true };
      } catch {
        // A failed bridge must not fall through to the SDK's default summarizer.
        return { cancel: true };
      }
    });
    pi.on('session_compact', async (event, ctx) => {
      try {
        await call(
          'compacted',
          { reason: event.reason, entryId: event.compactionEntry.id },
          ctx.signal,
        );
      } catch (error) {
        ctx.abort();
        throw error;
      }
    });
  };
}
