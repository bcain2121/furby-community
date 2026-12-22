import {
  respondCustomCardSchema,
  cancelCustomCardTaskSchema,
} from '../custom-card-contracts.js';
import {
  reactionRequestSchema,
  repostCardSchema,
  chooseCardSchema,
  cancelTaskChoiceSchema,
  deleteMessageRequestSchema,
} from '../chat-interaction-contracts.js';
import { z } from 'zod';
import { debugHistoryRequestSchema, chatStopRequestSchema } from '../debug-contracts.js';
import { ruleDraftPageRequestSchema } from '../rule-draft-contracts.js';
import { AppError } from '../store.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createChatRoutes({
  store,
  messageDraftRoutes,
  chatActions,
  runner,
  integrations,
  tasks,
}: Pick<
  RouteServices,
  'store' | 'messageDraftRoutes' | 'chatActions' | 'runner' | 'integrations' | 'tasks'
>): RouteEntry[] {
  return [
    defineRoute(
      {
        path: (route) =>
          route.startsWith('/v1/message-') || /^\/v1\/threads\/[^/]+\/drafts$/u.test(route),
        name: 'message-draft delegate',
      },
      async ({ request, response, url, route, method, token, actor }) => {
        const result = await messageDraftRoutes.handle(
          route,
          method ?? '',
          url.searchParams,
          actor.id,
          () => {
            store.authenticate(token);
          },
          () => readJson(request),
        );
        if (result) return send(response, 200, result.body);
      },
    ),
    defineRoute(
      { path: /^\/v1\/threads\/([a-f0-9-]{36})\/rule-drafts$/u, method: 'GET' },
      async ({ response, url }, ruleDraftRoute) => {
        const input = ruleDraftPageRequestSchema.parse(Object.fromEntries(url.searchParams));
        return send(
          response,
          200,
          store.ruleDrafts.page(ruleDraftRoute[1], input.before, input.ownerView === 'true'),
        );
      },
    ),
    defineRoute(
      { path: '/v1/chat-actions/resolve', method: 'GET' },
      async ({ response, url, actor }) => {
        const input = z
          .object({
            kind: z.enum([
              'gmail-draft',
              'watch',
              'schedule',
              'directory',
              'key-setup',
              'run',
              'notice-group',
              'composio-action',
              'choice',
              'custom-card',
              'trigger-handoff-draft',
              'capability-request',
              'browser-handoff',
            ]),
            id: z.uuid(),
            threadId: z.uuid().optional(),
            include: z.string().min(1).max(256).optional(),
          })
          .strict()
          .parse(Object.fromEntries(url.searchParams));
        const includeKinds = input.include
          ? input.include
              .split(',')
              .map((k) => k.trim())
              .filter(Boolean)
          : [];
        return send(
          response,
          200,
          chatActions.resolve(input.kind, input.id, input.threadId, actor.id, includeKinds),
        );
      },
    ),
    defineRoute(
      { path: /^\/v1\/threads\/([a-f0-9-]{36})\/actions$/u, method: 'GET' },
      async ({ response, url, actor }, ownerActions) => {
        const input = z
          .object({
            before: z.string().min(1).max(768).optional(),
            include: z.string().min(1).max(256).optional(),
          })
          .strict()
          .parse(Object.fromEntries(url.searchParams));
        const includeKinds = input.include
          ? input.include
              .split(',')
              .map((k) => k.trim())
              .filter(Boolean)
          : [];
        return send(response, 200, chatActions.page(ownerActions[1], input.before, includeKinds, actor.id));
      },
    ),
    defineRoute(
      { path: /^\/v1\/threads\/([a-f0-9-]{36})\/integrations\/([a-f0-9-]{36})$/u, method: 'GET' },
      async ({ response, actor }, chatIntegration) => {
        if (!integrations) throw new AppError(422, 'Integration setup is unavailable');
        return send(
          response,
          200,
          integrations.forChat(chatIntegration[1], chatIntegration[2], actor.id),
        );
      },
    ),
    defineRoute({ path: '/v1/debug/history', method: 'GET' }, async ({ response, url }) => {
      const input = debugHistoryRequestSchema.parse(Object.fromEntries(url.searchParams));
      return send(response, 200, store.debugHistory.page(input, process.env));
    }),
    defineRoute(
      { path: /^\/v1\/debug\/history\/receipts\/([a-f0-9-]{36})$/u, method: 'GET' },
      async ({ response, url }, debugReceipt) => {
        const input = z
          .object({ kind: z.enum(['message', 'guidance', 'stop']) })
          .strict()
          .parse(Object.fromEntries(url.searchParams));
        return send(
          response,
          200,
          store.debugHistory.receipt(debugReceipt[1], input.kind, process.env),
        );
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/threads\/([a-f0-9-]{36})\/chat\/messages\/([a-f0-9-]{36})\/delete$/u,
        method: 'POST',
      },
      async ({ request, response, token }, target) => {
        const input = deleteMessageRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(
          response,
          200,
          store.chatInteractions.deleteMessage(target[1], target[2], input.requestKey),
        );
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/threads\/([a-f0-9-]{36})\/chat\/choices\/([a-f0-9-]{36})\/cancel$/u,
        method: 'POST',
      },
      async ({ request, response, token }, choice) => {
        cancelTaskChoiceSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(
          response,
          200,
          store.chatInteractions.cancelTaskQuestion(choice[1], choice[2], (taskId) =>
            tasks.stop(taskId, (runId) => runner.cancel(runId)),
          ),
        );
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/threads\/([a-f0-9-]{36})\/chat(?:\/(cards\/repost|messages|choices)(?:\/([a-f0-9-]{36}))?)?$/u,
      },
      async ({ request, response, url, method, token }, chatRoute) => {
        const threadId = chatRoute[1],
          action = chatRoute[2],
          id = chatRoute[3];
        if (method === 'GET' && !action)
          return send(
            response,
            200,
            store.chatInteractions.page(threadId, url.searchParams.get('before') ?? undefined),
          );
        if (method === 'POST' && action === 'cards/repost') {
          const input = repostCardSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, store.chatInteractions.repost(threadId, input));
        }
        if (method === 'PUT' && action === 'messages' && id) {
          const input = reactionRequestSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(
            response,
            200,
            store.chatInteractions.react(threadId, id, 'owner', input.emoji),
          );
        }
        if (method === 'POST' && action === 'choices' && id) {
          const input = chooseCardSchema.parse(await readJson(request));
          store.authenticate(token);
          const result = store.chatInteractions.choose(threadId, id, input.option);
          runner.tick();
          return send(response, result.created ? 202 : 200, result);
        }
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/threads\/([a-f0-9-]{36})\/chat\/custom-cards\/([a-f0-9-]{36})\/(respond|cancel)$/u,
        method: 'POST',
      },
      async ({ request, response, token }, customRoute) => {
        const [, threadId, cardId, verb] = customRoute;
        if (verb === 'cancel') {
          cancelCustomCardTaskSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(
            response,
            200,
            store.customCards.cancelTaskCard(threadId, cardId, (taskId) =>
              tasks.stop(taskId, (runId) => runner.cancel(runId)),
            ),
          );
        }
        const input = respondCustomCardSchema.parse(await readJson(request));
        store.authenticate(token);
        const result = store.customCards.respond(threadId, cardId, input, tasks);
        runner.tick();
        return send(response, result.created ? 202 : 200, result);
      },
    ),
    defineRoute(
      { path: /^\/v1\/threads\/([a-f0-9-]{36})\/stop$/u, method: 'POST' },
      async ({ request, response, token, actor }, stopThread) => {
        const input = chatStopRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, runner.stopThread(stopThread[1], actor.id, input));
      },
    ),
  ];
}
