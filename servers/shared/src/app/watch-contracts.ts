import { z } from 'zod';
import {
  gmailWatchSourceSchema,
  gmailWatchObservationSchema,
} from '../integrations/gmail-watch-contracts.js';
import {
  watchAnalysisFieldsSchema,
  watchAnalysisReviewSchema,
} from './watch-analysis-contracts.js';

export const WATCH_LIMITS = {
  definitions: 32,
  revisions: 2048,
  requests: 4096,
  terminalRequests: 128,
  reviews: 2048,
  candidates: 10000,
  observationBytes: 64 * 1024 * 1024,
  receipts: 20000,
  pagesPerCycle: 200,
  page: 20,
  reviewSeconds: 300,
  tickMs: 5000,
  leaseMs: 60000,
  operationSpacingMs: 5000,
  maxBackoffSeconds: 3600,
} as const;
/** Source reads, optional analysis and optional local preparation are separate reviewed operations. */
export const watchFieldsSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    executorId: z.uuid(),
    operation: z.enum(['record', 'analyze', 'prepare']),
    analysis: watchAnalysisFieldsSchema.optional(),
    source: gmailWatchSourceSchema,
    cadenceMinutes: z.union([
      z.literal(5),
      z.literal(15),
      z.literal(30),
      z.literal(60),
      z.literal(180),
      z.literal(360),
    ]),
  })
  .strict()
  .refine(
    (fields) => (fields.operation === 'record') === (fields.analysis === undefined),
    'Analysis/prepare needs an explicit instruction, model and budget; read/record has no model grant',
  );
export type WatchFields = z.infer<typeof watchFieldsSchema>;
export const createWatchSchema = z
  .object({ requestKey: z.uuid(), fields: watchFieldsSchema })
  .strict();
export const editWatchSchema = createWatchSchema
  .extend({ revision: z.number().int().positive() })
  .strict();
export const watchRevisionRequestSchema = z
  .object({ requestKey: z.uuid(), revision: z.number().int().positive() })
  .strict();
export const watchReviewRequestSchema = watchRevisionRequestSchema
  .extend({ start: z.enum(['new-only', 'continue', 'new-baseline']) })
  .strict();
export const activateWatchSchema = z.object({ requestKey: z.uuid(), reviewId: z.uuid() }).strict();
export const watchPageRequestSchema = z
  .object({ agentId: z.uuid().optional(), before: z.uuid().optional() })
  .strict();
export const watchSchema = z
  .object({
    id: z.uuid(),
    revision: z.number().int().positive(),
    definitionRevision: z.number().int().positive(),
    status: z.enum(['draft', 'active', 'paused', 'needs_review', 'gap', 'archived']),
    fields: watchFieldsSchema,
    approvalEpoch: z.number().int().nonnegative(),
    approvedReviewId: z.uuid().nullable(),
    phase: z.enum(['inactive', 'awaiting-baseline', 'watching', 'gap']),
    nextAt: z.iso.datetime().nullable(),
    lastCheckedAt: z.iso.datetime().nullable(),
    baselineAt: z.iso.datetime().nullable(),
    gapSince: z.iso.datetime().nullable(),
    pending: z.number().int().nonnegative(),
    observed: z.number().int().nonnegative(),
    reason: z.string().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export const watchAcceptedSchema = z
  .object({
    watch: watchSchema,
    acceptedRevision: z.number().int().positive(),
    reviewId: z.uuid().nullable(),
    replayed: z.boolean(),
  })
  .strict();
export const watchPageSchema = z
  .object({ watches: z.array(watchSchema).max(WATCH_LIMITS.page), nextBefore: z.uuid().nullable() })
  .strict();
export const watchReviewSchema = z
  .object({
    id: z.uuid(),
    watch: watchSchema,
    start: z.enum(['new-only', 'continue', 'new-baseline']),
    executorName: z.string(),
    returnAgentId: z.uuid(),
    accountStatus: z.literal('configured'),
    intakeEnabled: z.boolean(),
    blockedReason: z.string().nullable(),
    capabilities: z.array(z.string()),
    analysis: watchAnalysisReviewSchema.optional(),
    queuedAnalysis: z.number().int().nonnegative().optional(),
    runningAnalysis: z.number().int().nonnegative().optional(),
    replacesQueuedAnalysis: z.boolean().optional(),
    gap: z.object({ since: z.iso.datetime().nullable(), reason: z.string() }).nullable(),
    expiresAt: z.number().int().positive(),
    createdAt: z.iso.datetime(),
    replayed: z.boolean(),
  })
  .strict();
export const watchReceiptSchema = z
  .object({
    id: z.uuid(),
    watchId: z.uuid(),
    definitionRevision: z.number().int().positive(),
    approvalEpoch: z.number().int().positive(),
    reviewId: z.uuid(),
    kind: z.enum(['baseline', 'history', 'observation', 'retry', 'gap', 'hold', 'rebaseline']),
    candidateId: z.string().nullable(),
    count: z.number().int().nonnegative(),
    reason: z.string().nullable(),
    createdAt: z.iso.datetime(),
  })
  .strict();
export const watchObservationSchema = z
  .object({
    candidateId: z.string(),
    definitionRevision: z.number().int().positive(),
    intakeEpoch: z.number().int().positive(),
    intakeReviewId: z.uuid(),
    observedEpoch: z.number().int().positive().nullable(),
    observedReviewId: z.uuid().nullable(),
    status: z.enum(['pending', 'recorded', 'withheld']),
    observation: gmailWatchObservationSchema.nullable(),
    createdAt: z.iso.datetime(),
    observedAt: z.iso.datetime().nullable(),
  })
  .strict()
  .refine(
    (value) =>
      value.status === 'recorded'
        ? value.observation !== null &&
          value.observedEpoch !== null &&
          value.observedReviewId !== null
        : value.observation === null &&
          value.observedEpoch === null &&
          value.observedReviewId === null,
    'A recorded observation must have accepted source data and its exact read approval',
  );
export const watchHistorySchema = z
  .object({
    receipts: z.array(watchReceiptSchema).max(WATCH_LIMITS.page),
    nextBefore: z.uuid().nullable(),
  })
  .strict();
export const watchObservationsSchema = z
  .object({
    observations: z.array(watchObservationSchema).max(WATCH_LIMITS.page),
    nextBefore: z.uuid().nullable(),
  })
  .strict();
