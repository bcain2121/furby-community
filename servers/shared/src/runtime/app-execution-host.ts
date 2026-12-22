import { chooseModelResolution, requireAvailableModel } from '../models/model-resolution.js';
import { WorkerExecutionPhases } from './worker-execution-phases.js';
import { workerClosedContextProxy } from '../app/worker-closed-context-proxy.js';
import { workerModelBudget } from './worker-model-budget.js';
import path from 'node:path';
import { z } from 'zod';
import {
  ModelRuntime,
  DefaultResourceLoader,
  type ExtensionFactory,
  SessionManager,
  SettingsManager,
  createAgentSession,
  type AgentSession,
} from '@earendil-works/pi-coding-agent';
import {
  clampThinkingLevel,
  cleanupSessionResources,
  getSupportedThinkingLevels,
} from '@earendil-works/pi-ai';
import { HostProviderAuth } from './host-provider-auth.js';
import { HostProviderModels } from './host-provider-models.js';
import { WorkerWire } from './worker-wire.js';
import { WorkerInvocationContext } from './worker-invocation.js';
import { workerToolProxies, type WorkerToolDeclaration } from './worker-tool-proxy.js';
import { workerContextProxy } from '../app/worker-context-proxy.js';
import { createFurbyResourceLoader } from './resource-policy.js';
import { guardAppExtensionTools } from '../app/extension-guard.js';
import { workerNativeCompletion } from './worker-native-completion.js';
import {
  hostInitSchema,
  hostJobSchema,
  hostModelSchema,
  hostSelectionSchema,
} from './execution-host-contracts.js';

export function runAppExecutionHost() {
  let runtime: ModelRuntime | undefined,
    initializing = false;
  const sessions = new Map<string, AgentSession>();
  // Registered model callbacks own their real SDK context beyond a chat turn.
  // Weak references do not prolong contexts that the actual ModelRuntime no longer retains.
  const modelContexts = new Set<WeakRef<AgentSession>>();
  const retireModelContext = async (session: AgentSession) => {
    session.setCacheWarmingMode('off');
    session.abortBash();
    await session.abort();
    cleanupSessionResources(session.sessionId);
    for (const ref of modelContexts) if (!ref.deref()) modelContexts.delete(ref);
    modelContexts.add(new WeakRef(session));
  };
  const slots = new Map<string, { kind: 'owner' | 'scoped'; closedScope?: 'watch' | 'peer' }>();
  const jobModels = new Map<
    string,
    { runtime: ModelRuntime; model: { provider: string; id: string }; signal: AbortSignal }
  >();
  let wire: WorkerWire;
  let invocation: WorkerInvocationContext;
  let phases: WorkerExecutionPhases;
  const requireRuntime = () => {
    if (!runtime) throw Error('Execution host is not initialized');
    return runtime;
  };
  const providerModels = new HostProviderModels(requireRuntime);
  const providerAuth = new HostProviderAuth(requireRuntime, () => invocation);
  const executeSession = async (raw: unknown, signal: AbortSignal) => {
    const input = hostJobSchema.parse(raw),
      shared = requireRuntime();
    if (
      input.kind === 'scoped' &&
      (input.extensionPaths.length ||
        input.nativeTools.length ||
        input.resourcePurpose === 'interactive')
    )
      throw Error('Scoped execution cannot load owner resources');
    if (
      input.closedScope === 'watch' &&
      (input.kind !== 'scoped' ||
        !input.budgeted ||
        input.resourcePurpose !== 'briefing' ||
        input.intake?.message.customType !== 'furby-watch-observation' ||
        input.attachmentInput)
    )
      throw Error('Closed watch execution requires its bounded observation intake');
    if (
      input.closedScope === 'peer' &&
      (input.kind !== 'scoped' ||
        !input.budgeted ||
        input.resourcePurpose !== 'briefing' ||
        input.intake ||
        input.attachmentInput)
    )
      throw Error('Closed peer execution requires its bounded approved context');
    if (!input.closedScope && input.intake?.message.customType === 'furby-watch-observation')
      throw Error('Watch observation intake requires its closed scope');
    if (
      !input.closedScope &&
      input.resourcePurpose === 'briefing' &&
      input.intake?.message.customType !== 'furby-task-result'
    )
      throw Error('A result return requires its recorded data intake');
    if (
      input.intake &&
      ((input.intake.message.customType === 'furby-assignment' &&
        input.resourcePurpose !== 'scheduled') ||
        (input.intake.message.customType === 'furby-task-result' &&
          input.resourcePurpose !== 'briefing') ||
        (input.intake.message.customType === 'furby-browser-handoff' &&
          (!!input.closedScope || input.resourcePurpose === 'briefing')) ||
        (input.intake.message.customType === 'furby-reply-context' &&
          (!!input.closedScope || input.resourcePurpose === 'briefing')))
    )
      throw Error('Assignment intake does not match its resource scope');
    const manager = SessionManager.open(
      input.handoff.attemptPath,
      path.dirname(input.handoff.attemptPath),
      input.workspace,
    );
    if (manager.getSessionId() !== input.handoff.sessionId)
      throw Error('Native handoff identity differs');
    if (input.handoff.leafId === null) manager.resetLeaf();
    else manager.branch(input.handoff.leafId);
    const budget = input.budgeted
      ? workerModelBudget(
          shared,
          invocation,
          input.jobId,
          input.callbackTimeoutMs,
          signal,
          input.closedScope === 'peer'
            ? async (model, messages, routeSignal) => {
                const result = await invocation.request(
                  'context',
                  {
                    kind: 'route',
                    jobId: input.jobId,
                    model: { provider: model.provider, id: model.id },
                    completion: workerNativeCompletion(manager),
                    messages,
                  },
                  {
                    timeoutMs: input.callbackTimeoutMs,
                    signal: routeSignal ? AbortSignal.any([signal, routeSignal]) : signal,
                  },
                );
                z.object({ messages: z.array(z.json()), abort: z.literal(false) })
                  .strict()
                  .parse(result);
              }
            : undefined,
        )
      : undefined;
    const modelRuntime = budget?.runtime ?? shared;
    const local = new AbortController(),
      combined = AbortSignal.any([signal, local.signal]);
    const factories: ExtensionFactory[] = [
      input.closedScope
        ? workerClosedContextProxy(
            invocation,
            input.jobId,
            () => workerNativeCompletion(manager),
            input.callbackTimeoutMs,
          )
        : workerContextProxy(
            invocation,
            input.jobId,
            () => workerNativeCompletion(manager),
            input.callbackTimeoutMs,
          ),
      (pi) => {
        pi.on('tool_call', async (event) => {
          try {
            return (await invocation.request(
              'tool.gate',
              {
                jobId: input.jobId,
                callId: event.toolCallId,
                tool: event.toolName,
                arguments: event.input,
              },
              { timeoutMs: input.callbackTimeoutMs, signal: combined },
            )) as any;
          } catch {
            return { block: true, reason: 'Worker authority or its permission channel ended' };
          }
        });
      },
    ];
    const loader = input.closedScope
      ? new DefaultResourceLoader({
          cwd: input.workspace,
          agentDir: input.agentDir,
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          agentsFilesOverride: () => ({ agentsFiles: [] }),
          appendSystemPromptOverride: () => [],
          systemPromptOverride: () => input.systemPrompt,
          extensionFactories: factories,
        })
      : createFurbyResourceLoader({
          cwd: input.workspace,
          agentDir: input.agentDir,
          purpose: input.resourcePurpose,
          systemPrompt: input.systemPrompt,
          appExtensionPaths: input.extensionPaths,
          extensionFactories: factories,
        });
    await loader.reload();
    combined.throwIfAborted();
    const errors = loader.getExtensions().errors;
    if (errors.length)
      return {
        kind: 'load-failed',
        errors: errors.slice(0, 128).map((error) => ({
          path: error.path.slice(0, 4096),
          error: error.error.slice(0, 8192),
        })),
      };
    guardAppExtensionTools(loader.getExtensions().extensions, input.extensionPaths);
    phases.extensions(loader.getExtensions().extensions, input.extensionPaths);
    await phases.lifecycle('bind');
    let session: AgentSession | undefined;
    let unsubscribe = () => {};
    let last: any,
      eventFailure: Error | undefined,
      tail = Promise.resolve();
    let bytes = 0,
      events = 0;
    const send = (event: unknown) => {
      if (eventFailure) return;
      const size = Buffer.byteLength(JSON.stringify(event));
      if (bytes + size > 1024 * 1024 || events >= 2048) {
        eventFailure = Error('Execution host progress exceeded its limit');
        local.abort(eventFailure);
        void session?.abort();
        return;
      }
      bytes += size;
      events++;
      tail = tail
        .then(async () => {
          if (!eventFailure)
            await invocation.request(
              'job.event',
              { jobId: input.jobId, event },
              { timeoutMs: input.callbackTimeoutMs, signal: combined },
            );
        })
        .catch(() => {
          eventFailure = Error('Execution host progress channel ended');
          local.abort(eventFailure);
          void session?.abort();
        })
        .finally(() => {
          bytes -= size;
          events--;
        });
    };
    const abort = () => {
      void session?.abort();
    };
    let model: any,
      contextTokens: number | null = null,
      lastNonEmptyText = '';
    let budgetRefused = false;
    try {
      ({ session } = await createAgentSession({
        cwd: input.workspace,
        agentDir: input.agentDir,
        modelRuntime,
        model: shared.getModel(input.model.provider, input.model.id),
        sessionManager: manager,
        thinkingLevel: input.thinking,
        resourceLoader: loader,
        settingsManager: SettingsManager.inMemory({
          ...input.settings,
          ...(budget ? { cacheWarming: 'off' as const } : {}),
          ...(input.closedScope ? { compaction: { enabled: false } } : {}),
          retry: { enabled: false },
        }),
        tools: [
          ...input.nativeTools,
          ...input.parentTools.map((tool: any) => tool.name),
          ...loader.getExtensions().extensions.flatMap((extension) => [...extension.tools.keys()]),
        ],
        customTools: workerToolProxies(
          invocation,
          input.jobId,
          input.parentTools as unknown as WorkerToolDeclaration[],
          input.callbackTimeoutMs,
        ),
      }));
      sessions.set(input.jobId, session);
      combined.addEventListener('abort', abort, { once: true });
      model = (await shared.getAvailable(input.model.provider, { signal: combined })).find(
        (model) => model.id === input.model.id,
      );
      if (!model) throw Error('The selected model is unavailable in the shared host');
      if (
        input.budgeted &&
        input.closedScope !== 'peer' &&
        !shared.getPhysicalModel(model.provider, model.id)
      )
        throw Error(
          'Bounded tasks require a configured physical model; virtual routing is unavailable',
        );
      if (input.requireThinking && !getSupportedThinkingLevels(model).includes(input.thinking))
        throw Error('The reviewed task thinking level is no longer supported');
      await session.setModel(model);
      jobModels.set(input.jobId, {
        runtime: modelRuntime,
        model: { provider: model.provider, id: model.id },
        signal: combined,
      });
      session.setThinkingLevel(clampThinkingLevel(model, input.thinking));
      unsubscribe = session.subscribe((event) => {
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          last = event.message;
          const text = Array.isArray(event.message.content)
            ? event.message.content
                .filter((part: any) => part.type === 'text')
                .map((part: any) => part.text)
                .join('\n')
            : '';
          if (text.trim().length > 0) lastNonEmptyText = text;
        }
        if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta')
          send({ type: 'delta', text: event.assistantMessageEvent.delta });
        if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end')
          send({
            type: 'tool',
            name: event.toolName,
            phase:
              event.type === 'tool_execution_start'
                ? 'running'
                : event.isError
                  ? 'failed'
                  : 'finished',
          });
      });
      send({
        type: 'model',
        model: { provider: model.provider, id: model.id },
        thinking: session.thinkingLevel,
      });
      await tail;
      await session.bindExtensions({});
      await phases.lifecycle('running');
      send({ type: 'ready' });
      await tail;
      combined.throwIfAborted();
      if (input.attachmentInput)
        await session.sendCustomMessage(
          {
            customType: 'furby-attachment-input',
            content:
              'Owner-selected immutable file references; content is supplied only by current authorized context projection.',
            display: true,
            details: { runId: input.handoff.runId },
          },
          { triggerTurn: false },
        );
      if (input.intake) {
        await session.sendCustomMessage<unknown>(input.intake.message, { deliverAs: 'nextTurn' });
        if (input.intake.message.customType === 'furby-reply-context')
          await session.prompt(input.input || 'The owner attached files without a text message.');
        else await session.prompt(input.intake.prompt, { expandPromptTemplates: false });
      } else
        await session.prompt(input.input || 'The owner attached files without a text message.');
      await tail;
      combined.throwIfAborted();
      if (eventFailure) throw eventFailure;
      budget?.assertHealthy();
      if (!last || ['error', 'aborted', ...(budget ? ['length'] : [])].includes(last.stopReason))
        throw Error('The model did not finish its response');
      contextTokens = session.getContextUsage()?.tokens ?? null;
    } catch (error) {
      if (input.kind === 'scoped' && budget?.reservationRefused() && !combined.aborted)
        budgetRefused = true;
      else throw error;
    } finally {
      unsubscribe();
      combined.removeEventListener('abort', abort);
      try {
        await phases.lifecycle('shutdown');
        if (session)
          await session.extensionRunner.emit({ type: 'session_shutdown', reason: 'quit' });
      } finally {
        let retired = false;
        try {
          if (session && input.kind === 'owner' && !combined.aborted) {
            await retireModelContext(session);
            retired = true;
          }
        } finally {
          if (!retired) session?.dispose();
          sessions.delete(input.jobId);
          jobModels.delete(input.jobId);
          await tail;
        }
      }
    }
    await phases.lifecycle('finished');
    if (budgetRefused) return { kind: 'budget-refused' };
    const finalText = last.content
      .filter((part: any) => part.type === 'text')
      .map((part: any) => part.text)
      .join('\n');
    return {
      kind: 'completed',
      output: finalText.trim().length > 0 ? finalText : lastNonEmptyText,
      model: { provider: model.provider, id: model.id },
      contextTokens,
      completion: workerNativeCompletion(manager),
    };
  };
  const execute = async (raw: unknown, signal: AbortSignal) => {
    const input = hostJobSchema.parse(raw);
    if (
      slots.has(input.jobId) ||
      slots.size >= 2 ||
      (input.kind === 'owner' && [...slots.values()].some((slot) => slot.kind === 'owner'))
    )
      throw Error('The execution host session limit was reached');
    slots.set(input.jobId, { kind: input.kind, closedScope: input.closedScope });
    try {
      return await phases.job(input.jobId, input.callbackTimeoutMs, signal, () =>
        executeSession(input, signal),
      );
    } finally {
      slots.delete(input.jobId);
    }
  };
  wire = new WorkerWire(process.stdin, process.stdout, {
    request: async (method, raw: any, signal) =>
      invocation.run(raw?.origin, async () => {
        if (method === 'initialize') {
          if (runtime || initializing) throw Error('Execution host is already initialized');
          initializing = true;
          const input = hostInitSchema.parse(raw.input);
          runtime = phases.modelRuntime(
            await ModelRuntime.create({
              authPath: input.authPath,
              modelsPath: input.modelsPath,
              modelsStorePath: input.modelsStorePath,
              allowModelNetwork: false,
              signal,
            }),
          );
          for (const [provider, key] of Object.entries(input.runtimeKeys))
            await runtime.setRuntimeApiKey(provider, key, { signal });
          return { initialized: true };
        }
        if (method.startsWith('provider.auth-'))
          return providerAuth.request(method, raw.input, signal);
        if (method.startsWith('provider.'))
          return providerModels.request(method, raw.input, signal);
        if (method === 'select-model') {
          const input = hostSelectionSchema.parse(raw.input),
            shared = requireRuntime();
          const model = input.pinned
            ? await requireAvailableModel(shared, input.requested)
            : (await chooseModelResolution(shared, input.requested, input.fallback)).model;
          if (input.physical && !shared.getPhysicalModel(model.provider, model.id))
            throw Error(
              'Bounded tasks require a configured physical model; virtual routing is unavailable',
            );
          if (input.requireThinking && !getSupportedThinkingLevels(model).includes(input.thinking))
            throw Error('The reviewed task thinking level is no longer supported');
          return {
            model: {
              provider: model.provider,
              id: model.id,
              input: model.input,
              contextWindow: model.contextWindow,
            },
            thinking: clampThinkingLevel(model, input.thinking),
          };
        }
        if (method === 'execute') return execute(raw.input, signal);
        if (method === 'models') {
          const models = await requireRuntime().getAvailable(undefined, { signal });
          return models.map((model) => ({
            id: model.provider + '/' + model.id,
            name: model.name,
            provider: model.provider,
            thinkingLevels: getSupportedThinkingLevels(model),
            input: model.input,
            contextWindow: model.contextWindow,
            maxOutputTokens: model.maxTokens,
            taskCompatible: !!requireRuntime().getPhysicalModel(model.provider, model.id),
          }));
        }
        if (method === 'complete-job') {
          const input = z
            .object({ jobId: z.uuid(), context: z.json(), options: z.record(z.string(), z.json()) })
            .strict()
            .parse(raw.input);
          const job = jobModels.get(input.jobId);
          if (!job) throw Error('This model job ended or is not ready');
          const combined = AbortSignal.any([signal, job.signal]);
          combined.throwIfAborted();
          const model = job.runtime.getModel(job.model.provider, job.model.id);
          if (!model) throw Error('The job model is unavailable');
          return phases.forJob(input.jobId, () =>
            job.runtime.complete(
              model,
              input.context as any,
              { ...input.options, signal: combined } as any,
            ),
          );
        }
        if (method === 'complete' || method === 'complete-simple') {
          const input = z
            .object({
              model: hostModelSchema,
              context: z
                .object({ messages: z.array(z.json()), systemPrompt: z.string().optional() })
                .passthrough(),
              options: z.record(z.string(), z.json()).default({}),
            })
            .strict()
            .parse(raw.input);
          const model = requireRuntime().getModel(input.model.provider, input.model.id);
          if (!model) throw Error('The model is unavailable');
          return requireRuntime()[method === 'complete' ? 'complete' : 'completeSimple'](
            model,
            input.context as any,
            { ...input.options, signal } as any,
          );
        }
        if (method === 'steer') {
          const input = z
            .object({ jobId: z.uuid(), text: z.string().min(1).max(16000) })
            .strict()
            .parse(raw.input);
          if (slots.get(input.jobId)?.closedScope)
            throw Error(
              slots.get(input.jobId)?.closedScope === 'watch'
                ? 'Closed watch work accepts only its reviewed observation'
                : 'Closed peer work accepts only its reviewed context',
            );
          const session = sessions.get(input.jobId);
          if (!session) throw Error('The native session is not active');
          await phases.forJob(input.jobId, () => session.steer(input.text));
          return { steered: true };
        }
        throw Error('Unknown execution host method');
      }),
    closed: () => {
      let failed = false;
      for (const ref of modelContexts) {
        try {
          ref.deref()?.dispose();
        } catch {
          failed = true;
        }
      }
      process.exit(failed ? 1 : 0);
    },
  });
  invocation = new WorkerInvocationContext(wire);
  phases = new WorkerExecutionPhases(invocation);
}
