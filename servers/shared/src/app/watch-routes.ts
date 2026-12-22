import { z } from 'zod';
import type { AppStore } from './store.js';
import type { WatchRules } from './watch-rules.js';
import {
  createWatchSchema,
  editWatchSchema,
  watchPageRequestSchema,
  watchReviewRequestSchema,
  activateWatchSchema,
  watchRevisionRequestSchema,
} from './watch-contracts.js';

export class WatchRoutes {
  constructor(
    readonly store: AppStore,
    readonly rules: WatchRules,
  ) {}
  async handle(
    route: string,
    method: string,
    query: URLSearchParams,
    deviceId: string,
    reauthorize: () => void,
    body: () => Promise<unknown>,
  ) {
    if (route === '/v1/watches') {
      if (method === 'GET')
        return {
          status: 200,
          body: this.store.watches.page(watchPageRequestSchema.parse(Object.fromEntries(query))),
        };
      if (method === 'POST') {
        const input = createWatchSchema.parse(await body());
        reauthorize();
        return { status: 201, body: this.store.watches.create(deviceId, input) };
      }
    }
    const review = route.match(/^\/v1\/watch-reviews\/([a-f0-9-]{36})$/u);
    if (review && method === 'GET')
      return { status: 200, body: this.rules.getReview(review[1], deviceId) };
    const match = route.match(
      /^\/v1\/watches\/([a-f0-9-]{36})(?:\/(reviews|activate|pause|resume|revoke|archive|stop|history|observations|analysis))?$/u,
    );
    if (!match) return;
    const id = match[1],
      action = match[2];
    if (method === 'GET' && !action) return { status: 200, body: this.store.watches.get(id) };
    if (
      method === 'GET' &&
      (action === 'history' || action === 'observations' || action === 'analysis')
    ) {
      const input = z
        .object({ before: z.uuid().optional() })
        .strict()
        .parse(Object.fromEntries(query));
      return {
        status: 200,
        body:
          action === 'history'
            ? this.store.watches.history(id, input.before)
            : action === 'analysis'
              ? this.store.watchAnalysis.page(id, input.before)
              : this.store.watches.observations(id, input.before),
      };
    }
    if (method === 'PATCH' && !action) {
      const input = editWatchSchema.parse(await body());
      reauthorize();
      return { status: 200, body: this.store.watches.edit(id, deviceId, input) };
    }
    if (method === 'POST' && action === 'reviews') {
      const input = watchReviewRequestSchema.parse(await body());
      const value = await this.rules.prepareReview(id, deviceId, input, reauthorize);
      return { status: 200, body: value };
    }
    if (method === 'POST' && action === 'activate') {
      const input = activateWatchSchema.parse(await body());
      const value = await this.rules.prepareActivation(id, deviceId, input, reauthorize);
      return { status: 200, body: value };
    }
    if (method === 'POST' && action === 'resume') {
      const input = watchRevisionRequestSchema.parse(await body());
      reauthorize();
      return { status: 200, body: this.rules.resume(id, deviceId, input) };
    }
    if (
      method === 'POST' &&
      (action === 'pause' || action === 'revoke' || action === 'archive' || action === 'stop')
    ) {
      const input = watchRevisionRequestSchema.parse(await body());
      reauthorize();
      return { status: 200, body: this.rules.control(id, deviceId, action, input) };
    }
  }
}
