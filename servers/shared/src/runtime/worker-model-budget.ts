import crypto from 'node:crypto';
import { z } from 'zod';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { budgetedModelRuntime, type ModelBudgetEffects } from '../app/model-budget-runtime.js';
import { modelBudgetReservationSchema } from './model-budget-contracts.js';
import type { WorkerInvocationContext } from './worker-invocation.js';

export function workerModelBudget(
  runtime: ModelRuntime,
  invocation: WorkerInvocationContext,
  jobId: string,
  timeoutMs: number,
  signal: AbortSignal,
  beforeRoute?: ModelBudgetEffects['beforeRoute'],
) {
  const calls = new Map<number, string>();
  return budgetedModelRuntime(runtime, {
    beforeRoute,
    async reserve(model, context, wanted, purpose, routedFrom) {
      const callId = crypto.randomUUID();
      const value = modelBudgetReservationSchema.parse(
        await invocation.request(
          'model.budget',
          {
            jobId,
            callId,
            kind: 'reserve',
            model: { provider: model.provider, id: model.id },
            ...(routedFrom ? { routedFrom } : {}),
            context,
            wanted,
            purpose,
          },
          { timeoutMs, signal },
        ),
      );
      if (calls.has(value.sequence) || calls.size >= 64)
        throw Error('Task budget reservation identity changed or exceeded its limit');
      calls.set(value.sequence, callId);
      return value;
    },
    async settle(sequence, message) {
      const callId = calls.get(sequence);
      if (!callId) throw Error('Task budget reservation is unavailable');
      z.object({ settled: z.literal(true) })
        .strict()
        .parse(
          await invocation.request(
            'model.budget',
            {
              jobId,
              callId,
              kind: 'settle',
              sequence,
              stopReason: message.stopReason,
              usage: { input: message.usage.input, output: message.usage.output },
            },
            { timeoutMs, signal },
          ),
        );
    },
  });
}
