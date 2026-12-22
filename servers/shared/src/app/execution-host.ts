import { ExecutionPhases, type ExecutionPhaseLimits } from '../runtime/execution-phases.js';
import { peerWorkInput } from './peer-session.js';
import { AppWorkerPeerContextBroker } from './worker-peer-context-broker.js';
import { watchWorkInput } from './watch-session.js';
import { AppWorkerWatchContextBroker } from './worker-watch-context-broker.js';
import {
  appAssignmentIntake,
  appBrowserHandoffIntake,
  appMessageReplyIntake,
} from '../runtime/app-assignment-intake.js';
import { AppWorkerModelBudget } from './worker-model-budget.js';
import { HostedProviderAuth } from './hosted-provider-auth.js';
import { z } from 'zod';
import { AppError } from './errors.js';
import { providerCatalogSchema, PROVIDER_LIMITS } from './provider-contracts.js';
import type { ProviderModelAccess, ProviderProbeOperation } from './provider-model-access.js';
import type { SettingsManager } from '@earendil-works/pi-coding-agent';
import { WorkerProcess, type WorkerProcessOptions } from '../runtime/worker-process.js';
import { workerModule } from '../runtime/worker-module.js';
import {
  hostEventSchema,
  hostResultSchema,
  type HostInit,
  type HostSelection,
  hostSelectionResultSchema,
} from '../runtime/execution-host-contracts.js';
import { AppWorkerInvocations } from './worker-invocations.js';
import { AppWorkerToolBroker } from './worker-tool-broker.js';
import { AppWorkerContextBroker } from './worker-context-broker.js';
import { AppExecutionScope } from './execution-scope.js';
import type { AppExecutionToolServices } from './execution-tools.js';
import type { AppStore } from './store.js';
import type { AppContextCompactor } from './compaction.js';
import type { NativeAppCheckpoints } from './native-checkpoints.js';
import {
  currentWorkerClaim,
  withUnclaimedWorkerInvocation,
  type WorkerClaim,
} from './work-claims.js';
import type { ExecutionHooks } from './runtime.js';
import type { AppModelDescriptor } from './model-policy-contracts.js';

class ScopedBudgetRefusal extends Error {}
type Job = {
  tools: AppWorkerToolBroker;
  phases: ExecutionPhases;
  budget?: AppWorkerModelBudget;
  kind: 'owner' | 'scoped';
  closedScope?: 'watch' | 'peer';
  load: () => void;
  ready: boolean;
  stop: AbortController;
  models: Set<Promise<unknown>>;
  context: AppWorkerContextBroker | AppWorkerWatchContextBroker | AppWorkerPeerContextBroker;
  scope: AppExecutionScope;
  claim: WorkerClaim;
  hooks: ExecutionHooks;
};
export type ExecutionHostJob = {
  services: AppExecutionToolServices;
  checkpoints: NativeAppCheckpoints;
  context?: AppContextCompactor;
  nativeDirectory: string;
  agentDir: string;
  systemPrompt: string;
  model: { provider: string; id: string };
  thinking: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  nativeTools?: ('read' | 'edit' | 'write')[];
  settings?: Parameters<typeof SettingsManager.inMemory>[0];
  hooks: ExecutionHooks;
  timeoutMs: number;
};
const eventPacket = z.object({ jobId: z.uuid(), event: hostEventSchema }).strict();

/**
 * Reusable parent/child native app-session path. Not selected by PiAppExecutor yet: approved MCP,
 * native bash, controller/phase limits and hard resource enforcement remain required.
 */
export class AppExecutionHost {
  private readonly process: WorkerProcess;
  private readonly invocations: AppWorkerInvocations;
  private readonly providerAuth: HostedProviderAuth;
  private readonly jobs = new Map<string, Job>();
  private stopping?: Promise<void>;
  private readonly phaseLimits: ExecutionPhaseLimits;
  constructor(
    private readonly store: AppStore,
    options: Pick<WorkerProcessOptions, 'cwd' | 'environment' | 'heapMb'> & {
      phaseLimits?: ExecutionPhaseLimits;
    },
  ) {
    this.phaseLimits = options.phaseLimits ?? {};
    this.invocations = new AppWorkerInvocations(store);
    this.providerAuth = new HostedProviderAuth({
      start: (input, signal, bind) =>
        withUnclaimedWorkerInvocation(() =>
          this.invocations.run(signal, (origin) => {
            bind(origin);
            return this.process.request(
              'provider.auth-start',
              { origin, input },
              {
                signal,
                timeoutMs: (PROVIDER_LIMITS.attemptSeconds + 10) * 1000,
              },
            );
          }),
        ),
      request: (method, input, signal, timeoutMs) =>
        withUnclaimedWorkerInvocation(() => this.request(method, input, signal, timeoutMs)),
      close: () => this.close(),
    });
    this.process = new WorkerProcess({
      ...options,
      entry: workerModule('../scripts/execution-host-worker.ts', import.meta.url),
      request: (method, raw, signal) =>
        this.invocations.dispatch(raw, signal, async (input: any, owned) => {
          if (method === 'provider.auth-event' || method === 'provider.auth-prompt')
            return this.providerAuth.callback(
              method,
              input,
              (raw as { origin: string }).origin,
              owned,
            );
          const job = this.jobs.get(input?.jobId);
          if (!job) throw Error('This native execution job ended');
          if (method === 'job.phase') {
            const caller = currentWorkerClaim();
            if (
              !caller ||
              caller.runId !== job.claim.runId ||
              caller.threadId !== job.claim.threadId ||
              caller.workerId !== job.claim.workerId ||
              caller.fence !== job.claim.fence
            )
              throw Error('This phase caller does not own the native job');
            job.scope.assert();
            owned.throwIfAborted();
            return job.phases.request(input);
          }
          if (method === 'tool.execute') return job.tools.request(input, owned);
          if (method === 'tool.gate')
            return job.phases.permission(() => job.tools.authorize(input, owned));
          if (method === 'context') return job.context.request(input, owned);
          if (method === 'model.budget' && job.budget) return job.budget.request(input, owned);
          if (method === 'job.event') {
            const parsed = eventPacket.parse(input);
            const caller = currentWorkerClaim();
            // A retained owner session may emit native events from another model caller. Such events
            // must not be attributed to the owner job or abort it merely because an effect was denied.
            if (
              !caller ||
              caller.runId !== job.claim.runId ||
              caller.threadId !== job.claim.threadId ||
              caller.workerId !== job.claim.workerId ||
              caller.fence !== job.claim.fence
            )
              return { accepted: false };
            job.scope.assert();
            owned.throwIfAborted();
            const event = parsed.event;
            if (event.type === 'delta') job.hooks.delta(event.text);
            else if (event.type === 'tool') job.hooks.tool(event.name, event.phase);
            else if (event.type === 'ready') {
              if (!job.ready) {
                job.load();
                job.ready = true;
              }
            } else {
              if (event.thinking)
                this.store.modelPolicies.effectiveThinking(job.scope.runId, event.thinking);
              job.hooks.model(event.model.provider + '/' + event.model.id);
            }
            return { accepted: true };
          }
          throw Error('Unknown execution host callback');
        }),
      closed: async () => {
        this.providerAuth.close();
        this.invocations.close();
        for (const job of this.jobs.values()) {
          job.phases.close();
          job.stop.abort();
          job.tools.close();
          job.context.close();
          job.budget?.close();
        }
        await Promise.all([
          this.invocations.drain(),
          ...[...this.jobs.values()].flatMap((job) => [
            job.tools.drain(),
            job.context.drain(),
            job.budget?.drain(),
            Promise.allSettled([...job.models]),
          ]),
        ]);
      },
    });
  }
  get stats() {
    return { ...this.process.stats, jobs: this.jobs.size };
  }
  private request(method: string, input: unknown, signal: AbortSignal, timeoutMs: number) {
    return this.invocations.run(signal, (origin) =>
      this.process.request(method, { origin, input }, { signal, timeoutMs }),
    );
  }
  initialize(input: HostInit, signal: AbortSignal, timeoutMs = 30000) {
    return withUnclaimedWorkerInvocation(() =>
      this.request('initialize', input, signal, timeoutMs),
    );
  }
  async selection(input: HostSelection, signal: AbortSignal) {
    return hostSelectionResultSchema.parse(
      await this.request('select-model', input, signal, 30000),
    );
  }
  models(signal: AbortSignal): Promise<AppModelDescriptor[]> {
    return withUnclaimedWorkerInvocation(() =>
      this.request('models', {}, signal, 30000),
    ) as Promise<AppModelDescriptor[]>;
  }
  complete(
    model: { provider: string; id: string },
    context: unknown,
    options: Record<string, unknown>,
    signal: AbortSignal,
    timeoutMs: number,
  ) {
    return this.request(
      'complete',
      {
        model: { provider: model.provider, id: model.id },
        context: z.json().parse(context),
        options: z.record(z.string(), z.json()).parse(options),
      },
      signal,
      timeoutMs,
    );
  }
  completeSimple(
    model: { provider: string; id: string },
    context: unknown,
    options: Record<string, unknown>,
    signal: AbortSignal,
    timeoutMs: number,
  ) {
    return this.request(
      'complete-simple',
      {
        model: { provider: model.provider, id: model.id },
        context: z.json().parse(context),
        options: z.record(z.string(), z.json()).parse(options),
      },
      signal,
      timeoutMs,
    );
  }
  /** Parent context summaries use the same actual job runtime and its durable budget. */
  completeForRun(
    runId: string,
    context: unknown,
    options: Record<string, unknown>,
    signal: AbortSignal,
    timeoutMs: number,
  ) {
    const entry = [...this.jobs].find(([, job]) => job.scope.runId === runId);
    const caller = currentWorkerClaim();
    if (
      !entry ||
      !caller ||
      caller.runId !== entry[1].claim.runId ||
      caller.threadId !== entry[1].claim.threadId ||
      caller.workerId !== entry[1].claim.workerId ||
      caller.fence !== entry[1].claim.fence
    )
      throw Error('This model summary caller does not own the active job');
    const job = entry[1];
    if (job.closedScope)
      throw Error('Closed ' + job.closedScope + ' sessions do not request context summaries');
    job.scope.assert();
    job.stop.signal.throwIfAborted();
    const call = this.request(
      'complete-job',
      {
        jobId: entry[0],
        context: z.json().parse(context),
        options: z.record(z.string(), z.json()).parse(options),
      },
      AbortSignal.any([signal, job.hooks.signal, job.stop.signal]),
      timeoutMs,
    );
    job.models.add(call);
    void call.then(
      () => job.models.delete(call),
      () => job.models.delete(call),
    );
    return call;
  }
  providerModels(): ProviderModelAccess {
    const admin = (method: string, input: unknown, signal: AbortSignal, timeoutMs = 5000) =>
      withUnclaimedWorkerInvocation(() => this.request(method, input, signal, timeoutMs));
    return {
      startAuth: (input, notify) => this.providerAuth.start(input, notify),
      catalog: async (signal) =>
        providerCatalogSchema.parse(await admin('provider.catalog', {}, signal)),
      refresh: async (providerId, signal) => {
        const result = z
          .discriminatedUnion('refreshed', [
            z.object({ refreshed: z.literal(true) }).strict(),
            z.object({ refreshed: z.literal(false), missing: z.literal(true) }).strict(),
          ])
          .parse(await admin('provider.refresh', { providerId }, signal));
        if (!result.refreshed) throw new AppError(404, 'Provider was not found');
      },
      availablePhysicalModel: async (providerId, model, signal) =>
        z.boolean().parse(await admin('provider.available', { providerId, model }, signal)),
      startProbe: (id, providerId, model): ProviderProbeOperation => {
        const stop = new AbortController();
        const result = admin(
          'provider.probe',
          { id, providerId, model },
          stop.signal,
          PROVIDER_LIMITS.testSeconds * 1000,
        ).then((raw) =>
          z
            .object({
              ok: z.boolean(),
              usage: z
                .object({
                  input: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
                  output: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
                })
                .strict(),
            })
            .strict()
            .parse(raw),
        );
        // Caller cancellation rejects result early. The independent barrier waits for the actual
        // child SDK operation before administration may change credentials or start another test.
        const settled = (async () => {
          await result.catch(() => undefined);
          try {
            z.object({ settled: z.literal(true) })
              .strict()
              .parse(
                await admin('provider.probe-settled', { id }, AbortSignal.timeout(2500), 2500),
              );
            z.object({ released: z.literal(true) })
              .strict()
              .parse(
                await admin('provider.probe-release', { id }, AbortSignal.timeout(2500), 2500),
              );
          } catch {
            await this.close();
          }
        })();
        void settled.catch(() => {});
        return {
          result,
          settled,
          cancel: () => stop.abort(Error('Provider model check cancelled')),
        };
      },
    };
  }
  async execute(options: ExecutionHostJob) {
    const { services, checkpoints, hooks } = options,
      { run } = services;
    const peer = this.store.peers.workForRun(run.id),
      watch = this.store.watchAnalysis.forRun(run.id);
    if (peer && watch) throw Error('An execution job cannot borrow another closed scope');
    const closedScope = peer ? ('peer' as const) : watch ? ('watch' as const) : undefined;
    if (closedScope ? !!options.context : !options.context)
      throw Error('The context adapter must match the actual app or closed scope');
    const task = this.store.thread(run.threadId).kind === 'task',
      report = run.origin === 'return';
    const owner =
      !closedScope &&
      this.store.agent(run.agentId).role === 'companion' &&
      run.origin === 'owner' &&
      !task;
    const kind = owner ? 'owner' : 'scoped';
    if (!owner && options.nativeTools?.length)
      throw Error('Scoped work cannot receive native filesystem tools');
    this.store.modelPolicies.beforeExecution(run);
    const policy = this.store.modelPolicies.info(run.id);
    if (watch && !policy) throw Error('A closed watch requires its reviewed model budget');
    const watched = watch ? watchWorkInput(this.store, run) : undefined;
    const peered = peer ? peerWorkInput(this.store, run.id) : undefined;
    const resourcePurpose =
      report || closedScope
        ? 'briefing'
        : task || this.store.agent(run.agentId).role === 'minion'
          ? 'scheduled'
          : 'interactive';
    const scope = new AppExecutionScope(this.store, run, services.current);
    scope.assert();
    this.store.peers.assertReturnRun(run.id);
    // Classify the parent-selected catalog model through the actual shared runtime.
    const peerModels = peer ? await this.models(hooks.signal) : undefined;
    const peerModel = peerModels?.find(
      (model) => model.id === options.model.provider + '/' + options.model.id,
    );
    scope.assert();
    hooks.signal.throwIfAborted();
    if (peer && (!peerModel || typeof peerModel.taskCompatible !== 'boolean'))
      throw Error('The selected peer model is unavailable in the shared host');
    if (
      this.jobs.size >= 2 ||
      (owner && [...this.jobs.values()].some((job) => job.kind === 'owner'))
    )
      throw Error('The native execution host session limit was reached');
    const claim = currentWorkerClaim();
    if (!claim) throw Error('Native execution requires the actual current claim');
    const attachmentInput =
      !closedScope && (run.origin === 'owner' || run.origin === 'task') &&
      !!this.store.attachments.forRun(run.id).length;
    if (attachmentInput) {
      await this.store.attachments.modelContent(run.id, services.current()?.imagesAllowed === true);
      scope.assert();
      hooks.signal.throwIfAborted();
      this.store.event('run.updated', this.store.run(run.id), run.agentId, run.threadId, run.id);
    }
    const extensions = closedScope ? [] : this.store.extensions.pathsForRun(run);
    checkpoints.begin(run, services.workspace, options.nativeDirectory);
    const handoff = peer
      ? checkpoints.handoffPeerToWorker(run.id)
      : watch
        ? checkpoints.handoffWatchToWorker(run.id)
        : owner
          ? checkpoints.handoffToWorker(run.id)
          : checkpoints.handoffAppToWorker(run.id);
    let tools: AppWorkerToolBroker | undefined;
    let context:
      AppWorkerContextBroker | AppWorkerWatchContextBroker | AppWorkerPeerContextBroker | undefined;
    let budget: AppWorkerModelBudget | undefined;
    let phases: ExecutionPhases | undefined;
    let loadErrors: { path: string; error: string }[] | undefined;
    const stop = new AbortController(),
      models = new Set<Promise<unknown>>();
    try {
      tools = new AppWorkerToolBroker(services);
      if (policy || peer)
        budget = new AppWorkerModelBudget(services, tools.jobId, {
          ...options.model,
          virtual: peerModel?.taskCompatible === false,
          physicalModels: new Set(
            peerModels?.filter((model) => model.taskCompatible === true).map((model) => model.id),
          ),
        });
      context = peer
        ? new AppWorkerPeerContextBroker({
            services,
            jobId: tools.jobId,
            handoff,
            checkpoints,
            route: (model) => budget!.assertPeerRoute(model),
          })
        : watch
          ? new AppWorkerWatchContextBroker({ services, jobId: tools.jobId, handoff, checkpoints })
          : new AppWorkerContextBroker({
              store: this.store,
              run,
              jobId: tools.jobId,
              handoff,
              checkpoints,
              context: options.context!,
              current: services.current,
            });
      phases = new ExecutionPhases(tools.jobId, this.phaseLimits, (error) => {
        stop.abort(error);
        void this.close().catch(() => {});
      });
      this.jobs.set(tools.jobId, {
        tools,
        phases,
        context,
        budget,
        kind,
        closedScope,
        load: () => this.store.extensions.loaded(run, extensions),
        ready: false,
        stop,
        models,
        scope,
        claim: { ...claim },
        hooks,
      });
      const result = hostResultSchema.parse(
        await this.request(
          'execute',
          {
            jobId: tools.jobId,
            kind,
            closedScope,
            resourcePurpose,
            budgeted: !!budget,
            requireThinking:
              !!policy &&
              (!!watch ||
                !!this.store.schedules.occurrences.executionContext(run.id) ||
                policy.mode !== 'default'),
            workspace: services.workspace,
            agentDir: options.agentDir,
            handoff,
            model: options.model,
            thinking: options.thinking,
            systemPrompt: peered?.systemPrompt ?? watched?.systemPrompt ?? options.systemPrompt,
            input:
              peered?.input ??
              (watched || this.store.browserHandoffContinuationId(run.id) ? '' : run.input),
            attachmentInput,
            intake: peer
              ? undefined
              : (watched?.intake ??
                  (() => {
                    const handoffId = this.store.browserHandoffContinuationId(run.id);
                    if (handoffId) return appBrowserHandoffIntake(run, handoffId);
                    const assignment = appAssignmentIntake(run);
                    if (assignment) return assignment;
                    const replyContext = this.store.chatInteractions.replyContextForRun(run.id);
                    return replyContext ? appMessageReplyIntake(run, replyContext) : undefined;
                  })()),
            extensionPaths: extensions.map((extension) => extension.entry),
            parentTools: tools.declarations,
            nativeTools: options.nativeTools ?? [],
            settings:
              report || closedScope
                ? { ...options.settings, compaction: { enabled: false } }
                : (options.settings ?? {}),
            callbackTimeoutMs: options.timeoutMs,
          },
          AbortSignal.any([hooks.signal, stop.signal]),
          options.timeoutMs,
        ),
      );
      if (result.kind === 'budget-refused') {
        if (closedScope) context.assertHealthy();
        if (kind !== 'scoped' || !budget?.reservationRefused() || models.size)
          throw Error('The host did not confirm a settled scoped budget refusal');
        scope.assert();
        hooks.signal.throwIfAborted();
        stop.abort();
        tools.close();
        context.close();
        budget.close();
        await Promise.all([tools.drain(), context.drain(), budget.drain()]);
        checkpoints.abandonWorkerSession(run.id, handoff.id);
        throw new ScopedBudgetRefusal(
          'This task could not reserve its model budget; another request was not sent',
        );
      }
      if (result.kind === 'completed') phases.assertFinished();
      if (models.size) throw Error('The native session ended with an unsettled model operation');
      if (result.kind === 'load-failed') {
        loadErrors = result.errors;
        throw Error(
          'A custom extension could not load; its previous revision was retained where available',
        );
      }
      context.assertHealthy();
      if (watch) this.store.watchAnalysis.assertDecision(run.id);
      budget?.assertHealthy();
      scope.assert();
      hooks.signal.throwIfAborted();
      this.store.peers.assertReturnRun(run.id);
      const manager = checkpoints.acceptWorkerSession(run.id, handoff.id, result.completion);
      return {
        output: result.output,
        model: result.model,
        contextTokens: result.contextTokens,
        manager,
      };
    } catch (error) {
      if (error instanceof ScopedBudgetRefusal) throw error;
      let cleanupFailed = false;
      try {
        await this.close();
      } catch {
        cleanupFailed = true;
      }
      try {
        if (
          !cleanupFailed &&
          loadErrors &&
          this.store.claims.current(claim) &&
          !hooks.signal.aborted
        )
          await this.store.extensions.recoverLoad(extensions, loadErrors);
      } finally {
        if (this.store.claims.current(claim)) checkpoints.abandonWorkerSession(run.id, handoff.id);
      }
      if (cleanupFailed)
        throw Error(
          'Execution host cleanup was not confirmed; inspect retained history and receipts',
        );
      throw phases?.failure ?? error;
    } finally {
      phases?.close();
      stop.abort();
      tools?.close();
      context?.close();
      budget?.close();
      await Promise.all([
        tools?.drain(),
        context?.drain(),
        budget?.drain(),
        Promise.allSettled([...models]),
      ]);
      if (tools) this.jobs.delete(tools.jobId);
    }
  }
  abort(runId: string) {
    const entry = [...this.jobs.values()].find((job) => job.scope.runId === runId);
    entry?.stop.abort(Error('The native execution budget was exhausted'));
  }
  steer(runId: string, text: string, signal: AbortSignal) {
    const entry = [...this.jobs].find(([, job]) => job.scope.runId === runId);
    if (!entry) throw Error('This native session is not active');
    if (entry[1].closedScope)
      throw Error(
        entry[1].closedScope === 'watch'
          ? 'Closed watch work accepts only its reviewed observation'
          : 'Closed peer work accepts only its reviewed context',
      );
    entry[1].scope.assert();
    return this.request('steer', { jobId: entry[0], text }, signal, 30000);
  }
  close(): Promise<void> {
    return (this.stopping ??= this.process.close());
  }
}
