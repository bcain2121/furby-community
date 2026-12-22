import { z } from 'zod';
export const RUN_RECOVERY_LIMITS = Object.freeze({ requests: 16384 });
export const runRecoverySchema = z.object({
  state: z.enum(['eligible', 'blocked', 'already-retried']),
  classification: z.enum(['none', 'confirmed', 'uncertain', 'unknown']),
  reason: z.string().max(500),
  retryRunId: z.uuid().nullable(),
});
export type RunRecoveryView = z.infer<typeof runRecoverySchema>;
export const runRetryRequestSchema = z.object({ requestKey: z.uuid() }).strict();
