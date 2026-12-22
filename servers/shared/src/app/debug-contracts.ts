import { z } from 'zod';

export const DEBUG_HISTORY_LIMITS = {
  page: 10,
  stopTargets: 10,
  stopCommands: 100000,
  cursorBytes: 2048,
} as const;
export const debugHistoryRequestSchema = z
  .object({
    agentId: z.uuid().optional(),
    before: z.string().min(1).max(DEBUG_HISTORY_LIMITS.cursorBytes).optional(),
  })
  .strict();
export const chatStopTextSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine(
    (value) =>
      /^\/?(?:stop|stop now|stop that|stop working|please stop|stop please|cancel|cancel that)[.!?]*$/i.test(
        value.replace(/\s+/g, ' '),
      ),
    'Use an explicit stop command',
  );
export const chatStopRequestSchema = z
  .object({
    requestKey: z.uuid(),
    text: chatStopTextSchema,
    targets: z
      .array(z.uuid())
      .max(DEBUG_HISTORY_LIMITS.stopTargets)
      .refine((ids) => new Set(ids).size === ids.length, 'Choose each run once'),
  })
  .strict();
export const chatStopReceiptSchema = z.object({
  id: z.uuid(),
  threadId: z.uuid(),
  requestKey: z.uuid(),
  text: z.string(),
  createdAt: z.iso.datetime(),
  runs: z
    .array(z.object({ id: z.uuid(), threadId: z.uuid(), status: z.string() }))
    .max(DEBUG_HISTORY_LIMITS.stopTargets),
});
export const debugInputSchema = z.object({
  id: z.string(),
  sourceId: z.uuid(),
  kind: z.enum(['message', 'guidance', 'stop']),
  agentId: z.uuid(),
  agentName: z.string(),
  agentNameAtSend: z.string(),
  threadId: z.uuid(),
  threadKind: z.string(),
  taskId: z.uuid().nullable(),
  runId: z.uuid().nullable(),
  requestKey: z.uuid().nullable(),
  text: z.string(),
  at: z.string(),
  status: z.string(),
  requestedModel: z.string().nullable(),
  effectiveModel: z.string().nullable(),
  error: z.string().nullable(),
  attachmentVersionIds: z.array(z.uuid()),
  voiceSourceId: z.uuid().nullable(),
  targets: z.array(z.object({ id: z.uuid(), status: z.string() })),
  textWithheld: z.boolean(),
  textRedacted: z.boolean(),
});
export const debugHistoryPageSchema = z.object({
  installationId: z.uuid(),
  agentId: z.uuid().nullable(),
  entries: z.array(debugInputSchema).max(DEBUG_HISTORY_LIMITS.page),
  nextBefore: z.string().nullable(),
  observedAt: z.iso.datetime(),
  redaction: z.enum(['known-patterns-and-current-keys', 'key-custody-unavailable']),
  coverage: z.object({
    acceptedMessages: z.literal(true),
    guidance: z.literal(true),
    recordedStops: z.boolean(),
    historicalStopText: z.literal(false),
    phoneAttempts: z.literal(false),
  }),
});
