import { z } from 'zod';
import {
  attentionRouteRequestSchema,
  attentionPageRequestSchema,
  attentionSourceRequestSchema,
} from '../attention.js';
import { directoryDecisionSchema, directoryRevokeSchema } from '../directory-contracts.js';
import {
  writeEnvironmentSchema,
  removeEnvironmentSchema,
  shareEnvironmentSchema,
} from '../environment-contracts.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createEnvironmentRoutes({ store }: Pick<RouteServices, 'store'>): RouteEntry[] {
  return [
    defineRoute(
      {
        path: /^\/v1\/agents\/([a-f0-9-]{36})\/environment(?:\/([a-f0-9-]{36})(?:\/(remove|dismiss|share|unshare))?)?$/u,
      },
      async ({ request, response, method, token, actor }, environment) => {
        const agentId = environment[1];
        const id = environment[2];
        const action = environment[3];
        if (method === 'GET' && !id)
          return send(response, 200, store.environment.catalogForOwner(agentId));
        if (method === 'PUT' && id && !action) {
          const input = writeEnvironmentSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, store.environment.save(agentId, id, actor.id, input));
        }
        if (method === 'POST' && id && (action === 'share' || action === 'unshare')) {
          const input = shareEnvironmentSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(
            response,
            200,
            store.environment.share(agentId, id, actor.id, input, action === 'share'),
          );
        }
        if (method === 'POST' && id && action === 'remove') {
          const input = removeEnvironmentSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, store.environment.remove(agentId, id, actor.id, input));
        }
        if (method === 'POST' && id && action === 'dismiss') {
          z.object({})
            .strict()
            .parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, store.environment.dismiss(id, agentId));
        }
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/environment-receipts\/([a-f0-9-]{36})(?:\/(abandon))?$/u,
        method: 'GET',
        where: (environmentReceipt) => !!!environmentReceipt[2],
      },
      async ({ response, actor }, environmentReceipt) => {
        return send(response, 200, store.environment.receipt(environmentReceipt[1], actor.id));
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/environment-receipts\/([a-f0-9-]{36})(?:\/(abandon))?$/u,
        method: 'POST',
        where: (environmentReceipt) => !!(environmentReceipt[2] === 'abandon'),
      },
      async ({ request, response, token, actor }, environmentReceipt) => {
        z.object({})
          .strict()
          .parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, store.environment.abandon(environmentReceipt[1], actor.id));
      },
    ),
    defineRoute({ path: '/v1/directory-access', method: 'GET' }, async ({ response }) => {
      return send(response, 200, store.directoryGate.catalog());
    }),
    defineRoute(
      { path: /^\/v1\/directory-access\/requests\/([a-f0-9-]{36})\/decision$/u, method: 'POST' },
      async ({ request, response, token }, directoryDecision) => {
        const input = directoryDecisionSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, store.directoryGate.decide(directoryDecision[1], input));
      },
    ),
    defineRoute(
      { path: /^\/v1\/directory-access\/grants\/([a-f0-9-]{36})\/revoke$/u, method: 'POST' },
      async ({ request, response, token }, directoryGrant) => {
        directoryRevokeSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, store.directoryGate.revoke(directoryGrant[1]));
      },
    ),
    defineRoute(
      { path: '/v1/notification-route' },
      async ({ request, response, route, method, token, actor }) => {
        if (method === 'GET') return send(response, 200, store.attention.route(actor.id));
        if (method === 'PUT') {
          const input = attentionRouteRequestSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, store.attention.select(actor.id, input));
        }
      },
    ),
    defineRoute({ path: '/v1/attention', method: 'GET' }, async ({ response, url, actor }) => {
      const input = attentionPageRequestSchema.parse(Object.fromEntries(url.searchParams));
      return send(response, 200, store.attention.page(actor.id, input.after, input.sourceVersion));
    }),
    defineRoute(
      { path: /^\/v1\/attention\/([1-9][0-9]{0,14})$/u, method: 'GET' },
      async ({ response, url, actor }, notice) => {
        const input = attentionSourceRequestSchema.parse(Object.fromEntries(url.searchParams));
        return send(
          response,
          200,
          store.attention.get(actor.id, Number(notice[1]), input.sourceVersion),
        );
      },
    ),
  ];
}
