import { z } from 'zod';

const sha = z.string().regex(/^[a-f0-9]{64}$/u),
  root = z.string().min(1).max(4096);
export const BACKEND_SWITCH_LIMITS = { reviewMs: 300_000, reviews: 128, receipts: 128 } as const;
export const backendCandidateSchema = z
  .object({
    root,
    physicalRoot: root,
    releaseId: z.uuid(),
    sourceCommit: z.string().regex(/^[a-f0-9]{40}$/u),
    manifestSha256: sha,
  })
  .strict();
export const backendLaunchSchema = z
  .object({
    installRoot: root,
    port: z.number().int().min(0).max(65535),
    sourceIntake: z.boolean(),
  })
  .strict();
export const backendSelectionSchema = z
  .object({
    format: z.literal('furby-backend-selection/v1'),
    installationId: z.uuid(),
    physicalRoot: root,
    revision: z.number().int().positive(),
    reviewId: z.uuid(),
    acceptedAt: z.iso.datetime(),
    candidate: backendCandidateSchema,
    launch: backendLaunchSchema,
  })
  .strict();
export type BackendSelection = z.infer<typeof backendSelectionSchema>;
export const backendSwitchReviewSchema = z
  .object({
    format: z.literal('furby-backend-switch-review/v1'),
    id: z.uuid(),
    installationId: z.uuid(),
    physicalRoot: root,
    candidate: backendCandidateSchema,
    launch: backendLaunchSchema,
    previous: backendSelectionSchema.nullable(),
    previousSha256: sha.nullable(),
    rebindRecovery: z.boolean(),
    stateSha256: sha,
    pendingWork: z.number().int().nonnegative(),
    activeSchedules: z.number().int().nonnegative(),
    activeWatches: z.number().int().nonnegative(),
    createdAt: z.iso.datetime(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type BackendSwitchReview = z.infer<typeof backendSwitchReviewSchema>;
export const backendSwitchHoldSchema = z
  .object({
    format: z.literal('furby-backend-switch/v1'),
    reviewId: z.uuid(),
    reviewSha256: sha,
    installationId: z.uuid(),
    physicalRoot: root,
    previousSha256: sha.nullable(),
    selectionSha256: sha,
    stateSha256: sha,
    acceptedAt: z.iso.datetime(),
  })
  .strict();
export const backendSwitchReceiptSchema = z
  .object({
    format: z.literal('furby-backend-switch-receipt/v1'),
    reviewId: z.uuid(),
    reviewSha256: sha,
    selection: backendSelectionSchema,
    selectionSha256: sha,
    stateSha256: sha,
    previous: backendSelectionSchema.nullable(),
  })
  .strict();
export const BACKEND_CONTROL_PATHS = [
  '.data/backend-selection.json',
  '.data/backend-selection.next.json',
  '.data/backend-switch-reviews',
  '.data/backend-switch-receipts',
] as const;
