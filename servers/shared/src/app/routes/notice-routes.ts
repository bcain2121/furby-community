import { z } from 'zod';
import { attentionSourceRequestSchema, attentionItemsRequestSchema } from '../attention.js';
import {
  notificationPreviewRequestSchema,
  notificationChangeSchema,
  noticeNextRequestSchema,
  noticeReceiptRequestSchema,
} from '../notification-policy-contracts.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createNoticeRoutes({
  store,
  watchRoutes,
}: Pick<RouteServices, 'store' | 'watchRoutes'>): RouteEntry[] {
  return [
    defineRoute(
      {
        path: (route) => route.startsWith('/v1/watches') || route.startsWith('/v1/watch-reviews'),
        name: 'watch delegate',
      },
      async ({ request, response, url, route, method, token, actor }) => {
        const result = await watchRoutes.handle(
          route,
          method ?? '',
          url.searchParams,
          actor.id,
          () => {
            store.authenticate(token);
          },
          () => readJson(request),
        );
        if (result) return send(response, result.status, result.body);
      },
    ),
    defineRoute(
      { path: '/v1/notification-policy' },
      async ({ request, response, method, token, actor }) => {
        if (method === 'GET') return send(response, 200, store.notificationPolicy.get());
        if (method === 'PUT') {
          const input = notificationChangeSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, store.notificationPolicy.save(actor.id, input));
        }
      },
    ),
    defineRoute(
      { path: '/v1/notification-policy/preview', method: 'POST' },
      async ({ request, response, token }) => {
        const input = notificationPreviewRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, store.notificationPolicy.preview(input.fields));
      },
    ),
    defineRoute(
      { path: '/v1/attention/deliveries/next', method: 'POST' },
      async ({ request, response, token, actor }) => {
        const input = noticeNextRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, store.noticeDeliveries.next(actor.id, input));
      },
    ),
    defineRoute(
      { path: '/v1/attention/deliveries', method: 'GET' },
      async ({ response, url, actor }) => {
        const input = attentionSourceRequestSchema
          .extend({ before: z.uuid().optional() })
          .parse(Object.fromEntries(url.searchParams));
        return send(
          response,
          200,
          store.noticeDeliveries.history(actor.id, input.before, input.sourceVersion),
        );
      },
    ),
    defineRoute(
      { path: /^\/v1\/attention\/deliveries\/([a-f0-9-]{36})(?:\/(receipt|items))?$/u },
      async ({ request, response, url, method, token, actor }, delivery) => {
        const id = delivery[1],
          action = delivery[2];
        if (method === 'GET' && !action) {
          const input = attentionSourceRequestSchema.parse(Object.fromEntries(url.searchParams));
          return send(response, 200, store.noticeDeliveries.get(actor.id, id, input.sourceVersion));
        }
        if (method === 'GET' && action === 'items') {
          const input = attentionItemsRequestSchema.parse(Object.fromEntries(url.searchParams));
          return send(
            response,
            200,
            store.noticeDeliveries.items(actor.id, id, input.after, input.sourceVersion),
          );
        }
        if (method === 'POST' && action === 'receipt') {
          const input = noticeReceiptRequestSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, store.noticeDeliveries.receipt(actor.id, id, input));
        }
      },
    ),
  ];
}
