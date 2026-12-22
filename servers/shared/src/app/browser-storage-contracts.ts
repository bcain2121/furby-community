import { z } from 'zod';

export const browserStorageKind = z.enum(['cache', 'profile']);
export const browserStorageReviewRequest = z
  .object({ requestKey: z.uuid(), kind: browserStorageKind })
  .strict();
export const browserStorageClearRequest = z
  .object({ requestKey: z.uuid(), reviewId: z.uuid() })
  .strict();
export const browserStorageUsage = z
  .object({
    files: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    allocatedBytes: z.number().int().nonnegative(),
    present: z.boolean(),
  })
  .strict();
export const browserStorageInfo = z
  .object({
    installationId: z.uuid(),
    runtime: browserStorageUsage,
    engine: browserStorageUsage.nullable(),
    engineShared: z.boolean(),
    profile: browserStorageUsage,
    cache: browserStorageUsage,
    running: z.boolean(),
    sessionId: z.uuid().nullable(),
  })
  .strict();
export const browserStorageReview = z
  .object({
    id: z.uuid(),
    installationId: z.uuid(),
    kind: browserStorageKind,
    sessionId: z.uuid().nullable(),
    bytes: z.number().int().nonnegative(),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    removesLogins: z.boolean(),
  })
  .strict();
export const browserStorageReceipt = z
  .object({
    id: z.uuid(),
    installationId: z.uuid(),
    requestKey: z.uuid(),
    reviewId: z.uuid(),
    kind: browserStorageKind,
    status: z.enum(['clearing', 'completed', 'failed', 'interrupted']),
    reason: z
      .enum(['device-revoked', 'shutdown-unconfirmed', 'storage-unavailable', 'server-restarted'])
      .nullable(),
    files: z.number().int().nonnegative(),
    bytes: z.number().int().nonnegative(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
