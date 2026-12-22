import { z } from 'zod';

export const TELEGRAM_CONTROL_LIMITS = Object.freeze({
  reviews: 10_000,
  receipts: 10_000,
  reviewSeconds: 120,
});
export const telegramControlActionSchema = z.enum([
  'retry-part',
  'confirm-received',
  'dismiss-response',
]);
export const createTelegramControlReviewSchema = z
  .object({ requestKey: z.uuid(), deliveryId: z.uuid(), action: telegramControlActionSchema })
  .strict();
export const telegramControlReviewSchema = z
  .object({
    id: z.uuid(),
    requestKey: z.uuid(),
    installationId: z.uuid(),
    bindingId: z.uuid(),
    deliveryId: z.uuid(),
    action: telegramControlActionSchema,
    part: z.number().int().nonnegative(),
    status: z.enum(['uncertain', 'blocked']),
    bodyHtml: z.string().max(65536),
    bodySha256: z.string().regex(/^[a-f0-9]{64}$/u),
    remainingParts: z.number().int().positive(),
    requiresDuplicateAcknowledgement: z.boolean(),
    createdAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
  })
  .strict();
export const createTelegramControlSchema = z
  .object({ requestKey: z.uuid(), reviewId: z.uuid(), duplicateRiskAccepted: z.boolean() })
  .strict();
export const telegramControlReceiptSchema = z
  .object({
    id: z.uuid(),
    requestKey: z.uuid(),
    reviewId: z.uuid(),
    installationId: z.uuid(),
    bindingId: z.uuid(),
    deliveryId: z.uuid(),
    action: telegramControlActionSchema,
    outcome: z.enum(['retry-queued', 'owner-confirmed', 'response-dismissed']),
    affectedParts: z.number().int().positive(),
    createdAt: z.iso.datetime(),
  })
  .strict();
export const telegramControlAcceptedSchema = z
  .object({ receipt: telegramControlReceiptSchema, created: z.boolean() })
  .strict();
