import { telegramStatus } from '../telegram-channel.js';
import { telegramInputHistory, telegramDeliveryHistory } from '../telegram-channel-journal.js';
import {
  telegramInputPageRequestSchema,
  telegramDeliveryPageRequestSchema,
} from '../telegram-channel-contracts.js';
import {
  createTelegramControlReviewSchema,
  createTelegramControlSchema,
} from '../telegram-control-contracts.js';
import { createRestartReviewSchema, createServiceRestartSchema } from '../service-contracts.js';
import { AppError } from '../store.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createServiceRoutes({
  store,
  currentRuntime,
  getTelegram,
  telegramConfigured,
  telegramControls,
  service,
  runtimeBuild,
  lifecycle,
}: Pick<
  RouteServices,
  | 'store'
  | 'currentRuntime'
  | 'getTelegram'
  | 'telegramConfigured'
  | 'telegramControls'
  | 'service'
  | 'runtimeBuild'
  | 'lifecycle'
>): RouteEntry[] {
  return [
    defineRoute({ path: '/v1/session/refresh', method: 'POST' }, async ({ response, token }) => {
      return send(response, 200, store.renew(token));
    }),
    defineRoute({ path: '/v1/runtime', method: 'GET' }, async ({ response }) => {
      return send(response, 200, currentRuntime());
    }),
    defineRoute({ path: '/v1/channels/telegram', method: 'GET' }, async ({ response }) => {
      return send(
        response,
        200,
        getTelegram()?.status() ?? telegramStatus(store, undefined, telegramConfigured),
      );
    }),
    defineRoute(
      { path: '/v1/channels/telegram/inputs', method: 'GET' },
      async ({ response, url }) => {
        const input = telegramInputPageRequestSchema.parse(Object.fromEntries(url.searchParams));
        return send(response, 200, telegramInputHistory(store, input.before, process.env));
      },
    ),
    defineRoute(
      { path: '/v1/channels/telegram/deliveries', method: 'GET' },
      async ({ response, url }) => {
        const input = telegramDeliveryPageRequestSchema.parse(Object.fromEntries(url.searchParams));
        return send(
          response,
          200,
          telegramDeliveryHistory(store, input.before, input.controlVersion),
        );
      },
    ),
    defineRoute(
      { path: '/v1/channels/telegram/delivery-reviews', method: 'POST' },
      async ({ request, response, token, actor }) => {
        const input = createTelegramControlReviewSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, telegramControls!.review(actor.id, input));
      },
    ),
    defineRoute(
      { path: '/v1/channels/telegram/delivery-controls', method: 'POST' },
      async ({ request, response, token, actor }) => {
        const input = createTelegramControlSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, telegramControls!.create(actor.id, input));
      },
    ),
    defineRoute(
      { path: /^\/v1\/channels\/telegram\/control-requests\/([a-f0-9-]{36})$/, method: 'GET' },
      async ({ response, actor }, telegramControl) => {
        return send(response, 200, telegramControls!.byRequest(telegramControl[1], actor.id));
      },
    ),
    defineRoute({ path: '/v1/service', method: 'GET' }, async ({ response, url }) => {
      if (
        runtimeBuild &&
        runtimeBuild.stateGeneration >= 3 &&
        !(Number(url.searchParams.get('readerGeneration')) >= runtimeBuild.stateGeneration)
      )
        throw new AppError(
          409,
          'Update Furby to inspect this backend generation. Pairing and saved work are retained.',
          'service_client_update',
        );
      return send(response, 200, service.status(currentRuntime()));
    }),
    defineRoute({ path: '/v1/service/doctor', method: 'GET' }, async ({ response }) => {
      return send(response, 200, service.doctor());
    }),
    defineRoute(
      { path: '/v1/service/restart-reviews', method: 'POST' },
      async ({ request, response, token, actor }) => {
        const fields = createRestartReviewSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, service.review(actor.id, fields, currentRuntime().work));
      },
    ),
    defineRoute(
      { path: '/v1/service/restarts', method: 'POST' },
      async ({ request, response, token, actor }) => {
        const fields = createServiceRestartSchema.parse(await readJson(request));
        store.authenticate(token);
        const accepted = service.create(actor.id, fields, () => lifecycle.activeMutations === 1);
        if (accepted.command.status === 'accepted') {
          lifecycle.quiescing = true;
          send(response, accepted.created ? 202 : 200, accepted);
          setImmediate(() => {
            void service
              .dispatch(accepted.command.id, () => lifecycle.stopServer(accepted.command.id))
              .catch(() => {
                /* Concurrent shutdown owns this receipt; startup reconciles it. */
              })
              .finally(() => {
                if (!lifecycle.stopped) lifecycle.quiescing = false;
              });
          });
          return true;
        }
        return send(response, 200, accepted);
      },
    ),
    defineRoute(
      { path: /^\/v1\/service\/(restarts|restart-requests)\/([a-f0-9-]{36})$/u, method: 'GET' },
      async ({ response, actor }, serviceReceipt) => {
        return send(
          response,
          200,
          serviceReceipt[1] === 'restarts'
            ? service.get(serviceReceipt[2], actor.id)
            : service.byRequest(serviceReceipt[2], actor.id),
        );
      },
    ),
  ];
}
