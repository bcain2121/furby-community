import { z } from 'zod';
import { modelThinkingSchema } from './model-policy-contracts.js';

export const TRIGGER_HANDOFF_FEATURE = 'trigger-handoff-v1';
export const TRIGGER_HANDOFF_PATH = '/v1/trigger-handoffs';
export const TRIGGER_HANDOFF_LIMITS = Object.freeze({
  definitions: 64,
  reviews: 2048,
  requests: 4096,
  bindings: 20_000,
  reviewMs: 5 * 60 * 1000,
  tickMs: 5000,
  maxOutputBytes: 131_072,
});

const digest = z.string().regex(/^[a-f0-9]{64}$/u);

export const triggerHandoffWatchModeSchema = z.enum([
  'handoff-only',
  'replace-analysis',
  'coexist',
]);
export type TriggerHandoffWatchMode = z.infer<typeof triggerHandoffWatchModeSchema>;

export const triggerHandoffStatusSchema = z.enum([
  'draft',
  'active',
  'paused',
  'needs_review',
  'archived',
]);
export type TriggerHandoffStatus = z.infer<typeof triggerHandoffStatusSchema>;

export const triggerHandoffTargetArtifactSchema = z
  .object({
    artifactId: z.uuid(),
    filename: z.string().min(1).max(240),
    mimeType: z.string().min(1).max(120),
    latestRevision: z.number().int().positive(),
    slot: z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,79}$/u),
    maxBytes: z.number().int().positive().max(TRIGGER_HANDOFF_LIMITS.maxOutputBytes),
  })
  .strict();

export const triggerHandoffReviewDetailSchema = z
  .object({
    id: z.uuid(),
    handoffRevision: z.number().int().positive(),
    reviewHash: digest,
    expiresAt: z.iso.datetime(),
    startMode: z.enum(['future-only', 'scheduled']),
    watchMode: triggerHandoffWatchModeSchema.nullable(),
    coexistenceWarning: z.string().max(500).nullable(),
    effectiveModel: z.string().min(1).max(200),
    effectiveThinking: modelThinkingSchema,
    grantedCapabilities: z.array(z.string().min(1).max(240)).max(64),
    missingCapabilities: z.array(z.string().min(1).max(240)).max(64),
    budgetSummary: z.string().min(1).max(400),
  })
  .strict();
export type TriggerHandoffReviewDetail = z.infer<typeof triggerHandoffReviewDetailSchema>;

export const triggerHandoffPolicySchema = z
  .object({
    id: z.uuid(),
    kind: z.literal('trigger-handoff-draft'),
    sourceKind: z.enum(['schedule', 'watch']),
    sourceId: z.uuid(),
    sourceRevision: z.number().int().positive(),
    revision: z.number().int().positive(),
    approvalEpoch: z.number().int().nonnegative(),
    status: triggerHandoffStatusSchema,
    title: z.string().trim().min(1).max(120),
    brief: z.string().trim().min(1).max(8000),
    executorId: z.uuid(),
    executorName: z.string().min(1).max(120),
    companionThreadId: z.uuid(),
    triggerSummary: z.string().min(1).max(400),
    watchMode: triggerHandoffWatchModeSchema.nullable(),
    targetArtifact: triggerHandoffTargetArtifactSchema.nullable(),
    modelPin: z.string().min(1).max(200).nullable(),
    thinkingPin: modelThinkingSchema.nullable(),
    maxSeconds: z.number().int().positive().max(3600),
    maxToolCalls: z.number().int().positive().max(128),
    reason: z.string().max(400).nullable(),
    latestReview: triggerHandoffReviewDetailSchema.nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export type TriggerHandoffPolicy = z.infer<typeof triggerHandoffPolicySchema>;

export const createTriggerHandoffSchema = z
  .object({
    requestKey: z.uuid(),
    sourceKind: z.enum(['schedule', 'watch']),
    sourceId: z.uuid(),
    title: z.string().trim().min(1).max(120),
    brief: z.string().trim().min(1).max(8000),
    targetArtifactId: z.uuid().nullable().optional(),
    watchMode: z.enum(['replace-analysis', 'coexist']).optional(),
    modelPin: z.string().trim().min(1).max(200).optional(),
    thinkingPin: modelThinkingSchema.optional(),
    maxSeconds: z.number().int().min(15).max(3600).default(180),
    maxToolCalls: z.number().int().min(1).max(128).default(24),
  })
  .strict();
export type CreateTriggerHandoffInput = z.input<typeof createTriggerHandoffSchema>;

export const reviewTriggerHandoffSchema = z
  .object({
    requestKey: z.uuid(),
    revision: z.number().int().positive(),
    watchMode: z.enum(['replace-analysis', 'coexist']).optional(),
  })
  .strict();

export const activateTriggerHandoffSchema = z
  .object({
    requestKey: z.uuid(),
    reviewId: z.uuid(),
  })
  .strict();

export const controlTriggerHandoffSchema = z
  .object({
    requestKey: z.uuid(),
    revision: z.number().int().positive(),
  })
  .strict();

export const triggerHandoffReviewResponseSchema = z
  .object({
    review: triggerHandoffReviewDetailSchema,
    handoff: triggerHandoffPolicySchema,
    replayed: z.boolean(),
  })
  .strict();

export const triggerHandoffAcceptedSchema = z
  .object({
    handoff: triggerHandoffPolicySchema,
    replayed: z.boolean(),
  })
  .strict();
