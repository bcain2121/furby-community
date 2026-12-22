import { z } from 'zod';

export const TELEGRAM_CHANNEL_LIMITS = Object.freeze({
  updates: 10_000,
  pending: 64,
  batch: 16,
  outbox: 10_000,
  page: 50,
  deliveryAttempts: 3,
});
export const telegramChannelStatusSchema = z
  .object({
    installationId: z.uuid(),
    configured: z.boolean(),
    bindingId: z.uuid().nullable(),
    botId: z.number().int().positive().nullable(),
    state: z.enum([
      'not-configured',
      'starting',
      'ready',
      'polling',
      'stopped',
      'polling-failed',
      'attention',
    ]),
    polling: z.boolean(),
    defaultAgentId: z.uuid(),
    defaultThreadId: z.uuid(),
    pendingInputs: z.number().int().nonnegative(),
    pendingDeliveries: z.number().int().nonnegative(),
    uncertainDeliveries: z.number().int().nonnegative(),
    blockedDeliveries: z.number().int().nonnegative(),
    capabilities: z.array(
      z.enum(['text', 'explicit-minion', 'explicit-thread', 'stop', 'inspection']),
    ),
    limits: z
      .object({
        updates: z.number(),
        pending: z.number(),
        batch: z.number(),
        outbox: z.number(),
        page: z.number(),
        deliveryAttempts: z.number(),
      })
      .strict(),
  })
  .strict();
export const telegramInputPageRequestSchema = z
  .object({ before: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional() })
  .strict();
export const telegramDeliveryPageRequestSchema = telegramInputPageRequestSchema
  .extend({ controlVersion: z.coerce.number().pipe(z.literal(1)).optional() })
  .strict();
export const telegramInputSchema = z
  .object({
    id: z.uuid(),
    updateId: z.number().int().nonnegative(),
    messageId: z.number().int().positive(),
    replyToMessageId: z.number().int().positive().nullable(),
    kind: z.enum(['message', 'stop', 'inspection', 'rejected']),
    status: z.enum(['pending', 'admitted', 'controlled', 'handled', 'cancelled', 'rejected']),
    agentId: z.uuid().nullable(),
    threadId: z.uuid().nullable(),
    runId: z.uuid().nullable(),
    text: z.string(),
    createdAt: z.iso.datetime(),
    reason: z.enum(['identity-unavailable', 'unsupported-target', 'input-rejected']).nullable(),
    control: z
      .object({ runs: z.array(z.uuid()), cancelledInputs: z.array(z.uuid()) })
      .strict()
      .nullable(),
  })
  .strict();
export const telegramInputPageSchema = z
  .object({
    installationId: z.uuid(),
    items: z.array(telegramInputSchema).max(TELEGRAM_CHANNEL_LIMITS.page),
    nextBefore: z.number().int().positive().nullable(),
    redaction: z.enum(['known-patterns-and-current-keys', 'key-custody-unavailable']),
  })
  .strict();
export const telegramDeliverySchema = z
  .object({
    id: z.uuid(),
    source: z
      .object({
        kind: z.enum(['run', 'control', 'inspection', 'rejected', 'unknown']),
        id: z.uuid().nullable(),
      })
      .strict(),
    runId: z.uuid().nullable(),
    part: z.number().int().nonnegative(),
    status: z.enum([
      'pending',
      'sending',
      'sent',
      'uncertain',
      'blocked',
      'acknowledged',
      'dismissed',
    ]),
    messageId: z.number().int().positive().nullable(),
    attempts: z.number().int().nonnegative(),
    retryAt: z.iso.datetime().nullable(),
    reason: z
      .enum([
        'rate-limited',
        'api-rejected',
        'process-interrupted',
        'shutdown-interrupted',
        'response-unconfirmed',
        'owner-confirmed',
        'owner-dismissed',
      ])
      .nullable(),
    bodySha256: z.string().regex(/^[a-f0-9]{64}$/u),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .strict();
export const telegramDeliveryPageSchema = z
  .object({
    installationId: z.uuid(),
    items: z.array(telegramDeliverySchema).max(TELEGRAM_CHANNEL_LIMITS.page),
    nextBefore: z.number().int().positive().nullable(),
  })
  .strict();
