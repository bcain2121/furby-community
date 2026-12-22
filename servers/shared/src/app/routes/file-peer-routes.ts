import { activeRunProgress } from '../run-activity.js';
import { z } from 'zod';
import { AppError } from '../store.js';
import { APP_LIMITS, completeCompanionSetupSchema, appearanceCropSchema } from '../contracts.js';
import { createAccessSchema, updateAccessSchema, revokeAccessSchema } from '../access-contracts.js';
import { revokeAttachmentSchema } from '../attachment-contracts.js';
import { searchRequestSchema } from '../search-contracts.js';
import {
  peerLinkPageRequestSchema,
  createPeerLinkSchema,
  changePeerLinkSchema,
  revokePeerLinkSchema,
} from '../peer-contracts.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createFilePeerRoutes({
  store,
  artifactRoutes,
  voiceRoutes,
  tasks,
  access,
  broker,
  images,
}: Pick<
  RouteServices,
  'store' | 'artifactRoutes' | 'voiceRoutes' | 'tasks' | 'access' | 'broker' | 'images'
>): RouteEntry[] {
  let incomingImages = 0;
  return [
    defineRoute(
      { path: () => true, name: 'artifacts delegate' },
      async ({ request, response, url, token }) => {
        return await artifactRoutes.handle(request, response, url, token, send);
      },
    ),
    defineRoute(
      { path: () => true, name: 'voice delegate' },
      async ({ request, response, url, token }) => {
        return await voiceRoutes.handle(request, response, url, token, send);
      },
    ),
    defineRoute({ path: '/v1/search', method: 'GET' }, async ({ response, url }) => {
      return send(
        response,
        200,
        store.search.page(searchRequestSchema.parse(Object.fromEntries(url.searchParams))),
      );
    }),
    defineRoute(
      { path: /^\/v1\/peer-conversations\/([a-f0-9-]{36})$/u, method: 'GET' },
      async ({ response }, peerConversationRoute) => {
        return send(response, 200, store.peers.ownerGet(peerConversationRoute[1]));
      },
    ),
    defineRoute({ path: '/v1/peer-links', method: 'GET' }, async ({ response, url }) => {
      return send(
        response,
        200,
        store.peerLinks.page(peerLinkPageRequestSchema.parse(Object.fromEntries(url.searchParams))),
      );
    }),
    defineRoute(
      { path: '/v1/peer-links', method: 'POST' },
      async ({ request, response, token }) => {
        const fields = createPeerLinkSchema.parse(await readJson(request));
        store.authenticate(token);
        const accepted = store.peerLinks.createOwner(fields);
        return send(response, accepted.replayed ? 200 : 201, accepted);
      },
    ),
    defineRoute(
      { path: /^\/v1\/peer-links\/([a-f0-9-]{36})$/u, method: 'GET' },
      async ({ response }, peerLinkRoute) => {
        return send(response, 200, store.peerLinks.get(peerLinkRoute[1]));
      },
    ),
    defineRoute(
      { path: /^\/v1\/peer-links\/([a-f0-9-]{36})$/u, method: 'PATCH' },
      async ({ request, response, token }, peerLinkRoute) => {
        const fields = changePeerLinkSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, store.peerLinks.changeOwner(peerLinkRoute[1], fields));
      },
    ),
    defineRoute(
      { path: /^\/v1\/peer-links\/([a-f0-9-]{36})$/u, method: 'DELETE' },
      async ({ request, response, token }, peerLinkRoute) => {
        const fields = revokePeerLinkSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, store.peerLinks.revokeOwner(peerLinkRoute[1], fields));
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/threads\/([a-f0-9-]{36})\/attachments(?:\/([a-f0-9-]{36}))?$/u,
        method: 'GET',
        where: (references) => !!!references[2],
      },
      async ({ response, url }, references) => {
        return send(
          response,
          200,
          store.attachments.page(references[1], url.searchParams.get('before') ?? undefined),
        );
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/threads\/([a-f0-9-]{36})\/attachments(?:\/([a-f0-9-]{36}))?$/u,
        method: 'DELETE',
        where: (references) => !!references[2],
      },
      async ({ request, response, token }, references) => {
        const fields = revokeAttachmentSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(
          response,
          200,
          store.attachments.revoke(references[1], references[2], fields.revision),
        );
      },
    ),
    defineRoute({ path: '/v1/companion-setup', method: 'GET' }, async ({ response }) => {
      return send(response, 200, store.companionSetup.read());
    }),
    defineRoute(
      { path: '/v1/companion-setup', method: 'PUT' },
      async ({ request, response, token }) => {
        const fields = completeCompanionSetupSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, store.companionSetup.complete(fields));
      },
    ),
    defineRoute({ path: '/v1/snapshot', method: 'GET' }, async ({ response }) => {
      store.pruneEvents();
      const snapshot = store.db.transaction(() => ({
        installationId: store.installationId,
        cursor: store.cursor(),
        agents: store.agents(),
        threads: store.threads(),
        runs: store.runSummaries(),
        tasks: tasks.snapshot(),
        companionSetup: store.companionSetup.read(),
        progress: activeRunProgress(store),
      }))();
      return send(response, 200, snapshot);
    }),
    defineRoute({ path: '/v1/agents', method: 'GET' }, async ({ response }) => {
      return send(response, 200, { agents: store.agents() });
    }),
    defineRoute({ path: '/v1/workspace-access', method: 'GET' }, async ({ response, url }) => {
      return send(response, 200, {
        grants: access.list(url.searchParams.get('agentId') ?? undefined),
      });
    }),
    defineRoute(
      { path: '/v1/workspace-access', method: 'POST' },
      async ({ request, response, token }) => {
        const input = createAccessSchema.parse(await readJson(request));
        store.authenticate(token);
        const admitted = access.createOwner(input);
        return send(response, admitted.created ? 201 : 200, admitted);
      },
    ),
    defineRoute(
      { path: /^\/v1\/workspace-access\/([a-f0-9-]{36})$/, method: 'PATCH' },
      async ({ request, response, token }, accessRoute) => {
        const input = updateAccessSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, access.updateOwner(accessRoute[1], input));
      },
    ),
    defineRoute(
      { path: /^\/v1\/workspace-access\/([a-f0-9-]{36})$/, method: 'DELETE' },
      async ({ request, response, token }, accessRoute) => {
        const { revision } = revokeAccessSchema.parse(await readJson(request));
        store.authenticate(token);
        return send(response, 200, access.revokeOwner(accessRoute[1], revision));
      },
    ),
    defineRoute(
      { path: /^\/v1\/runs\/([a-f0-9-]{36})\/file-effects$/, method: 'GET' },
      async ({ response }, effectsRoute) => {
        return send(response, 200, { effects: broker.effects(effectsRoute[1]) });
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/file-effects\/([a-f0-9-]{36})(?:\/(reconcile))?$/,
        method: 'GET',
        where: (effectRoute) => !!!effectRoute[2],
      },
      async ({ response }, effectRoute) => {
        return send(response, 200, broker.effect(effectRoute[1]));
      },
    ),
    defineRoute(
      {
        path: /^\/v1\/file-effects\/([a-f0-9-]{36})(?:\/(reconcile))?$/,
        method: 'POST',
        where: (effectRoute) => !!(effectRoute[2] === 'reconcile'),
      },
      async ({ response, token }, effectRoute) => {
        return send(
          response,
          200,
          await broker.reconcileOwner(effectRoute[1], () => {
            store.authenticate(token);
          }),
        );
      },
    ),
    defineRoute(
      { path: /^\/v1\/agents\/([a-f0-9-]{36})\/appearance-images$/, method: 'POST' },
      async ({ request, response, url, token }, appearanceUpload) => {
        store.agent(appearanceUpload[1]);
        const requestKey = z.uuid().parse(url.searchParams.get('requestKey'));
        const crop = appearanceCropSchema.parse(
          Object.fromEntries(
            ['horizontal', 'vertical', 'zoom']
              .filter((k) => url.searchParams.has(k))
              .map((k) => [k, url.searchParams.get(k)]),
          ),
        );
        const mime = request.headers['content-type'] ?? '';
        if (!['image/png', 'image/jpeg', 'image/webp'].includes(mime))
          throw new AppError(415, 'Use image/png, image/jpeg or image/webp');
        if (Number(request.headers['content-length'] ?? 0) > APP_LIMITS.appearanceUploadBytes)
          throw new AppError(413, 'Image exceeds the 8 MiB upload limit');
        if (incomingImages >= APP_LIMITS.appearanceWorkers)
          throw new AppError(429, 'Image uploads are busy. Try again shortly.');
        incomingImages++;
        try {
          let size = 0;
          const chunks: Buffer[] = [];
          for await (const chunk of request) {
            size += chunk.length;
            if (size > APP_LIMITS.appearanceUploadBytes)
              throw new AppError(413, 'Image exceeds the 8 MiB upload limit');
            chunks.push(chunk);
          }
          store.authenticate(token);
          const uploaded = await images.upload(
            appearanceUpload[1],
            requestKey,
            Buffer.concat(chunks),
            mime,
            crop,
            () => {
              store.authenticate(token);
            },
          );
          store.authenticate(token);
          return send(response, 201, uploaded);
        } finally {
          incomingImages--;
        }
      },
    ),
    defineRoute(
      { path: /^\/v1\/appearance-images\/([a-f0-9-]{36})$/, method: 'GET' },
      async ({ response }, appearanceInfo) => {
        return send(response, 200, images.describeImage(appearanceInfo[1]));
      },
    ),
    defineRoute(
      { path: /^\/v1\/appearance-images\/([a-f0-9-]{36})\/(avatar|original)$/, method: 'GET' },
      async ({ response, token }, appearanceDownload) => {
        const bytes = await images.read(
          appearanceDownload[1],
          appearanceDownload[2] as 'avatar' | 'original',
        );
        store.authenticate(token);
        response
          .writeHead(200, {
            'Content-Type': 'image/png',
            'Content-Length': bytes.length,
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
          })
          .end(bytes);
        return true;
      },
    ),
  ];
}
