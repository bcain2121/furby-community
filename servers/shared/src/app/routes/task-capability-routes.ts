import type { AppStore } from '../store.js';
import type { TaskCapabilityRequests } from '../task-capability-requests.js';
import { taskCapabilityDecisionSchema } from '../task-capability-contracts.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';

/** Inert until registered. No model-accessible grant endpoint and no secret values accepted. */
export function createTaskCapabilityRoutes({
  store, capabilityRequests,
}: { store: AppStore; capabilityRequests: TaskCapabilityRequests }): RouteEntry[] {
  return [
    defineRoute({ path: /^\/v1\/task-capability-requests\/([a-f0-9-]{36})$/u, method: 'GET' },
      async ({ response, token }, match) => {
        const actor = store.authenticate(token);
        return send(response, 200, capabilityRequests.getForOwner(match[1], actor.id));
      }),
    defineRoute({ path: /^\/v1\/task-capability-requests\/([a-f0-9-]{36})\/decision$/u, method: 'POST' },
      async ({ request, response, token }, match) => {
        const input = taskCapabilityDecisionSchema.parse(await readJson(request));
        const actor = store.authenticate(token);
        const result = capabilityRequests.decide(match[1], input, actor.id);
        return send(response, result.accepted ? 202 : 200, result);
      }),
  ];
}
