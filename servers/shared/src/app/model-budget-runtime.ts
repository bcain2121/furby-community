import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { AppStore } from './store.js';

export type ModelBudgetReservation = { sequence: number; maxTokens: number };
export type ModelBudgetRoute = { provider: string; id: string };
export type ModelBudgetEffects = {
  beforeRoute?(
    model: ModelBudgetRoute,
    messages: readonly unknown[],
    signal?: AbortSignal,
  ): void | Promise<void>;
  reserve(
    model: { provider: string; id: string },
    context: unknown,
    wanted: number,
    purpose: 'summary' | 'agent',
    routedFrom?: ModelBudgetRoute,
  ): ModelBudgetReservation | Promise<ModelBudgetReservation>;
  settle(sequence: number, message: AssistantMessage): void | Promise<void>;
};
/** All task chat/summary requests use one durable run budget. No retries or warming. */
export function budgetedTaskRuntime(runtime: ModelRuntime, store: AppStore, runId: string) {
  return budgetedModelRuntime(runtime, {
    reserve: (model, context, wanted, purpose) =>
      store.modelPolicies.reserve(runId, model.provider + '/' + model.id, purpose, context, wanted),
    settle: (sequence, message) => {
      store.modelPolicies.settle(runId, sequence, message.usage);
    },
  });
}
/** Wrap the actual SDK runtime; the host may keep durable budget effects in its parent. */
export function budgetedModelRuntime(runtime: ModelRuntime, effects: ModelBudgetEffects) {
  // Each permit comes from the actual SDK resolver and is consumed by its physical request.
  const routes = new WeakMap<object, ModelBudgetRoute>();
  let failure: Error | undefined,
    failureStage: 'reserve' | 'model' = 'model',
    activeModels = 0,
    unsafeModel = false;
  const fail = (error: unknown, stage: 'reserve' | 'model' = 'model') => {
    if (!failure) {
      failure = error instanceof Error ? error : Error('Task model request did not finish');
      failureStage = stage;
    }
    return failure;
  };
  const begin = (model: any, context: any, options: any, purpose: string) => {
    if (failure) throw failure;
    options?.signal?.throwIfAborted();
    let reservation: ModelBudgetReservation | Promise<ModelBudgetReservation>;
    try {
      const routedFrom = routes.get(model);
      routes.delete(model);
      reservation = effects.reserve(
        model,
        context,
        Math.min(model.maxTokens, options?.maxTokens ?? model.maxTokens),
        purpose as 'summary' | 'agent',
        routedFrom,
      );
    } catch (error) {
      throw fail(error, 'reserve');
    }
    const plan = (reservation: ModelBudgetReservation) => ({
      reservation,
      options: { ...options, maxTokens: reservation.maxTokens, maxRetries: 0 },
    });
    return reservation instanceof Promise
      ? reservation.then(plan, (error) => {
          throw fail(error, 'reserve');
        })
      : plan(reservation);
  };
  const settle = (sequence: number, message: AssistantMessage) => {
    // SDK error messages can contain synthetic zero usage after an uncertain network outcome.
    // Keep the pre-dispatch reservation rather than treating those zeros as a billing receipt.
    if (message.stopReason === 'error' || message.stopReason === 'aborted')
      throw Error('Provider request did not finish; its output-token reservation is retained');
    return effects.settle(sequence, message);
  };
  const proxy = new Proxy(runtime, {
    get(target, key) {
      if (key === 'resolveModel')
        return async (...args: Parameters<ModelRuntime['resolveModel']>) => {
          try {
            if (failure) throw failure;
            args[2]?.signal?.throwIfAborted();
            if (!effects.beforeRoute)
              throw Error('This task does not authorize virtual model routing');
            await effects.beforeRoute(args[0], args[1], args[2]?.signal);
            args[2]?.signal?.throwIfAborted();
            const route = await target.resolveModel(...args);
            args[2]?.signal?.throwIfAborted();
            routes.set(route.model, { provider: args[0].provider, id: args[0].id });
            return route;
          } catch (error) {
            throw fail(error);
          }
        };
      if (key === 'complete' || key === 'completeSimple')
        return async (model: any, context: any, options: any) => {
          let dispatched = false;
          try {
            const planned = begin(model, context, options, 'summary');
            const call = planned instanceof Promise ? await planned : planned;
            options?.signal?.throwIfAborted();
            activeModels++;
            dispatched = true;
            const message = await (target[key] as any).call(target, model, context, call.options);
            await settle(call.reservation.sequence, message);
            return message;
          } catch (error) {
            if (dispatched) unsafeModel = true;
            throw fail(error);
          } finally {
            if (dispatched) activeModels--;
          }
        };
      if (key === 'stream' || key === 'streamSimple')
        return (model: any, context: any, options: any) => {
          let planned: ReturnType<typeof begin>;
          try {
            planned = begin(model, context, options, 'agent');
          } catch (error) {
            throw fail(error);
          }
          const output = createAssistantMessageEventStream();
          void (async () => {
            let dispatched = false;
            try {
              const call = planned instanceof Promise ? await planned : planned;
              options?.signal?.throwIfAborted();
              activeModels++;
              dispatched = true;
              const stream = (target[key] as any).call(target, model, context, call.options);
              let terminal = false;
              for await (const event of stream) {
                if (event.type === 'done' || event.type === 'error') {
                  await settle(
                    call.reservation.sequence,
                    event.type === 'done' ? event.message : event.error,
                  );
                  terminal = true;
                }
                output.push(event);
              }
              if (!terminal) throw Error('Provider stream ended without a saved usage receipt');
              output.end();
            } catch (error) {
              if (dispatched) unsafeModel = true;
              const failed = fail(error);
              output.push({
                type: 'error',
                reason: 'error',
                error: {
                  role: 'assistant',
                  content: [],
                  api: model.api,
                  provider: model.provider,
                  model: model.id,
                  usage: {
                    input: 0,
                    output: 0,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 0,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                  stopReason: 'error',
                  errorMessage: failed.message,
                  timestamp: Date.now(),
                },
              });
              output.end();
            } finally {
              if (dispatched) activeModels--;
            }
          })();
          return output;
        };
      // Bounded work has no deferred, image-generation, classifier or auth-management path.
      if (
        [
          'streamDeferred',
          'fetchDeferred',
          'generateImages',
          'classify',
          'login',
          'logout',
          'setRuntimeApiKey',
          'removeRuntimeApiKey',
        ].includes(String(key))
      )
        return () => {
          throw fail(Error('This task supports only budgeted chat model requests'));
        };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return {
    runtime: proxy,
    reservationRefused() {
      return !!failure && failureStage === 'reserve' && activeModels === 0 && !unsafeModel;
    },
    assertHealthy() {
      if (failure) throw failure;
    },
  };
}
