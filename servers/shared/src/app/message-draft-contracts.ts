import { z } from 'zod';
import { GMAIL_LIMITS, gmailContentSchema, rawGmailContentSchema } from './gmail-message.js';
import {
  gmailDraftSchema,
  gmailDraftSummarySchema,
  gmailActionSchema,
  gmailReviewSchema,
  gmailCheckSchema,
} from './gmail-draft-contracts.js';

// Only implemented adapters/formats are advertised. A future messaging adapter needs its own
// content renderer, approval packet and execution/reconciliation implementation before registration.
export const MESSAGE_DRAFT_LIMITS = { conversationPage: 5, page: 20 } as const;
export const messageDraftServiceSchema = z.enum(['gmail', 'message']);
export const prepareMessageServiceSchema = z.enum([
  'gmail',
  'message',
  'whatsapp',
  'instagram',
  'slack',
  'sms',
  'telegram',
  'imessage',
  'discord',
  'linkedin',
  'x',
  'email',
]);
export const prepareMessageDraftSchema = z
  .object({
    service: prepareMessageServiceSchema.default('gmail'),
    content: rawGmailContentSchema,
  })
  .strict()
  .superRefine((val, ctx) => {
    const channel =
      val.content.channel && val.content.channel !== 'gmail'
        ? val.content.channel
        : val.service !== 'gmail' && val.service !== 'message'
          ? val.service
          : val.content.channel || 'gmail';
    const parsed = gmailContentSchema.safeParse({ ...val.content, channel });
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: 'custom',
          path: ['content', ...issue.path],
          message: issue.message,
        });
      }
    }
  });
export const reviseMessageDraftSchema = z
  .object({
    id: z.uuid(),
    revision: z.number().int().positive(),
    body: z.string().min(1).max(GMAIL_LIMITS.bodyCharacters).optional(),
    subject: z.string().min(1).max(200).optional(),
  })
  .strict()
  .refine((value) => value.body !== undefined || value.subject !== undefined, {
    message: 'Provide the revised body, email subject, or both',
  });
export const inspectMessageDraftSchema = z
  .object({ service: prepareMessageServiceSchema.default('gmail'), id: z.uuid() })
  .strict();
export const messageDraftFormatSchema = z.enum(['email', 'chat']);
export const messageDraftSchema = gmailDraftSchema.extend({
  service: messageDraftServiceSchema,
  format: messageDraftFormatSchema,
  action: gmailActionSchema.nullable(),
});
export const messageDraftSummarySchema = gmailDraftSummarySchema.extend({
  service: messageDraftServiceSchema,
  format: messageDraftFormatSchema,
  action: gmailActionSchema.nullable(),
});
export const messageDraftPageSchema = z.object({
  drafts: z.array(messageDraftSummarySchema).max(MESSAGE_DRAFT_LIMITS.page),
  nextBefore: z.uuid().nullable(),
});
export const conversationDraftPageSchema = z.object({
  threadId: z.uuid(),
  scope: z.enum(['thread', 'identity', 'companion']),
  drafts: z.array(messageDraftSchema).max(MESSAGE_DRAFT_LIMITS.conversationPage),
  nextBefore: z.uuid().nullable(),
});
export const messageDraftAcceptedSchema = z.object({
  draft: messageDraftSchema,
  acceptedRevision: z.number().int().positive(),
  replayed: z.boolean(),
});
export const messageReviewSchema = gmailReviewSchema.extend({
  service: messageDraftServiceSchema,
  format: messageDraftFormatSchema,
  draft: messageDraftSchema,
});
export const messageActionSchema = gmailActionSchema.extend({ service: messageDraftServiceSchema });
export const messageCheckSchema = gmailCheckSchema.extend({ service: messageDraftServiceSchema });
export const draftServiceSchema = z.object({
  id: messageDraftServiceSchema,
  label: z.string(),
  format: messageDraftFormatSchema,
  operations: z.array(
    z.enum(['prepare', 'edit', 'review', 'approve', 'dismiss', 'receipt', 'verify']),
  ),
  recipientPolicy: z.enum(['self-recipient-pilot', 'owner-approved-recipients']),
});
export const draftCatalogSchema = z.object({
  services: z.array(draftServiceSchema).max(4),
  limits: z.object({ conversationPage: z.literal(5), page: z.literal(20) }),
});
export const messageDraftReceiptInputSchema = z
  .object({
    actionId: z.uuid(),
    status: z.enum(['accepted', 'failed']),
    externalId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9_.:@-]+$/)
      .optional(),
    note: z
      .string()
      .trim()
      .max(240)
      .refine((v) => !/[\r\n\x00]/.test(v))
      .optional(),
  })
  .strict();
