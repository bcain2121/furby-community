import type { ModelRuntime } from '@earendil-works/pi-coding-agent';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { PEER_LIMITS } from './peer-contracts.js';
import { budgetedModelRuntime, type ModelBudgetRoute } from './model-budget-runtime.js';

/** Peer effects are root-wide durable accounting, distinct from ordinary task model policies. */
export class PeerModelBudget {
  private readonly model: string;
  constructor(
    private readonly store: AppStore,
    private readonly runId: string,
    selected: { provider: string; id: string },
    private readonly virtual = false,
    private readonly isPhysicalRoute: (model: ModelBudgetRoute) => boolean = () => false,
  ) {
    this.model = selected.provider + '/' + selected.id;
    this.assertScope();
  }
  assertScope() {
    return this.store.peers.assertRun(this.runId);
  }
  assertRoute(model: ModelBudgetRoute) {
    this.assertScope();
    if (!this.virtual || model.provider + '/' + model.id !== this.model)
      throw new AppError(403, 'This peer run did not select that virtual model');
  }
  reserve(
    model: { provider: string; id: string },
    context: unknown,
    wanted: number,
    purpose: string,
    routedFrom?: ModelBudgetRoute,
  ) {
    this.assertScope();
    if (purpose !== 'agent')
      throw new AppError(403, 'Closed peer work cannot request context summaries');
    const routed = routedFrom && routedFrom.provider + '/' + routedFrom.id;
    if (
      this.virtual
        ? routed !== this.model ||
          model.provider + '/' + model.id === this.model ||
          !this.isPhysicalRoute(model)
        : !!routedFrom || model.provider + '/' + model.id !== this.model
    )
      throw new AppError(403, 'A peer request cannot change its selected model or SDK route');
    const messages =
      context && typeof context === 'object' && !Array.isArray(context)
        ? (context as { messages?: unknown }).messages
        : undefined;
    if (!Array.isArray(messages)) throw new AppError(400, 'Invalid peer model context');
    if (Buffer.byteLength(JSON.stringify(messages)) > PEER_LIMITS.modelContextBytes)
      throw new AppError(
        413,
        'Peer model context exceeded its byte limit; original history was retained',
      );
    const maxTokens = this.store.peers.reserveProvider(this.runId, wanted);
    const work = this.assertScope().work;
    return { sequence: work.provider_calls, maxTokens };
  }
  settle(sequence: number, outputTokens: number) {
    this.store.peers.recordUsage(this.runId, outputTokens, sequence);
  }
}
/** The native shared SDK remains the runtime; usage commits before its terminal model event. */
export function budgetedPeerRuntime(
  runtime: ModelRuntime,
  store: AppStore,
  runId: string,
  selected: { provider: string; id: string },
  checkContext?: (messages: readonly unknown[], signal?: AbortSignal) => void | Promise<void>,
) {
  if (!runtime.getModel(selected.provider, selected.id))
    throw Error('The selected peer model is unavailable');
  const effects = new PeerModelBudget(
    store,
    runId,
    selected,
    !runtime.getPhysicalModel(selected.provider, selected.id),
    (model) => !!runtime.getPhysicalModel(model.provider, model.id),
  );
  return budgetedModelRuntime(runtime, {
    async beforeRoute(model, messages, signal) {
      effects.assertRoute(model);
      signal?.throwIfAborted();
      if (!checkContext) throw Error('Peer routing requires its actual native context guard');
      await checkContext(messages, signal);
      effects.assertRoute(model);
      signal?.throwIfAborted();
    },
    reserve: (model, context, wanted, purpose, routedFrom) =>
      effects.reserve(model, context, wanted, purpose, routedFrom),
    settle: (sequence, message) => effects.settle(sequence, message.usage.output),
  });
}
