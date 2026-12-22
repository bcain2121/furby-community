import { z } from 'zod';
export const modelBudgetRequestSchema = z.discriminatedUnion('kind', [
  z
    .object({
      jobId: z.uuid(),
      callId: z.uuid(),
      kind: z.literal('reserve'),
      model: z
        .object({ provider: z.string().min(1).max(128), id: z.string().min(1).max(512) })
        .strict(),
      routedFrom: z
        .object({
          provider: z.string().min(1).max(128),
          id: z.string().min(1).max(512),
        })
        .strict()
        .optional(),
      context: z.json(),
      wanted: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      purpose: z.enum(['summary', 'agent']),
    })
    .strict(),
  z
    .object({
      jobId: z.uuid(),
      callId: z.uuid(),
      kind: z.literal('settle'),
      sequence: z.number().int().positive(),
      stopReason: z.string().min(1).max(32),
      usage: z
        .object({
          input: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
          output: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        })
        .strict(),
    })
    .strict(),
]);
export const modelBudgetReservationSchema = z
  .object({ sequence: z.number().int().positive(), maxTokens: z.number().int().positive() })
  .strict();
