import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
export const RECOVERY_LIMITS = {
  reviewMs: 300_000,
  reviews: 32,
  rows: 100_000,
  auditBytes: 64 * 1024 * 1024,
} as const;
export const RECOVERY_POLICY = 'furby-app-recovery/no-replay-v1' as const;
export const recoverySourceSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('current'),
      root: z.string().min(1).max(4096),
      physicalRoot: z.string().min(1).max(4096),
    })
    .strict(),
  z
    .object({
      kind: z.literal('missing'),
      root: z.string().min(1).max(4096),
      physicalRoot: z.string().min(1).max(4096),
    })
    .strict(),
]);
export const recoveryReviewSchema = z
  .object({
    format: z.literal('furby-app-recovery-review/v1'),
    id: z.uuid(),
    recoveryId: z.uuid(),
    installationId: z.uuid(),
    targetRoot: z.string().min(1).max(4096),
    targetPhysicalRoot: z.string().min(1).max(4096),
    bundleRoot: z.string().min(1).max(4096),
    source: recoverySourceSchema,
    manifestSha256: sha,
    targetStateSha256: sha,
    sourceStateSha256: sha.nullable(),
    policy: z.literal(RECOVERY_POLICY),
    changes: z
      .array(
        z
          .object({
            operation: z.string().regex(/^[a-z-]{1,60}$/u),
            count: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(64),
    createdAt: z.iso.datetime(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type RecoveryReview = z.infer<typeof recoveryReviewSchema>;
export const recoveryOriginSchema = z
  .object({
    format: z.literal('furby-app-recovery-origin/v1'),
    installationId: z.uuid(),
    recoveryId: z.uuid(),
    reviewId: z.uuid(),
    reviewSha256: sha,
    physicalRoot: z.string().min(1).max(4096),
    policy: z.literal(RECOVERY_POLICY),
    transport: z.literal('app-only'),
    appliedAt: z.iso.datetime(),
  })
  .strict();
export const retiredRootSchema = z
  .object({
    format: z.literal('furby-app-retired-root/v1'),
    installationId: z.uuid(),
    recoveryId: z.uuid(),
    reviewId: z.uuid(),
    reviewSha256: sha,
    physicalRoot: z.string().min(1).max(4096),
    replacementPhysicalRoot: z.string().min(1).max(4096),
  })
  .strict();
