import { z } from 'zod';

export const PEER_LIMITS = Object.freeze({
  links: 256,
  policyRequests: 2048,
  preparedContexts: 1024,
  roots: 256,
  activeRoots: 4,
  admissionAttempts: 8,
  page: 25,
  sourceCharacters: 8000,
  noteCharacters: 2000,
  contextBytes: 32_000,
  modelContextBytes: 16 * 1024 * 1024,
  files: 3,
  fileBytes: 16 * 1024 * 1024,
  hops: 6,
  messages: 8,
  fanOut: 2,
  lifetimeSeconds: 300,
  workerSeconds: 120,
  toolCalls: 8,
  outputTokens: 1_000_000,
  outputCharacters: 64000,
});
export const peerSourceSchema = z.enum(['owner-request', 'task-brief']);
const fields = {
  purpose: z.string().trim().min(1).max(240),
  sourceKinds: z.array(peerSourceSchema).min(1).max(2),
  artifactVersionIds: z.array(z.uuid()).max(PEER_LIMITS.files).default([]),
  ownerNote: z.string().trim().max(PEER_LIMITS.noteCharacters).default(''),
  expiresAt: z.number().int().positive().nullable().default(null),
  maxHops: z.number().int().min(2).max(PEER_LIMITS.hops).default(PEER_LIMITS.hops),
  maxMessages: z.number().int().min(2).max(PEER_LIMITS.messages).default(PEER_LIMITS.messages),
  maxSeconds: z
    .number()
    .int()
    .min(10)
    .max(PEER_LIMITS.workerSeconds)
    .default(PEER_LIMITS.workerSeconds),
  maxToolCalls: z.number().int().min(1).max(PEER_LIMITS.toolCalls).default(PEER_LIMITS.toolCalls),
  maxOutputTokens: z
    .number()
    .int()
    .min(1)
    .max(PEER_LIMITS.outputTokens)
    .default(1024),
};
export const createPeerLinkSchema = z
  .object({
    senderId: z.uuid(),
    recipientId: z.uuid(),
    requestKey: z.uuid(),
    ...fields,
    allowCompanionAllocation: z.boolean().default(false),
  })
  .strict();
export const changePeerLinkSchema = z
  .object({
    purpose: fields.purpose.optional(),
    sourceKinds: fields.sourceKinds.optional(),
    artifactVersionIds: fields.artifactVersionIds.removeDefault().optional(),
    ownerNote: fields.ownerNote.removeDefault().optional(),
    expiresAt: fields.expiresAt.removeDefault().optional(),
    maxHops: fields.maxHops.removeDefault().optional(),
    maxMessages: fields.maxMessages.removeDefault().optional(),
    maxSeconds: fields.maxSeconds.removeDefault().optional(),
    maxToolCalls: fields.maxToolCalls.removeDefault().optional(),
    maxOutputTokens: fields.maxOutputTokens.removeDefault().optional(),
    revision: z.number().int().positive(),
    requestKey: z.uuid(),
    allowCompanionAllocation: z.boolean().optional(),
  })
  .strict();
export const allocatePeerLinkSchema = z
  .object({
    parentId: z.uuid(),
    parentRevision: z.number().int().positive(),
    sourceKinds: fields.sourceKinds,
    artifactVersionIds: fields.artifactVersionIds,
    expiresAt: fields.expiresAt,
    maxHops: fields.maxHops,
    maxMessages: fields.maxMessages,
    maxSeconds: fields.maxSeconds,
    maxToolCalls: fields.maxToolCalls,
    maxOutputTokens: fields.maxOutputTokens,
  })
  .strict();
export const revokePeerLinkSchema = z
  .object({ revision: z.number().int().positive(), requestKey: z.uuid() })
  .strict();
export const preparePeerSourceSchema = z
  .object({
    linkId: z.uuid(),
    revision: z.number().int().positive(),
    source: peerSourceSchema,
    artifactVersionIds: z.array(z.uuid()).max(PEER_LIMITS.files).optional(),
  })
  .strict();
export const peerLinkSchema = z.object({
  id: z.uuid(),
  senderId: z.uuid(),
  recipientId: z.uuid(),
  parentId: z.uuid().nullable(),
  parentRevision: z.number().int().nullable(),
  purpose: z.string(),
  sourceKinds: z.array(peerSourceSchema),
  artifactVersionIds: z.array(z.uuid()),
  ownerNote: z.string(),
  expiresAt: z.number().int().nullable(),
  maxHops: z.number().int(),
  maxMessages: z.number().int(),
  maxSeconds: z.number().int(),
  maxToolCalls: z.number().int(),
  maxOutputTokens: z.number().int(),
  allowCompanionAllocation: z.boolean(),
  status: z.enum(['active', 'revoked', 'expired', 'suspended', 'out_of_scope']),
  revision: z.number().int(),
  authorityStamp: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type PeerLink = z.infer<typeof peerLinkSchema>;
export const peerLinkPageRequestSchema = z
  .object({ agentId: z.uuid().optional(), before: z.string().min(1).max(512).optional() })
  .strict();
export const peerLinkPageSchema = z.object({
  links: z.array(peerLinkSchema).max(PEER_LIMITS.page),
  nextBefore: z.string().nullable(),
});
export const peerLinkAcceptedSchema = z.object({
  link: peerLinkSchema,
  replayed: z.boolean(),
  acceptedRevision: z.number().int().positive(),
});
export const peerPolicyStatus = Object.freeze({
  messagingReady: true,
  readers: ['utf8-text'],
  reason: null,
});
export const forwardPeerSchema = z
  .object({
    linkId: z.uuid(),
    revision: z.number().int().positive(),
    instruction: z.string().trim().min(1).max(PEER_LIMITS.sourceCharacters),
  })
  .strict();
export const peerTaskInfoSchema = z.object({
  id: z.uuid(),
  rootId: z.uuid(),
  rootRevision: z.number().int().positive(),
  senderId: z.uuid(),
  recipientId: z.uuid(),
  status: z.string(),
  replyStatus: z.string(),
  readOnlyReason: z.string(),
});
export const peerConversationSchema = z.looseObject({
  id: z.uuid(),
  sourceRunId: z.uuid(),
  sourceThreadId: z.uuid(),
  status: z.string(),
  revision: z.number().int().positive(),
  deadlineAt: z.number().int(),
  error: z.string().nullable(),
  messages: z
    .array(
      z.object({
        id: z.uuid(),
        parentId: z.uuid().nullable(),
        senderId: z.uuid(),
        recipientId: z.uuid(),
        linkId: z.uuid(),
        linkRevision: z.number().int(),
        threadId: z.uuid(),
        taskId: z.uuid(),
        status: z.string(),
        error: z.string().nullable(),
        latestRunId: z.uuid().nullable(),
        instruction: z.string(),
        reply: z
          .object({
            id: z.uuid(),
            kind: z.enum(['result', 'status']),
            content: z.string(),
            status: z.string(),
          })
          .nullable(),
      }),
    )
    .max(4),
  delivery: z.object({ status: z.string(), runId: z.uuid().nullable() }).nullable(),
});
