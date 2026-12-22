import {
  minionDeletionReviewRequestSchema,
  minionDeletionRequestSchema,
} from '../minion-deletion-contracts.js';
import { AppError } from '../store.js';
import {
  createAgentSchema,
  updateAgentSchema,
  memoryRequestSchema,
  stopAgentRequestSchema,
} from '../contracts.js';
import { changeLearningSchema, deleteLearningSchema } from '../learning-contracts.js';
import { changeModelPolicySchema, changeModelDefaultSchema } from '../model-policy-contracts.js';
import { approvePairingRequest } from '../pairing-enrollment.js';
import {
  devicePageRequestSchema,
  openPairingWindowSchema,
  closePairingWindowSchema,
  approvePairingSchema,
} from '../device-contracts.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createIdentityRoutes({
  store,
  runner,
  lifecycle,
  executor,
}: Pick<RouteServices, 'store' | 'runner' | 'lifecycle' | 'executor'>): RouteEntry[] {
  return [
    defineRoute(
      { path: '/v1/minion-deletion-reviews', method: 'POST' },
      async ({ request, response, token }) => {
        const body = minionDeletionReviewRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        if (lifecycle.activeMutations > 1)
          throw new AppError(
            409,
            'Wait for the other app request to finish before reviewing Minion deletion',
          );
        return send(response, 200, store.minionDeletions.review(body));
      },
    ),
    defineRoute(
      { path: '/v1/minion-deletions', method: 'POST' },
      async ({ request, response, token }) => {
        const body = minionDeletionRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        if (lifecycle.activeMutations > 1)
          throw new AppError(
            409,
            'Wait for the other app request to finish before deleting Minions',
          );
        const receipt = store.minionDeletions.remove(body);
        return send(response, receipt.status === 'pending' ? 202 : 200, receipt);
      },
    ),
    defineRoute(
      { path: /^\/v1\/minion-deletions\/([a-f0-9-]{36})$/u, method: 'GET' },
      async ({ response }, match) => send(response, 200, store.minionDeletions.receipt(match[1])),
    ),
    defineRoute({ path: '/v1/agents', method: 'POST' }, async ({ request, response, token }) => {
      const { requestKey, ...fields } = createAgentSchema.parse(await readJson(request));
      store.authenticate(token);
      return send(response, 201, store.createMinion(fields, requestKey));
    }),
    defineRoute(
      { path: /^\/v1\/agents\/([a-f0-9-]{36})$/, method: 'GET' },
      async ({ response }, agentRoute) => {
        return send(response, 200, store.agent(agentRoute[1]));
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/agents\/([a-f0-9-]{36})\/(lifecycle|stop)$/,
        method: 'GET',
        where: (lifecycleRoute) => !!(lifecycleRoute[2] === 'lifecycle'),
      },
      async ({ response }, lifecycleRoute) => {
        return send(response, 200, store.lifecycle(lifecycleRoute[1]));
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/agents\/([a-f0-9-]{36})\/(lifecycle|stop)$/,
        method: 'POST',
        where: (lifecycleRoute) => !!(lifecycleRoute[2] === 'stop'),
      },
      async ({ request, response, token }, lifecycleRoute) => {
        const input = stopAgentRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(
          response,
          200,
          runner.stopAgent(lifecycleRoute[1], input.revision, input.includeQueued),
        );
      },
    ),
    defineRoute(
      { path: /^\/v1\/agents\/([a-f0-9-]{36})$/, method: 'PATCH' },
      async ({ request, response, token }, agentRoute) => {
        const { revision, ...patch } = updateAgentSchema.parse(await readJson(request));
        if (patch.model !== undefined || patch.thinking !== undefined) {
          const models = (await executor.models?.()) ?? [];
          store.authenticate(token);
          const current = store.agent(agentRoute[1]);
          const model = models.find((candidate) => candidate.id === (patch.model ?? current.model));
          if (!model?.thinkingLevels?.includes((patch.thinking ?? current.thinking) as any))
            throw new AppError(400, 'Choose an available model and supported thinking level');
        }
        store.authenticate(token);
        const updated = store.updateAgent(agentRoute[1], revision, patch);
        runner.tick();
        return send(response, 200, updated);
      },
    ),
    defineRoute(
      { path: /^\/v1\/agents\/([a-f0-9-]{36})\/model-default$/u, method: 'PUT' },
      async ({ request, response, token }, modelDefaultRoute) => {
        const fields = changeModelDefaultSchema.parse(await readJson(request));
        const models = (await executor.models?.()) ?? [];
        store.authenticate(token);
        const result = store.modelPolicies.changeDefault(modelDefaultRoute[1], fields, models);
        runner.tick();
        return send(response, 200, result);
      },
    ),
    defineRoute(
      { path: /^\/v1\/agents\/([a-f0-9-]{36})\/model-policy$/u, method: 'GET' },
      async ({ response }, modelPolicyRoute) => {
        return send(response, 200, store.modelPolicies.get(modelPolicyRoute[1]));
      },
    ),
    defineRoute(
      { path: /^\/v1\/agents\/([a-f0-9-]{36})\/model-policy$/u, method: 'PUT' },
      async ({ request, response, token }, modelPolicyRoute) => {
        const fields = changeModelPolicySchema.parse(await readJson(request));
        const models = (await executor.models?.()) ?? [];
        store.authenticate(token);
        return send(response, 200, store.modelPolicies.change(modelPolicyRoute[1], fields, models));
      },
    ),
    defineRoute({ path: '/v1/models', method: 'GET' }, async ({ response, token }) => {
      const models = (await executor.models?.()) ?? [];
      store.authenticate(token);
      return send(response, 200, { models });
    }),
    defineRoute({ path: '/v1/pairing-window' }, async ({ request, response, method, token }) => {
      if (method === 'GET') return send(response, 200, store.pairingWindow());
      if (method === 'POST') {
        const input = openPairingWindowSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, store.openPairingWindow(input.requestKey));
      }
      if (method === 'DELETE') {
        const input = closePairingWindowSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, store.closePairingWindow(input.windowId));
      }
    }),
    defineRoute(
      { path: /^\/v1\/devices\/([a-f0-9-]{36})\/approve$/u, method: 'POST' },
      async ({ request, response, token, actor }, approvePairing) => {
        const input = approvePairingSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, {
          device: approvePairingRequest(store, approvePairing[1], input.code, input.expiresAt),
          currentDeviceId: actor.id,
          installationId: store.installationId,
          serverTime: new Date().toISOString(),
        });
      },
    ),
    defineRoute({ path: '/v1/devices', method: 'GET' }, async ({ response, url, actor }) => {
      const fields = devicePageRequestSchema.parse(Object.fromEntries(url.searchParams));
      return send(response, 200, store.devicePage(actor.id, fields.before));
    }),
    defineRoute(
      { path: /^\/v1\/devices\/([a-f0-9-]{36})$/, method: 'GET' },
      async ({ response, actor }, revoke) => {
        return send(response, 200, {
          device: store.device(revoke[1]),
          currentDeviceId: actor.id,
          installationId: store.installationId,
          serverTime: new Date().toISOString(),
        });
      },
    ),
    defineRoute(
      { path: /^\/v1\/devices\/([a-f0-9-]{36})$/, method: 'DELETE' },
      async ({ response }, revoke) => {
        store.revoke(revoke[1]);
        return send(response, 200, { revoked: true });
      },
    ),
    defineRoute(
      { path: /^\/v1\/agents\/([a-f0-9-]{36})\/memory$/, method: 'GET' },
      async ({ response, url }, memory) => {
        return send(
          response,
          200,
          store.knowledge.page(memory[1], {
            query: url.searchParams.get('q') ?? '',
            kind: url.searchParams.get('kind') ?? 'all',
            originId: url.searchParams.get('originId') ?? undefined,
            before: url.searchParams.get('before') ?? undefined,
          }),
        );
      },
    ),
    defineRoute(
      { path: /^\/v1\/agents\/([a-f0-9-]{36})\/memory$/, method: 'POST' },
      async ({ request, response, token }, memory) => {
        const input = memoryRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        const saved = store.knowledge.createOwner(memory[1], input);
        return send(response, saved.created ? 201 : 200, saved);
      },
    ),
    defineRoute(
      { path: /^\/v1\/learning\/([a-f0-9-]{36})(?:\/(versions))?$/, method: 'GET' },
      async ({ response }, learning) => {
        return send(
          response,
          200,
          learning[2]
            ? { versions: store.knowledge.versionsOwner(learning[1]) }
            : store.knowledge.ownerGet(learning[1]),
        );
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/learning\/([a-f0-9-]{36})(?:\/(versions))?$/,
        method: 'PATCH',
        where: (learning) => !!!learning[2],
      },
      async ({ request, response, token }, learning) => {
        const input = changeLearningSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, store.knowledge.changeOwner(learning[1], input));
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/learning\/([a-f0-9-]{36})(?:\/(versions))?$/,
        method: 'DELETE',
        where: (learning) => !!!learning[2],
      },
      async ({ request, response, token }, learning) => {
        const input = deleteLearningSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, store.knowledge.deleteOwner(learning[1], input));
      },
    ),
  ];
}
