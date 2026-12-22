import { z } from 'zod';
import { modelRouteSchema, modelThinkingSchema } from './model-policy-contracts.js';
import { accessSchema, WORKSPACE_LIMITS } from './access-contracts.js';
import { peerLinkSchema, PEER_LIMITS } from './peer-contracts.js';

export const SCHEDULE_LIMITS = {
  definitions: 256,
  revisions: 4096,
  requests: 8192,
  terminalRequests: 768, // pause, stop and archive headroom at normal capacity
  reviews: 2048,
  occurrences: 8192,
  page: 20,
  reviewSeconds: 300,
  tickMs: 1000,
  admissionsPerTick: 4,
} as const;
const zone = z.string().min(1).max(100);
export const scheduleTimingSchema = z.discriminatedUnion('kind', [
  z
    .object({ kind: z.literal('once'), at: z.iso.datetime({ offset: true }), timeZone: zone })
    .strict(),
  z
    .object({
      kind: z.literal('interval'),
      anchorAt: z.iso.datetime({ offset: true }),
      intervalSeconds: z
        .number()
        .int()
        .min(60)
        .max(366 * 86400),
      timeZone: zone,
    })
    .strict(),
  z
    .object({
      kind: z.literal('calendar'),
      localTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      weekdays: z
        .array(z.number().int().min(1).max(7))
        .min(1)
        .max(7)
        .refine((days) => new Set(days).size === days.length),
      timeZone: zone,
    })
    .strict(),
]);
export const scheduleFieldsSchema = z
  .object({
    title: z.string().trim().min(1).max(160),
    brief: z.string().trim().min(1).max(16000),
    executorId: z.uuid(),
    timing: scheduleTimingSchema,
    contextPolicy: z.enum(['fresh', 'continue']).default('fresh'),
    returnTo: z.enum(['companion', 'executor']).default('companion'),
    catchUp: z.enum(['coalesce', 'skip']).default('coalesce'),
    graceSeconds: z.number().int().min(0).max(300).default(60),
    modelPin: z.string().trim().min(1).max(200).optional(),
    thinkingPin: modelThinkingSchema.optional(),
    modelRoute: modelRouteSchema.optional(),
    maxSeconds: z.number().int().min(30).max(1800).default(900),
    maxToolCalls: z.number().int().min(1).max(48).default(24),
  })
  .strict()
  .refine(
    (fields) => !fields.modelRoute || (!fields.modelPin && !fields.thinkingPin),
    'Choose either a pin or an automatic route',
  );
export const createScheduleSchema = z
  .object({ fields: scheduleFieldsSchema, requestKey: z.uuid() })
  .strict();
export const editScheduleSchema = createScheduleSchema.extend({
  revision: z.number().int().positive(),
});
export const scheduleRevisionRequestSchema = z
  .object({ revision: z.number().int().positive(), requestKey: z.uuid() })
  .strict();
export const scheduleKeyRequestSchema = z.object({ requestKey: z.uuid() }).strict();
export const activateScheduleSchema = z
  .object({ reviewId: z.uuid(), requestKey: z.uuid() })
  .strict();
export const schedulePageRequestSchema = z
  .object({ agentId: z.uuid().optional(), before: z.uuid().optional() })
  .strict();
export const scheduleLocalTimeRequestSchema = z
  .object({
    localDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    localTime: z.string(),
    timeZone: zone,
  })
  .strict();
export const scheduleOccurrenceSchema = z.looseObject({
  id: z.uuid(),
  scheduleId: z.uuid(),
  definitionRevision: z.number().int().positive(),
  trigger: z.enum(['scheduled', 'manual']),
  status: z.enum([
    'preparing',
    'queued',
    'running',
    'waiting',
    'cancel_requested',
    'completed',
    'failed',
    'cancelled',
    'interrupted',
    'skipped',
  ]),
  fromAt: z.iso.datetime(),
  scheduledAt: z.iso.datetime(),
  coalesced: z.boolean(),
  skippedEarlier: z.boolean(),
  taskId: z.uuid().nullable(),
  runId: z.uuid().nullable(),
  executionRunId: z.uuid().nullable().optional(),
  threadId: z.uuid().nullable(),
  returnThreadId: z.uuid().nullable(),
  returnStatus: z.enum(['none', 'pending', 'queued', 'delivered', 'failed', 'quiet']),
  reason: z.string().nullable(),
  model: z.string().nullable(),
  thinking: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const scheduleSchema = z.looseObject({
  id: z.uuid(),
  revision: z.number().int().positive(),
  definitionRevision: z.number().int().positive(),
  status: z.enum(['draft', 'active', 'paused', 'needs_review', 'completed', 'archived']),
  fields: scheduleFieldsSchema,
  nextAt: z.iso.datetime().nullable(),
  latestTaskId: z.uuid().nullable(),
  latestThreadId: z.uuid().nullable(),
  lastOccurrence: scheduleOccurrenceSchema.nullable(),
  blockReason: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const scheduleSummarySchema = scheduleSchema
  .omit({ fields: true, lastOccurrence: true })
  .extend({
    title: z.string(),
    executorId: z.uuid(),
    excerpt: z.string().max(200),
    lastStatus: z.string().nullable(),
  });
export const schedulePageSchema = z.looseObject({
  schedules: z.array(scheduleSummarySchema).max(SCHEDULE_LIMITS.page),
  nextBefore: z.uuid().nullable(),
});
export const scheduleAcceptedSchema = z.looseObject({
  schedule: scheduleSchema,
  replayed: z.boolean(),
  acceptedRevision: z.number().int().positive(),
});
export const scheduleHistorySchema = z.looseObject({
  occurrences: z.array(scheduleOccurrenceSchema).max(SCHEDULE_LIMITS.page),
  nextBefore: z.uuid().nullable(),
});
export const scheduleRunAcceptedSchema = z.looseObject({
  schedule: scheduleSchema,
  occurrence: scheduleOccurrenceSchema,
  replayed: z.boolean(),
  acceptedRevision: z.number().int().positive(),
});
export const scheduleTaskInfoSchema = z.object({
  scheduleId: z.uuid(),
  occurrenceId: z.uuid(),
  scheduledAt: z.iso.datetime(),
  trigger: z.enum(['scheduled', 'manual']),
  contextPolicy: z.enum(['fresh', 'continue']),
  managedModel: z.boolean(),
});
export const scheduleReviewSchema = z.looseObject({
  id: z.uuid(),
  schedule: scheduleSchema,
  expiresAt: z.number().int().nonnegative(),
  preview: z.array(z.iso.datetime()).max(3),
  overdue: scheduleOccurrenceSchema
    .pick({ fromAt: true, scheduledAt: true, coalesced: true, skippedEarlier: true })
    .extend({ decision: z.enum(['admit', 'skip']) })
    .nullable(),
  legacy: z.boolean().default(false),
  plannedNextAt: z.iso.datetime().nullable(),
  queuedWork: z.number().int().nonnegative(),
  replacesQueuedWork: z.boolean(),
  model: z.string(),
  thinking: modelThinkingSchema,
  policyRevision: z.number().int().nonnegative(),
  maxSeconds: z.number().int().positive(),
  maxToolCalls: z.number().int().positive(),
  maxOutputTokens: z.number().int().positive(),
  maxProviderCalls: z.number().int().positive(),
  maxContextBytes: z.number().int().positive(),
  returnAgentId: z.uuid(),
  returnThreadId: z.uuid(),
  capabilities: z.array(z.string()),
  workspaceGrants: z.array(accessSchema).max(WORKSPACE_LIMITS.grants),
  peerPermissions: z.array(peerLinkSchema).max(PEER_LIMITS.links),
  createdAt: z.iso.datetime(),
});
export type ScheduleFields = z.infer<typeof scheduleFieldsSchema>;
