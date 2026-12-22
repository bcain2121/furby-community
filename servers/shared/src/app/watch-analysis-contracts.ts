import { z } from 'zod';
import { modelThinkingSchema } from './model-policy-contracts.js';
import { askChoicesSchema } from './chat-interaction-contracts.js';

export const WATCH_ANALYSIS_LIMITS = {
  perHour: 60,
  perDay: 500,
  dailyOutputTokens: 10_000_000,
  spacingMs: 30000,
  page: 20,
} as const;
export const watchAnalysisFieldsSchema = z
  .object({
    brief: z.string().trim().min(1).max(2000),
    model: z.string().trim().min(1).max(200),
    thinking: modelThinkingSchema,
    maxSeconds: z.number().int().min(30).max(900).default(180),
    maxToolCalls: z.number().int().min(1).max(48).default(8),
    maxOutputTokens: z.number().int().min(1).max(1_000_000).default(1024),
    maxProviderCalls: z.number().int().min(1).max(200).default(8),
    maxContextBytes: z.number().int().min(1024).max(16 * 1024 * 1024).default(65536),
    perHour: z.number().int().min(1).max(60).default(10),
    perDay: z.number().int().min(1).max(500).default(50),
    dailyOutputTokens: z.number().int().min(1).max(10_000_000).default(8192),
  })
  .strict()
  .refine(
    (fields) => fields.perHour <= fields.perDay,
    'Hourly admissions must fit the daily limit',
  );
export const watchDecisionSchema = z.discriminatedUnion('disposition', [
  z
    .object({ disposition: z.literal('quiet'), reason: z.string().trim().min(1).max(1000) })
    .strict(),
  z
    .object({
      disposition: z.literal('notify'),
      summary: z.string().trim().min(1).max(2000),
      choice: askChoicesSchema.optional(),
    })
    .strict(),
  z
    .object({
      disposition: z.literal('prepare'),
      summary: z.string().trim().min(1).max(2000),
      reply: z
        .object({
          subject: z
            .string()
            .trim()
            .min(1)
            .max(200)
            .regex(/^[^\r\n\x00]+$/),
          body: z.string().trim().min(1).max(16000),
        })
        .strict(),
      choice: askChoicesSchema.optional(),
    })
    .strict(),
]);
export type WatchDecision = z.infer<typeof watchDecisionSchema>;
export const watchAnalysisReviewSchema = watchAnalysisFieldsSchema.safeExtend({
  pending: z.number().int().nonnegative(),
  installationPerHour: z.number().int().positive(),
  installationPerDay: z.number().int().positive(),
  installationDailyOutputTokens: z.number().int().positive(),
  spacingSeconds: z.number().int().positive(),
});
export const watchAnalysisRecordSchema = z
  .object({
    id: z.uuid(),
    watchId: z.uuid(),
    candidateId: z.string(),
    definitionRevision: z.number().int().positive(),
    approvalEpoch: z.number().int().positive(),
    reviewId: z.uuid(),
    taskId: z.uuid(),
    runId: z.uuid(),
    threadId: z.uuid(),
    executorId: z.uuid(),
    status: z.enum(['admitted', 'quiet', 'attention', 'failed', 'withheld']),
    runStatus: z.string(),
    decision: watchDecisionSchema.nullable(),
    draftId: z.uuid().nullable(),
    outputReservation: z.number().int().nonnegative(),
    accountedTokens: z.number().int().nonnegative(),
    reason: z.string().nullable(),
    createdAt: z.iso.datetime(),
  })
  .strict();
export const watchAnalysisPageSchema = z
  .object({
    items: z.array(watchAnalysisRecordSchema).max(WATCH_ANALYSIS_LIMITS.page),
    nextBefore: z.uuid().nullable(),
    pending: z.number().int().nonnegative(),
    waitingReason: z.string().nullable(),
  })
  .strict();
