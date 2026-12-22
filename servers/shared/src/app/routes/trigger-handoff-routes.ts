import { AppError } from '../store.js';
import {
  activateTriggerHandoffSchema,
  controlTriggerHandoffSchema,
  createTriggerHandoffSchema,
  reviewTriggerHandoffSchema,
} from '../trigger-handoff-contracts.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createTriggerHandoffRoutes({
  store,
  triggerHandoffs,
}: Pick<RouteServices, 'store' | 'triggerHandoffs'>): RouteEntry[] {
  return [
    defineRoute({ path: '/v1/trigger-handoffs', method: 'POST' }, async ({ request, response, token, actor }) => {
      const input = createTriggerHandoffSchema.parse(await readJson(request));
      store.authenticate(token);
      return send(response, 201, triggerHandoffs.createDraft(input, actor.id));
    }),
    defineRoute(
      {
        path: /^\/v1\/trigger-handoffs\/([a-f0-9-]{36})(?:\/(reviews|activate|pause|archive))?$/u,
      },
      async ({ request, response, method, token, actor }, match) => {
        const id = match[1];
        const action = match[2];
        if (method === 'GET' && !action) {
          return send(response, 200, triggerHandoffs.get(id));
        }
        if (method === 'POST' && action === 'reviews') {
          const input = reviewTriggerHandoffSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, await triggerHandoffs.review(id, actor.id, input));
        }
        if (method === 'POST' && action === 'activate') {
          const input = activateTriggerHandoffSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, await triggerHandoffs.activate(id, actor.id, input));
        }
        if (method === 'POST' && action === 'pause') {
          const input = controlTriggerHandoffSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, triggerHandoffs.pause(id, actor.id, input));
        }
        if (method === 'POST' && action === 'archive') {
          const input = controlTriggerHandoffSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, triggerHandoffs.archive(id, actor.id, input));
        }
        throw new AppError(405, 'Unsupported trigger handoff operation');
      },
    ),
  ];
}
