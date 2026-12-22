import { runRetryRequestSchema } from '../run-recovery-contracts.js';
import { messageRequestSchema, steerRequestSchema, createTaskSchema } from '../contracts.js';
import { changeTaskModelSchema } from '../model-policy-contracts.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createTaskRunRoutes({
  store,
  runner,
  getTelegram,
  executor,
  tasks,
}: Pick<RouteServices, 'store' | 'runner' | 'getTelegram' | 'executor' | 'tasks'>): RouteEntry[] {
  return [
    defineRoute({ path: '/v1/tasks', method: 'GET' }, async ({ response, url }) => {
      return send(response, 200, tasks.page(url.searchParams.get('before') ?? undefined));
    }),
    defineRoute({ path: '/v1/tasks', method: 'POST' }, async ({ request, response, token }) => {
      const admitted = await tasks.createForOwner(
        createTaskSchema.parse(await readJson(request)),
        () => {
          store.authenticate(token);
        },
      );
      runner.tick();
      return send(response, admitted.created ? 202 : 200, admitted);
    }),
    defineRoute(
      { path: /^\/v1\/tasks\/([a-f0-9-]{36})\/model-selection$/u, method: 'GET' },
      async ({ response }, taskModelRoute) => {
        return send(response, 200, tasks.modelSelections.get(taskModelRoute[1]));
      },
    ),
    defineRoute(
      { path: /^\/v1\/tasks\/([a-f0-9-]{36})\/model-selection$/u, method: 'PUT' },
      async ({ request, response, token }, taskModelRoute) => {
        const input = changeTaskModelSchema.parse(await readJson(request));
        const models = input.mode === 'default' ? [] : ((await executor.models?.()) ?? []);
        store.authenticate(token);
        return send(response, 200, tasks.modelSelections.change(taskModelRoute[1], input, models));
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/tasks\/([a-f0-9-]{36})(?:\/(stop|coordination))?$/,
        method: 'GET',
        where: (taskRoute) => !!!taskRoute[2],
      },
      async ({ response }, taskRoute) => {
        return send(response, 200, tasks.get(taskRoute[1]));
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/tasks\/([a-f0-9-]{36})(?:\/(stop|coordination))?$/,
        method: 'GET',
        where: (taskRoute) => !!(taskRoute[2] === 'coordination'),
      },
      async ({ response, url }, taskRoute) => {
        return send(
          response,
          200,
          tasks.coordination(taskRoute[1], url.searchParams.get('before') ?? undefined),
        );
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/tasks\/([a-f0-9-]{36})(?:\/(stop|coordination))?$/,
        method: 'POST',
        where: (taskRoute) => !!(taskRoute[2] === 'stop'),
      },
      async ({ response }, taskRoute) => {
        return send(
          response,
          200,
          tasks.stop(taskRoute[1], (id) => runner.cancel(id)),
        );
      },
    ),
    defineRoute(
      { path: /^\/v1\/threads\/([a-f0-9-]{36})\/messages$/, method: 'GET' },
      async ({ response, url }, messages) => {
        return send(response, 200, {
          thread: store.thread(messages[1]),
          ...store.messagePage(
            messages[1],
            url.searchParams.get('before') ?? undefined,
            url.searchParams.get('around') ?? undefined,
          ),
        });
      },
    ),
    defineRoute(
      { path: /^\/v1\/threads\/([a-f0-9-]{36})\/messages$/, method: 'POST' },
      async ({ request, response, token }, messages) => {
        const { text, requestKey, attachmentVersionIds, voiceSource, replyToMessageId } =
          messageRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        // Receipt recovery must not wait behind later, unadmitted transport inputs.
        if (!store.hasAcceptedRunRequest(requestKey))
          getTelegram()?.beforeAppAdmission(messages[1]);
        const result = store.admit(messages[1], text, requestKey, {
          directChat: true,
          ...(attachmentVersionIds?.length ? { attachmentVersionIds } : {}),
          ...(voiceSource ? { voiceSource } : {}),
          ...(replyToMessageId ? { replyToMessageId } : {}),
        });
        runner.tick();
        return send(response, result.created ? 202 : 200, { ...result, cursor: store.cursor() });
      },
    ),
    defineRoute(
      { path: /^\/v1\/runs\/([a-f0-9-]{36})\/retry$/u, method: 'POST' },
      async ({ request, response, token, actor }, runRetry) => {
        const input = runRetryRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        const result = store.runRecovery.retry(runRetry[1], input, actor.id);
        runner.tick();
        return send(response, result.created ? 202 : 200, result);
      },
    ),
    defineRoute(
      { path: /^\/v1\/runs\/([a-f0-9-]{36})\/retries\/([a-f0-9-]{36})$/u, method: 'GET' },
      async ({ response, actor }, retryReceipt) => {
        return send(
          response,
          200,
          store.runRecovery.receipt(retryReceipt[1], retryReceipt[2], actor.id),
        );
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/runs\/([a-f0-9-]{36})(?:\/(stop|steer))?$/,
        method: 'GET',
        where: (runRoute) => !!!runRoute[2],
      },
      async ({ response }, runRoute) => {
        return send(response, 200, store.run(runRoute[1]));
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/runs\/([a-f0-9-]{36})(?:\/(stop|steer))?$/,
        method: 'POST',
        where: (runRoute) => !!(runRoute[2] === 'stop'),
      },
      async ({ response }, runRoute) => {
        return send(response, 200, runner.cancel(runRoute[1]));
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/runs\/([a-f0-9-]{36})(?:\/(stop|steer))?$/,
        method: 'POST',
        where: (runRoute) => !!(runRoute[2] === 'steer'),
      },
      async ({ request, response, token }, runRoute) => {
        const { text, requestKey } = steerRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 202, await runner.steer(runRoute[1], text, requestKey));
      },
    ),
  ];
}
