import crypto from 'node:crypto';
import { z } from 'zod';

/** Foundation only: these types do not register a tool or grant Calendar write access. */
const calendarDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/u)
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
  }, 'Use a real calendar date in YYYY-MM-DD format');
const timeZone = z
  .string()
  .min(1)
  .max(100)
  .refine((value) => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, 'Use an IANA time zone');
const offsetTime = z.iso
  .datetime({ offset: true })
  .refine(
    (value) => Number.isFinite(Date.parse(value)),
    'Use a real timestamp with an explicit offset',
  );
const allDay = z
  .object({ kind: z.literal('all-day'), startDate: calendarDate, endDateExclusive: calendarDate })
  .strict()
  .refine(
    (value) => value.endDateExclusive > value.startDate,
    'The exclusive end date must follow the start date',
  );
const timed = z
  .object({ kind: z.literal('timed'), start: offsetTime, end: offsetTime, timeZone })
  .strict()
  .refine(
    (value) => Date.parse(value.end) > Date.parse(value.start),
    'The end time must follow the start time',
  );

export const calendarEventContentSchema = z
  .object({
    connectionId: z.uuid(),
    accountId: z.string().trim().min(1).max(200),
    calendarId: z.string().trim().min(1).max(1024),
    title: z.string().trim().min(1).max(200),
    description: z.string().max(4000).default(''),
    location: z.string().max(1000).default(''),
    timing: z.discriminatedUnion('kind', [allDay, timed]),
  })
  .strict();
export type CalendarEventContent = z.infer<typeof calendarEventContentSchema>;
export const prepareCalendarEventSchema = z
  .object({ content: calendarEventContentSchema })
  .strict();
export const calendarEventRevisionRequestSchema = z
  .object({ revision: z.number().int().positive(), requestKey: z.uuid() })
  .strict();

// A future executor must compare these bindings immediately before dispatch, not merely at review.
const bindingSchema = z
  .object({
    draftId: z.uuid(),
    revision: z.number().int().positive(),
    reviewId: z.uuid(),
    deviceId: z.uuid(),
    connectionConfigHash: z.string().regex(/^[a-f0-9]{64}$/u),
    accountRevision: z.string().min(1).max(200),
    calendarTitle: z.string().min(1).max(1024),
    calendarAccessRole: z.enum(['owner', 'writer']),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type CalendarEventReviewBinding = z.infer<typeof bindingSchema>;

/** Immutable review packet, not provider arguments. No attendees, recurrence, conference or invitations. */
export function calendarEventReviewPacket(raw: unknown, binding: CalendarEventReviewBinding) {
  const content = calendarEventContentSchema.parse(raw),
    review = bindingSchema.parse(binding);
  // Google accepts lower-case hexadecimal IDs. Stable for this draft revision across review refreshes.
  // The future transport must prove its provider supports caller-supplied IDs before enabling writes.
  const providerEventId = crypto
    .createHash('sha256')
    .update(`furby-calendar-v1:${review.draftId}:${review.revision}`)
    .digest('hex');
  const packet = {
    version: 1 as const,
    operation: 'create-calendar-event' as const,
    content,
    review,
    providerEventId,
    policy: {
      attendees: [] as string[],
      sendUpdates: 'none' as const,
      conference: false,
      recurrence: false,
    },
  };
  const sha256 = crypto.createHash('sha256').update(JSON.stringify(packet)).digest('hex');
  return { ...packet, sha256 };
}

export type CalendarEventReviewPacket = ReturnType<typeof calendarEventReviewPacket>;
/** Re-parse and re-hash the frozen packet. Call only with fresh authority/account/calendar metadata. */
export function assertCalendarEventReview(
  packet: CalendarEventReviewPacket,
  current: {
    deviceId: string;
    revision: number;
    connectionConfigHash: string;
    accountRevision: string;
    calendarId: string;
    accountId: string;
    calendarTitle: string;
    calendarAccessRole: string;
    now: number;
  },
) {
  const rebuilt = calendarEventReviewPacket(packet.content, packet.review);
  if (JSON.stringify(rebuilt) !== JSON.stringify(packet))
    throw Error('Calendar review packet changed');
  const r = packet.review,
    c = packet.content;
  if (
    r.deviceId !== current.deviceId ||
    r.revision !== current.revision ||
    r.connectionConfigHash !== current.connectionConfigHash ||
    r.accountRevision !== current.accountRevision ||
    c.calendarId !== current.calendarId ||
    c.accountId !== current.accountId ||
    r.calendarTitle !== current.calendarTitle ||
    r.calendarAccessRole !== current.calendarAccessRole ||
    !Number.isFinite(current.now) ||
    current.now >= r.expiresAt
  )
    throw Error('Calendar approval is stale; review the exact event again');
}
