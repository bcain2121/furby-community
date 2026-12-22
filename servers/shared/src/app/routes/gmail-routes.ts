import { z } from 'zod';
import { AppError } from '../store.js';
import { providerInputSchema } from '../provider-contracts.js';
import { startGmailAuthSchema } from '../gmail-contracts.js';
import {
  createGmailDraftSchema,
  editGmailDraftSchema,
  gmailRevisionRequestSchema,
  gmailActionRequestSchema,
  gmailDraftPageRequestSchema,
} from '../gmail-draft-contracts.js';
import { defineRoute, readJson, send, type RouteEntry } from '../http-routing.js';
import type { RouteServices } from '../route-services.js';

export function createGmailRoutes({
  store,
  gmailAuthorization,
  gmailActions,
}: Pick<RouteServices, 'store' | 'gmailAuthorization' | 'gmailActions'>): RouteEntry[] {
  return [
    defineRoute({ path: '/v1/gmail', method: 'GET' }, async ({ response }) => {
      return send(response, 200, gmailAuthorization.catalog());
    }),
    defineRoute(
      { path: '/v1/gmail/authorizations', method: 'POST' },
      async ({ request, response, token, actor }) => {
        const input = startGmailAuthSchema.parse(await readJson(request));
        store.authenticate(token);
        if (gmailActions.busy())
          throw new AppError(
            409,
            'Wait for the current Gmail action worker to finish before signing in',
          );
        return send(response, 200, gmailAuthorization.start(actor.id, input));
      },
    ),
    defineRoute(
      { path: /^\/v1\/gmail\/authorizations\/([a-f0-9-]{36})(?:\/(input|cancel))?$/u },
      async ({ request, response, method, token, actor }, googleAuth) => {
        if (method === 'GET' && !googleAuth[2])
          return send(response, 200, gmailAuthorization.get(googleAuth[1], actor.id));
        if (method === 'POST' && googleAuth[2] === 'cancel')
          return send(response, 200, gmailAuthorization.cancel(googleAuth[1], actor.id));
        if (method === 'POST' && googleAuth[2] === 'input') {
          const input = providerInputSchema.parse(await readJson(request));
          store.authenticate(token);
          return send(
            response,
            200,
            gmailAuthorization.input(googleAuth[1], actor.id, input.promptId, input.value),
          );
        }
      },
    ),
    defineRoute({ path: '/v1/gmail/drafts' }, async ({ request, response, url, method, token }) => {
      const authorizeGmail = () => {
        store.authenticate(token);
      };

      if (method === 'GET') {
        const input = gmailDraftPageRequestSchema.parse(Object.fromEntries(url.searchParams));
        return send(response, 200, store.gmailDrafts.page(input.agentId, input.before));
      }
      if (method === 'POST') {
        const input = createGmailDraftSchema.parse(await readJson(request));
        authorizeGmail();
        return send(response, 200, store.gmailDrafts.createForOwner(input));
      }
    }),
    defineRoute(
      { path: /^\/v1\/gmail\/drafts\/([a-f0-9-]{36})(?:\/(dismiss|reviews|actions))?$/u },
      async ({ request, response, url, method, token, actor }, gmailDraft) => {
        const authorizeGmail = () => {
          store.authenticate(token);
        };

        const id = gmailDraft[1];
        const action = gmailDraft[2];
        if (method === 'GET' && !action) {
          const input = z
            .object({ revision: z.coerce.number().int().positive().optional() })
            .strict()
            .parse(Object.fromEntries(url.searchParams));
          return send(response, 200, store.gmailDrafts.get(id, input.revision));
        }
        if (method === 'GET' && action === 'actions') {
          const input = z
            .object({ before: z.uuid().optional() })
            .strict()
            .parse(Object.fromEntries(url.searchParams));
          return send(response, 200, gmailActions.page(id, input.before));
        }
        if (method === 'PATCH' && !action) {
          const input = editGmailDraftSchema.parse(await readJson(request));
          authorizeGmail();
          return send(response, 200, store.gmailDrafts.edit(id, input));
        }
        if (method === 'POST' && action === 'dismiss') {
          const input = gmailRevisionRequestSchema.parse(await readJson(request));
          authorizeGmail();
          return send(response, 200, store.gmailDrafts.dismiss(id, input));
        }
        if (method === 'POST' && action === 'reviews') {
          const input = gmailRevisionRequestSchema.parse(await readJson(request));
          authorizeGmail();
          const result = await gmailActions.prepare(id, actor.id, input, authorizeGmail);
          authorizeGmail();
          return send(response, 200, result);
        }
      },
    ),
    defineRoute(
      { path: /^\/v1\/gmail\/reviews\/([a-f0-9-]{36})(?:\/(approve))?$/u },
      async ({ request, response, method, token, actor }, gmailReview) => {
        const authorizeGmail = () => {
          store.authenticate(token);
        };

        if (method === 'GET' && !gmailReview[2])
          return send(response, 200, gmailActions.review(gmailReview[1], actor.id));
        if (method === 'POST' && gmailReview[2] === 'approve') {
          const input = gmailActionRequestSchema.parse(await readJson(request));
          authorizeGmail();
          const result = await gmailActions.approve(
            gmailReview[1],
            actor.id,
            input,
            authorizeGmail,
          );
          authorizeGmail();
          return send(response, 200, result);
        }
      },
    ),
    defineRoute(
      { path: /^\/v1\/gmail\/actions\/([a-f0-9-]{36})(?:\/(cancel|checks))?$/u },
      async ({ request, response, method, token, actor }, gmailAction) => {
        const authorizeGmail = () => {
          store.authenticate(token);
        };

        if (method === 'GET' && !gmailAction[2])
          return send(response, 200, gmailActions.action(gmailAction[1]));
        if (method === 'POST' && gmailAction[2] === 'cancel')
          return send(response, 200, gmailActions.cancel(gmailAction[1]));
        if (method === 'POST' && gmailAction[2] === 'checks') {
          const input = gmailActionRequestSchema.parse(await readJson(request));
          authorizeGmail();
          return send(
            response,
            200,
            gmailActions.verify(gmailAction[1], actor.id, input, authorizeGmail),
          );
        }
      },
    ),
    defineRoute(
      { path: /^\/v1\/gmail\/checks\/([a-f0-9-]{36})(?:\/(cancel))?$/u },
      async ({ response, method }, gmailCheck) => {
        if (method === 'GET' && !gmailCheck[2])
          return send(response, 200, gmailActions.check(gmailCheck[1]));
        if (method === 'POST' && gmailCheck[2] === 'cancel')
          return send(response, 200, gmailActions.cancelCheck(gmailCheck[1]));
      },
    ),
  ];
}
