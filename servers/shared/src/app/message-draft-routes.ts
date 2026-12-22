import { z } from 'zod';
import type { AppStore } from './store.js';
import type { GmailActions } from './gmail-actions.js';
import { AppError } from './errors.js';
import {
  createGmailDraftSchema,
  editGmailDraftSchema,
  gmailRevisionRequestSchema,
  gmailActionRequestSchema,
  gmailDraftPageRequestSchema,
} from './gmail-draft-contracts.js';

/** Fixed registered adapter routes. Bodies cannot supply an endpoint, script, executable or send operation. */
export class MessageDraftRoutes {
  constructor(
    private readonly store: AppStore,
    private readonly gmail: GmailActions,
  ) {}
  async handle(
    route: string,
    method: string,
    query: URLSearchParams,
    deviceId: string,
    authorize: () => void,
    body: () => Promise<unknown>,
  ): Promise<{ body: unknown } | null> {
    const drafts = this.store.messageDrafts;
    if (route === '/v1/message-drafts/services' && method === 'GET')
      return { body: drafts.catalog() };
    const conversation = route.match(/^\/v1\/threads\/([a-f0-9-]{36})\/drafts$/u);
    if (conversation && method === 'GET') {
      const input = z
        .object({ before: z.uuid().optional() })
        .strict()
        .parse(Object.fromEntries(query));
      return { body: drafts.conversation(conversation[1], input.before) };
    }
    if (route === '/v1/message-drafts' && method === 'GET') {
      const input = gmailDraftPageRequestSchema.parse(Object.fromEntries(query));
      return { body: drafts.page(input.agentId, input.before) };
    }
    const match = route.match(
      /^\/v1\/message-(drafts|reviews|actions|checks)\/([^/]+)(?:\/([a-f0-9-]{36})(?:\/(dismiss|reviews|actions|approve|cancel|checks))?)?$/u,
    );
    if (!match) return null;
    const [, kind, service, id, operation] = match;
    drafts.adapter(service);
    // Gmail is the sole registered executor. Other adapters must supply the same durable review,
    // receipt and uncertain-outcome guarantees before their service is registered here.
    if (kind === 'drafts') {
      if (!id && method === 'POST') {
        const input = createGmailDraftSchema.parse(await body());
        authorize();
        return { body: drafts.accepted(this.store.gmailDrafts.createForOwner(input)) };
      }
      if (id && method === 'GET' && !operation) {
        const input = z
          .object({ revision: z.coerce.number().int().positive().optional() })
          .strict()
          .parse(Object.fromEntries(query));
        return { body: drafts.get(service, id, input.revision) };
      }
      if (id && method === 'PATCH' && !operation) {
        const input = editGmailDraftSchema.parse(await body());
        authorize();
        return { body: drafts.accepted(this.store.gmailDrafts.edit(id, input)) };
      }
      if (id && method === 'POST' && operation === 'dismiss') {
        const input = gmailRevisionRequestSchema.parse(await body());
        authorize();
        return { body: drafts.accepted(this.store.gmailDrafts.dismiss(id, input)) };
      }
      if (id && method === 'GET' && operation === 'actions') {
        const input = z
          .object({ before: z.uuid().optional() })
          .strict()
          .parse(Object.fromEntries(query));
        const page = this.gmail.page(id, input.before);
        return {
          body: { ...page, actions: page.actions.map((action) => ({ ...action, service })) },
        };
      }
      if (id && method === 'POST' && operation === 'reviews') {
        const input = gmailRevisionRequestSchema.parse(await body());
        authorize();
        const review = await this.gmail.prepare(id, deviceId, input, authorize);
        authorize();
        const projected = drafts.project(review.draft);
        return {
          body: { ...review, service: projected.service, format: projected.format, draft: projected },
        };
      }
    }
    if (id && kind === 'reviews') {
      if (method === 'GET' && !operation) {
        const review = this.gmail.review(id, deviceId);
        const projected = drafts.project(review.draft);
        return {
          body: { ...review, service: projected.service, format: projected.format, draft: projected },
        };
      }
      if (method === 'POST' && operation === 'approve') {
        const input = gmailActionRequestSchema.parse(await body());
        authorize();
        const action = await this.gmail.approve(id, deviceId, input, authorize);
        authorize();
        return { body: { ...action, service } };
      }
    }
    if (id && kind === 'actions') {
      if (method === 'GET' && !operation) return { body: { ...this.gmail.action(id), service } };
      if (method === 'POST' && operation === 'cancel') {
        authorize();
        return { body: { ...this.gmail.cancel(id), service } };
      }
      if (method === 'POST' && operation === 'checks') {
        const input = gmailActionRequestSchema.parse(await body());
        authorize();
        return { body: { ...this.gmail.verify(id, deviceId, input, authorize), service } };
      }
    }
    if (id && kind === 'checks') {
      if (method === 'GET' && !operation) return { body: { ...this.gmail.check(id), service } };
      if (method === 'POST' && operation === 'cancel') {
        authorize();
        return { body: { ...this.gmail.cancelCheck(id), service } };
      }
    }
    throw new AppError(404, 'This message adapter operation does not exist');
  }
}
