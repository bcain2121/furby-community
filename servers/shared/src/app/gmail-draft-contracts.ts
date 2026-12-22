import { z } from 'zod';
import { gmailContentSchema, GMAIL_LIMITS } from './gmail-message.js';
import { artifactVersionSchema } from './artifact-contracts.js';

export const GMAIL_ACTION_LIMITS = {
  drafts: 1024,
  revisions: 8192,
  reviews: 2048,
  actions: 2048,
  checks: 4096,
  page: 20,
  reviewSeconds: 300,
  workerSeconds: 45,
  verificationCandidates: GMAIL_LIMITS.verificationCandidates,
  verificationMetadataBytes: GMAIL_LIMITS.verificationMetadataBytes,
} as const;
export const createGmailDraftSchema = z
  .object({ threadId: z.uuid(), content: gmailContentSchema, requestKey: z.uuid() })
  .strict();
export const editGmailDraftSchema = z
  .object({
    revision: z.number().int().positive(),
    content: gmailContentSchema,
    requestKey: z.uuid(),
  })
  .strict();
export const gmailRevisionRequestSchema = z
  .object({ revision: z.number().int().positive(), requestKey: z.uuid() })
  .strict();
export const gmailActionRequestSchema = z.object({ requestKey: z.uuid() }).strict();
export const gmailSourceSchema = z.object({
  kind: z.enum(['owner', 'agent']),
  agentId: z.uuid(),
  threadId: z.uuid(),
  runId: z.uuid().nullable(),
  taskId: z.uuid().nullable(),
});
export const gmailDraftSchema = z.looseObject({
  id: z.uuid(),
  revision: z.number().int().positive(),
  status: z.enum(['pending', 'dismissed', 'locked']),
  source: gmailSourceSchema,
  content: gmailContentSchema,
  contentHash: z.string().length(64),
  attachments: z.array(artifactVersionSchema).max(5),
  actionId: z.uuid().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const gmailDraftSummarySchema = gmailDraftSchema
  .omit({ content: true, attachments: true })
  .extend({
    subject: z.string(),
    account: z.string(),
    to: z.array(z.string()),
    excerpt: z.string().max(160),
  });
export const gmailDraftPageSchema = z.looseObject({
  drafts: z.array(gmailDraftSummarySchema).max(GMAIL_ACTION_LIMITS.page),
  nextBefore: z.uuid().nullable(),
});
export const gmailDraftAcceptedSchema = z.looseObject({
  draft: gmailDraftSchema,
  acceptedRevision: z.number().int().positive(),
  replayed: z.boolean(),
});
export const gmailDraftPageRequestSchema = z
  .object({ agentId: z.uuid().optional(), before: z.uuid().optional() })
  .strict();
export const gmailReviewSchema = z.looseObject({
  id: z.uuid(),
  draft: gmailDraftSchema,
  packetHash: z.string().length(64),
  accountRevision: z.string().length(64),
  expiresAt: z.number().int().nonnegative(),
  executor: z.enum(['owner-approved-gmail', 'owner-approved-message']),
  recipientPolicy: z.enum(['self-recipient-pilot', 'owner-approved-recipients']),
  createdAt: z.iso.datetime(),
});
export const gmailActionSchema = z.looseObject({
  id: z.uuid(),
  draftId: z.uuid(),
  reviewId: z.uuid(),
  revision: z.number().int().positive(),
  status: z.enum(['preparing', 'dispatching', 'accepted', 'confirmed', 'failed', 'uncertain']),
  account: z.string(),
  messageId: z.string().nullable(),
  threadId: z.string().nullable(),
  reason: z.string().nullable(),
  confirmedAt: z.iso.datetime().nullable(),
  checkedAt: z.iso.datetime().nullable(),
  checkReason: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const gmailCheckSchema = z.looseObject({
  id: z.uuid(),
  actionId: z.uuid(),
  status: z.enum(['preparing', 'reading', 'completed', 'uncertain', 'failed']),
  reason: z.string().nullable(),
  providerHeaders: z
    .object({ messageId: z.string().max(512), date: z.string().max(128) })
    .nullable()
    .optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const gmailActionPageSchema = z.looseObject({
  actions: z.array(gmailActionSchema).max(GMAIL_ACTION_LIMITS.page),
  nextBefore: z.uuid().nullable(),
});
