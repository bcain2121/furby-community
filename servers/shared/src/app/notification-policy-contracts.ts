import { z } from 'zod';
import { attentionItemSchema } from './attention.js';

const localTime = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/u);
const zone = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return !/^[+-]/u.test(value);
    } catch {
      return false;
    }
  }, 'Choose a supported IANA timezone');
export const NOTICE_LIMITS = {
  page: 20,
  batches: 100000,
  memberships: 1000000,
  policyReceipts: 2048,
} as const;
export const notificationFieldsSchema = z
  .object({
    routine: z.enum(['immediate', 'digest', 'off']),
    needsInput: z.boolean(),
    digestMinutes: z.union([z.literal(15), z.literal(30), z.literal(60), z.literal(180)]),
    quiet: z
      .object({ enabled: z.boolean(), start: localTime, end: localTime, timeZone: zone })
      .strict()
      .refine(
        (value) => !value.enabled || value.start !== value.end,
        'Choose different quiet start and end times',
      ),
    needsInputDuringQuiet: z.boolean(),
    attribution: z.enum(['companion', 'source']),
    showNames: z.boolean(),
    showPreviews: z.boolean().default(true),
  })
  .strict();
export type NotificationFields = z.infer<typeof notificationFieldsSchema>;
export const DEFAULT_NOTIFICATION_FIELDS: NotificationFields = {
  routine: 'immediate',
  needsInput: true,
  digestMinutes: 30,
  quiet: { enabled: false, start: '22:00', end: '07:00', timeZone: 'UTC' },
  needsInputDuringQuiet: false,
  attribution: 'companion',
  showNames: false,
  showPreviews: true,
};
export const notificationPolicySchema = z.object({
  revision: z.number().int().nonnegative(),
  fields: notificationFieldsSchema,
  updatedAt: z.iso.datetime(),
});
export const notificationPreviewRequestSchema = z
  .object({ fields: notificationFieldsSchema })
  .strict();
export const notificationChangeSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    fields: notificationFieldsSchema,
    requestKey: z.uuid(),
  })
  .strict();
export const notificationPreviewSchema = z.object({
  revision: z.number().int().nonnegative(),
  fields: notificationFieldsSchema,
  observedAt: z.iso.datetime(),
  quietNow: z.boolean(),
  nextRoutineAt: z.iso.datetime().nullable(),
  nextNeedsInputAt: z.iso.datetime().nullable(),
  pending: z.object({
    routine: z.number().int().nonnegative(),
    needsInput: z.number().int().nonnegative(),
  }),
});
export const notificationAcceptedSchema = z.object({
  policy: notificationPolicySchema,
  acceptedRevision: z.number().int().positive(),
  replayed: z.boolean(),
});
export const noticeNextRequestSchema = z
  .object({
    routeRevision: z.number().int().nonnegative(),
    legacyAfter: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    sourceVersion: z.union([z.literal(2), z.literal(3)]).optional(),
  })
  .strict();
export const noticeReceiptRequestSchema = z
  .object({
    routeRevision: z.number().int().nonnegative(),
    outcome: z.enum(['posted', 'uncertain', 'seen']),
  })
  .strict();
export const noticeBatchSchema = z.object({
  id: z.uuid(),
  routeRevision: z.number().int().nonnegative(),
  policyRevision: z.number().int().nonnegative(),
  category: z.enum(['routine', 'needs-input']),
  mode: z.enum(['immediate', 'digest']),
  count: z.number().int().positive(),
  availableCount: z.number().int().nonnegative(),
  firstSeq: z.number().int().positive(),
  lastSeq: z.number().int().positive(),
  createdAt: z.iso.datetime(),
  state: z.enum(['ready', 'suppressed', 'retired', 'obsolete']),
  outcome: z.enum(['posted', 'uncertain', 'seen']).nullable(),
  outcomeAt: z.iso.datetime().nullable(),
  displayAgentId: z.uuid(),
  displayName: z.string(),
  showNames: z.boolean(),
});
export const noticePreviewLookSchema = z.object({
  mode: z.enum(['character', 'image']),
  shape: z.string(),
  color: z.string(),
  face: z.string(),
  glasses: z.string(),
});
export const noticePreviewSchema = z.object({
  senderName: z.string(),
  senderLook: noticePreviewLookSchema.optional(),
  headline: z.string(),
  body: z.string(),
  lines: z.array(z.string()).max(6),
});
export type NoticePreview = z.infer<typeof noticePreviewSchema>;
export const noticeNextSchema = z.object({
  batch: noticeBatchSchema.nullable(),
  preview: noticePreviewSchema.nullable().optional(),
  nextCheckAt: z.iso.datetime().nullable(),
  serverTime: z.iso.datetime(),
  policy: notificationPolicySchema,
});
export const noticeItemsSchema = z.object({
  batch: noticeBatchSchema,
  items: z.array(attentionItemSchema).max(NOTICE_LIMITS.page),
  nextAfter: z.number().int().positive().nullable(),
});
export const noticeHistorySchema = z.object({
  batches: z.array(noticeBatchSchema).max(NOTICE_LIMITS.page),
  nextBefore: z.uuid().nullable(),
});
