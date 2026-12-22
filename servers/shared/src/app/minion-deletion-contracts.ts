import { z } from 'zod';
export const MINION_DELETION_LIMITS = Object.freeze({
  targets: 31,
  reviewMs: 10 * 60_000,
  files: 20_000,
  rows: 200_000,
});
export const minionDeletionReviewRequestSchema = z
  .object({
    requestKey: z.uuid(),
    targets: z
      .array(z.object({ id: z.uuid(), revision: z.number().int().positive() }).strict())
      .min(1)
      .max(MINION_DELETION_LIMITS.targets),
  })
  .strict()
  .refine(
    (value) => new Set(value.targets.map((target) => target.id)).size === value.targets.length,
    'Name each Minion only once',
  );
export const minionDeletionCountsSchema = z
  .object(
    Object.fromEntries(
      ['threads', 'runs', 'tasks', 'checks', 'schedules', 'memories', 'files', 'bytes'].map(
        (key) => [key, z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)],
      ),
    ) as Record<
      'threads' | 'runs' | 'tasks' | 'checks' | 'schedules' | 'memories' | 'files' | 'bytes',
      z.ZodNumber
    >,
  )
  .strict();
export const minionDeletionReviewSchema = z
  .object({
    id: z.uuid(),
    requestKey: z.uuid(),
    hash: z.string().regex(/^[a-f0-9]{64}$/u),
    expiresAt: z.iso.datetime(),
    targets: z.array(
      z.object({ id: z.uuid(), name: z.string(), revision: z.number().int().positive() }).strict(),
    ),
    counts: minionDeletionCountsSchema,
  })
  .strict();
export const minionDeletionRequestSchema = z
  .object({ requestKey: z.uuid(), reviewId: z.uuid(), hash: z.string().regex(/^[a-f0-9]{64}$/u) })
  .strict();
export const minionDeletionReceiptSchema = z
  .object({
    requestKey: z.uuid(),
    reviewId: z.uuid(),
    status: z.enum(['pending', 'completed', 'failed']),
    targets: z.array(z.object({ id: z.uuid(), name: z.string() }).strict()),
    error: z.string().optional(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
