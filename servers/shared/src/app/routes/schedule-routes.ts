import { AppError } from '../store.js';
import {
  createScheduleSchema,
  editScheduleSchema,
  scheduleRevisionRequestSchema,
  activateScheduleSchema,
  schedulePageRequestSchema,
  scheduleLocalTimeRequestSchema,
} from '../schedule-contracts.js';
import { resolveScheduleLocalTime } from '../../scheduler/calendar.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createScheduleRoutes({
  store,
  runner,
  schedules,
}: Pick<RouteServices, 'store' | 'runner' | 'schedules'>): RouteEntry[] {
  return [
    defineRoute({ path: '/v1/schedules', method: 'GET' }, async ({ response, url }) => {
      return send(
        response,
        200,
        store.schedules.page(schedulePageRequestSchema.parse(Object.fromEntries(url.searchParams))),
      );
    }),
    defineRoute({ path: '/v1/schedules', method: 'POST' }, async ({ request, response, token }) => {
      const input = createScheduleSchema.parse(await readJson(request));
      return send(
        response,
        201,
        store.schedules.create(input, () => {
          store.authenticate(token);
        }),
      );
    }),
    defineRoute(
      { path: '/v1/schedules/resolve-time', method: 'POST' },
      async ({ request, response, token }) => {
        const input = scheduleLocalTimeRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        try {
          return send(
            response,
            200,
            resolveScheduleLocalTime(input.localDate, input.localTime, input.timeZone),
          );
        } catch (error) {
          if (error instanceof RangeError) throw new AppError(400, error.message);
          throw error;
        }
      },
    ),
    defineRoute(
      { path: /^\/v1\/schedule-reviews\/([a-f0-9-]{36})$/u, method: 'GET' },
      async ({ response, actor }, scheduleReviewRoute) => {
        return send(response, 200, schedules.reviews.get(scheduleReviewRoute[1], actor.id));
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/schedules\/([a-f0-9-]{36})(?:\/(occurrences|reviews|activate|pause|archive|stop|run-now))?$/u,
      },
      async ({ request, response, url, method, token, actor }, scheduleRoute) => {
        const id = scheduleRoute[1],
          action = scheduleRoute[2];
        const reauthorize = () => {
          store.authenticate(token);
        };
        if (method === 'GET' && !action) return send(response, 200, store.schedules.get(id));
        if (method === 'PATCH' && !action) {
          const input = editScheduleSchema.parse(await readJson(request));
          return send(response, 200, store.schedules.edit(id, input, reauthorize));
        }
        if (method === 'GET' && action === 'occurrences')
          return send(
            response,
            200,
            store.schedules.occurrences.page(id, url.searchParams.get('before') ?? undefined),
          );
        if (method === 'POST' && action === 'reviews')
          return send(
            response,
            200,
            await schedules.reviews.create(
              id,
              actor.id,
              scheduleRevisionRequestSchema.parse(await readJson(request)),
              reauthorize,
            ),
          );
        if (method === 'POST' && action === 'activate')
          return send(
            response,
            200,
            await schedules.activate(
              id,
              actor.id,
              activateScheduleSchema.parse(await readJson(request)),
              reauthorize,
            ),
          );
        if (method === 'POST' && action === 'run-now') {
          const result = await schedules.runNow(
            id,
            scheduleRevisionRequestSchema.parse(await readJson(request)),
            reauthorize,
          );
          runner.tick();
          return send(response, 202, result);
        }
        if (method === 'POST' && ['pause', 'archive', 'stop'].includes(action)) {
          const input = scheduleRevisionRequestSchema.parse(await readJson(request));
          return send(
            response,
            200,
            schedules.control(id, action as 'pause' | 'archive' | 'stop', input, reauthorize),
          );
        }
      },
    ),
  ];
}
