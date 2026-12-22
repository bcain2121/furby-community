import { AppError } from '../store.js';
import {
  startProviderAuthSchema,
  providerInputSchema,
  providerRefreshSchema,
  providerTestRequestSchema,
} from '../provider-contracts.js';
import {
  CONNECTION_LIMITS,
  importConnectionsSchema,
  changeConnectionSchema,
  connectionActionSchema,
  approveConnectionSchema,
  startConnectionOperationSchema,
} from '../connection-contracts.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createConnectionRoutes({
  store,
  providers,
  connections,
  connectionOperations,
}: Pick<
  RouteServices,
  'store' | 'providers' | 'connections' | 'connectionOperations'
>): RouteEntry[] {
  return [
    defineRoute({ path: '/v1/connections' }, async ({ request, response, method, token }) => {
      if (!connections)
        throw new AppError(422, 'Native app connections are unavailable on this executor');
      if (method === 'GET')
        return send(response, 200, { ...connections.catalog(), limits: CONNECTION_LIMITS });
      if (method === 'POST') {
        const input = importConnectionsSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, connections.import(input));
      }
    }),
    defineRoute(
      { path: '/v1/connections/validate', method: 'POST' },
      async ({ request, response, token }) => {
        if (!connections)
          throw new AppError(422, 'Native app connections are unavailable on this executor');
        const input = importConnectionsSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, input);
      },
    ),
    defineRoute(
      { path: /^\/v1\/chat-connection-requests\/([a-f0-9-]{36})\/save$/u, method: 'POST' },
      async ({ request, response, token }, chatConnectionSave) => {
        if (!connections) throw new AppError(422, 'Native app connections are unavailable');
        const input = importConnectionsSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, connections.chatRequests.save(chatConnectionSave[1], input));
      },
    ),
    defineRoute(
      { path: /^\/v1\/connections\/([a-f0-9-]{36})(?:\/(actions|access|operations))?$/u },
      async ({ request, response, method, token, actor }, connection) => {
        if (!connections || !connectionOperations)
          throw new AppError(422, 'Native app connections are unavailable on this executor');
        if (method === 'GET' && !connection[2])
          return send(response, 200, connections.get(connection[1]));
        if (method === 'PATCH' && !connection[2]) {
          const input = changeConnectionSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, connections.change(connection[1], input));
        }
        if (method === 'POST' && connection[2] === 'actions') {
          const input = connectionActionSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, connections.action(connection[1], input));
        }
        if (method === 'PUT' && connection[2] === 'access') {
          const input = approveConnectionSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, connections.approve(connection[1], input));
        }
        if (method === 'POST' && connection[2] === 'operations') {
          const input = startConnectionOperationSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, connectionOperations.start(connection[1], actor.id, input));
        }
      },
    ),
    defineRoute(
      { path: /^\/v1\/connection-operations\/([a-f0-9-]{36})(?:\/(input|cancel))?$/u },
      async ({ request, response, method, token, actor }, connectionOperation) => {
        if (!connectionOperations)
          throw new AppError(422, 'Native app connections are unavailable on this executor');
        if (method === 'GET' && !connectionOperation[2])
          return send(response, 200, connectionOperations.get(connectionOperation[1], actor.id));
        if (method === 'POST' && connectionOperation[2] === 'cancel')
          return send(response, 200, connectionOperations.cancel(connectionOperation[1], actor.id));
        if (method === 'POST' && connectionOperation[2] === 'input') {
          const input = providerInputSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(
            response,
            200,
            connectionOperations.input(
              connectionOperation[1],
              actor.id,
              input.promptId,
              input.value,
            ),
          );
        }
      },
    ),
    defineRoute({ path: '/v1/providers', method: 'GET' }, async ({ response, token }) => {
      if (!providers)
        throw new AppError(422, 'Provider administration is unavailable on this runtime');
      const result = await providers.catalog();
      store.authenticate(token);
      return send(response, 200, result);
    }),
    defineRoute(
      { path: '/v1/providers/refresh', method: 'POST' },
      async ({ request, response, token }) => {
        if (!providers)
          throw new AppError(422, 'Provider administration is unavailable on this runtime');
        const input = providerRefreshSchema.parse(await readJson(request));
        store.authenticate(token);
        const result = await providers.refresh(input.providerId);
        store.authenticate(token);
        return send(response, 200, result);
      },
    ),
    defineRoute(
      { path: '/v1/provider-tests', method: 'POST' },
      async ({ request, response, token, actor }) => {
        if (!providers)
          throw new AppError(422, 'Provider administration is unavailable on this runtime');
        const input = providerTestRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        const result = await providers.test(actor.id, input, () => {
          store.authenticate(token);
        });
        store.authenticate(token);
        return send(response, 200, result);
      },
    ),
    defineRoute(
      { path: /^\/v1\/provider-tests\/([a-f0-9-]{36})(?:\/(cancel))?$/u },
      async ({ response, method }, providerTest) => {
        if (!providers)
          throw new AppError(422, 'Provider administration is unavailable on this runtime');
        if (method === 'GET' && !providerTest[2])
          return send(response, 200, providers.testResult(providerTest[1]));
        if (method === 'POST' && providerTest[2])
          return send(response, 200, providers.cancelTest(providerTest[1]));
      },
    ),
    defineRoute(
      { path: '/v1/provider-setups', method: 'POST' },
      async ({ request, response, token, actor }) => {
        if (!providers)
          throw new AppError(422, 'Provider administration is unavailable on this runtime');
        const input = startProviderAuthSchema.parse(await readJson(request));
        store.authenticate(token);
        const result = await providers.start(actor.id, input, () => {
          store.authenticate(token);
        });
        store.authenticate(token);
        return send(response, 200, result);
      },
    ),
    defineRoute(
      { path: /^\/v1\/provider-setups\/([a-f0-9-]{36})(?:\/(input|cancel))?$/u },
      async ({ request, response, method, token, actor }, providerSetup) => {
        if (!providers)
          throw new AppError(422, 'Provider administration is unavailable on this runtime');
        if (method === 'GET' && !providerSetup[2])
          return send(response, 200, providers.get(providerSetup[1], actor.id));
        if (method === 'POST' && providerSetup[2] === 'cancel')
          return send(response, 200, providers.cancel(providerSetup[1], actor.id));
        if (method === 'POST' && providerSetup[2] === 'input') {
          const input = providerInputSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(
            response,
            200,
            providers.input(providerSetup[1], actor.id, input.promptId, input.value),
          );
        }
      },
    ),
  ];
}
