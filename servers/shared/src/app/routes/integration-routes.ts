import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { APP_PROTOCOL } from '../contracts.js';
import { extensionRequestSchema } from '../extension-contracts.js';
import { editComposioActionSchema, approveComposioActionSchema } from '../composio-actions.js';
import { composioRequestSchema } from '../composio-contracts.js';
import { z } from 'zod';
import { AppError } from '../store.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createIntegrationRoutes({
  store,
  fixture,
  plugins,
  integrations,
}: Pick<RouteServices, 'store' | 'fixture' | 'plugins' | 'integrations'>): RouteEntry[] {
  return [
    defineRoute({ path: '/v1/plugins', method: 'GET' }, async ({ response, url }) => {
      if (!plugins) throw new AppError(422, 'Plugin inventory is unavailable');
      const q = url.searchParams.get('q') ?? '';
      const kind = url.searchParams.get('kind') ?? undefined;
      const offset = Number(url.searchParams.get('offset') ?? 0);
      if (
        q.length > 200 ||
        (kind && !['skill', 'extension', 'built-in'].includes(kind)) ||
        !Number.isSafeInteger(offset) ||
        offset < 0 ||
        offset > 10000
      )
        throw new AppError(400, 'Invalid plugin query');
      return send(response, 200, plugins.list(q, kind, offset));
    }),
    defineRoute({ path: '/v1/extensions' }, async ({ request, response, method, token, actor }) => {
      if (fixture)
        throw new AppError(422, 'Extension execution is unavailable in the offline preview');
      if (method === 'GET') return send(response, 200, store.extensions.catalog());
      if (method === 'POST') {
        const input = extensionRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        const result = await store.extensions.perform(
          'device:' + actor.id,
          input.requestKey,
          input.operation,
          () => {
            store.authenticate(token);
          },
        );
        return send(response, 200, result);
      }
    }),
    defineRoute(
      { path: /^\/v1\/plugins\/([a-f0-9]{64})$/u, method: 'GET' },
      async ({ response }, plugin) => {
        if (!plugins) throw new AppError(422, 'Plugin inventory is unavailable');
        return send(response, 200, plugins.detail(plugin[1]));
      },
    ),
    defineRoute({ path: '/v1/integrations/routes', method: 'GET' }, async ({ response }) => {
      return send(response, 200, store.integrationRoutes.list());
    }),
    defineRoute(
      { path: /^\/v1\/integrations\/logos\/([a-z0-9_]{1,80})$/u, method: 'GET' },
      async ({ response }, logo) => {
        const file = fileURLToPath(
          new URL('../../../assets/integrations/logos/' + logo[1] + '.png', import.meta.url),
        );
        let bytes: Buffer;
        try {
          bytes = fs.readFileSync(file);
        } catch {
          throw new AppError(404, 'Integration logo is unavailable');
        }
        if (bytes.length > 256 * 1024)
          throw new AppError(500, 'Integration logo exceeds limit');
        response
          .writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': String(bytes.length),
            'Cache-Control': 'private, max-age=86400',
            'X-Content-Type-Options': 'nosniff',
            'X-Furby-Protocol': String(APP_PROTOCOL),
          })
          .end(bytes);
        return true;
      },
    ),
    defineRoute(
      { path: '/v1/integrations/composio/status', method: 'GET' },
      async ({ response }) => {
        if (!integrations) throw new AppError(422, 'Integration setup is unavailable');
        return send(response, 200, integrations.status());
      },
    ),
    defineRoute(
      { path: '/v1/integrations/composio/catalog', method: 'GET' },
      async ({ response, url }) => {
        if (!integrations) throw new AppError(422, 'Integration setup is unavailable');
        const query = z
          .object({
            q: z.string().max(200).optional(),
            cursor: z.string().max(2048).optional(),
            category: z.string().max(100).optional(),
            connected: z.enum(['true', 'false']).optional(),
          })
          .strict()
          .parse(Object.fromEntries(url.searchParams));
        return send(
          response,
          200,
          await integrations.sdk.catalog(
            query.q ?? '',
            query.cursor,
            undefined,
            query.category,
            query.connected === 'true',
          ),
        );
      },
    ),
    defineRoute(
      { path: '/v1/integrations/composio', method: 'POST' },
      async ({ request, response, token, actor }) => {
        if (!integrations) throw new AppError(422, 'Integration setup is unavailable');
        const input = composioRequestSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, integrations.start(actor.id, input));
      },
    ),
    defineRoute(
      { path: /^\/v1\/integrations\/composio\/actions\/([a-f0-9-]{36})(?:\/(approve|decline))?$/u },
      async ({ request, response, method, token, actor }, appAction) => {
        if (!integrations) throw new AppError(422, 'Composio is unavailable');
        const id = appAction[1];
        if (method === 'GET' && !appAction[2])
          return send(response, 200, integrations.actions.get(id));
        if (method === 'PATCH' && !appAction[2]) {
          const input = editComposioActionSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, integrations.actions.edit(id, input));
        }
        if (method === 'POST' && appAction[2] === 'approve') {
          const input = approveComposioActionSchema.parse(await readJson(request));
          return send(
            response,
            200,
            await integrations.actions.approve(id, actor.id, input, () => {
              store.authenticate(token);
            }),
          );
        }
        if (method === 'POST' && appAction[2] === 'decline') {
          const input = z
            .object({ revision: z.number().int().positive() })
            .strict()
            .parse(await readJson(request));
          store.authenticate(token);
          return send(response, 200, integrations.actions.decline(id, input.revision));
        }
      },
    ),
    defineRoute(
      { path: /^\/v1\/integrations\/composio\/([a-f0-9-]{36})$/u, method: 'GET' },
      async ({ response, actor }, integration) => {
        if (!integrations) throw new AppError(422, 'Integration setup is unavailable');
        return send(response, 200, integrations.get(integration[1], actor.id));
      },
    ),
  ];
}
