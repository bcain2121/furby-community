import { z } from 'zod';
import { gmailAddressSchema } from '../app/gmail-message.js';

export const GMAIL_WATCH_LIMITS = {
  historyRecords: 50,
  candidates: 1000,
  responseBytes: 1024 * 1024,
  metadataBytes: 64 * 1024,
  bodyCharacters: 100000,
  headerCharacters: 1024,
  parts: 128,
  depth: 12,
  workerSeconds: 45,
  requestMs: 10000,
} as const;
export const gmailWatchId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const gmailHistoryId = z.string().regex(/^[1-9][0-9]{0,127}$/);
export const gmailWatchSourceSchema = z
  .object({
    account: gmailAddressSchema,
    labelId: z.string().regex(/^(INBOX|Label_[A-Za-z0-9_-]{1,100})$/),
    sender: gmailAddressSchema.optional(),
    subjectContains: z.string().trim().max(200).default(''),
    includeBody: z.boolean().default(false),
  })
  .strict();
export const gmailWatchCursorSchema = z
  .object({ historyId: gmailHistoryId, pageToken: z.string().min(1).max(2048).optional() })
  .strict();
export const gmailWatchReadSchema = z.discriminatedUnion('operation', [
  z.object({ operation: z.literal('baseline'), source: gmailWatchSourceSchema }).strict(),
  z
    .object({
      operation: z.literal('history'),
      source: gmailWatchSourceSchema,
      cursor: gmailWatchCursorSchema,
    })
    .strict(),
  z
    .object({
      operation: z.literal('message'),
      source: gmailWatchSourceSchema,
      messageId: gmailWatchId,
    })
    .strict(),
]);
const text = z.string().max(GMAIL_WATCH_LIMITS.headerCharacters);
export const gmailWatchBodySchema = z
  .object({
    status: z.enum(['not-requested', 'plain-text', 'truncated', 'unavailable', 'too-large']),
    text: z.string().max(GMAIL_WATCH_LIMITS.bodyCharacters).nullable(),
  })
  .strict()
  .refine(
    (body) =>
      (body.status === 'plain-text' || body.status === 'truncated') === (body.text !== null),
    'Body availability must match its saved text',
  );
export const gmailWatchObservationSchema = z.discriminatedUnion('disposition', [
  z
    .object({
      disposition: z.literal('matched'),
      id: gmailWatchId,
      threadId: gmailWatchId,
      internalDate: z.string().regex(/^[0-9]{1,16}$/),
      sender: gmailAddressSchema,
      subject: text,
      body: gmailWatchBodySchema,
    })
    .strict(),
  z
    .object({
      disposition: z.literal('filtered'),
      id: gmailWatchId,
      reason: z.enum(['label', 'sender', 'subject']),
    })
    .strict(),
  z.object({ disposition: z.literal('missing'), id: gmailWatchId }).strict(),
  z
    .object({
      disposition: z.literal('unsupported'),
      id: gmailWatchId,
      reason: z.enum(['headers', 'sender']),
    })
    .strict(),
]);
export const gmailWatchResultSchema = z.discriminatedUnion('operation', [
  z
    .object({
      operation: z.literal('baseline'),
      account: gmailAddressSchema,
      historyId: gmailHistoryId,
    })
    .strict(),
  z
    .object({
      operation: z.literal('history'),
      account: gmailAddressSchema,
      from: gmailWatchCursorSchema,
      next: gmailWatchCursorSchema,
      complete: z.boolean(),
      candidates: z
        .array(z.object({ id: gmailWatchId, threadId: gmailWatchId }).strict())
        .max(GMAIL_WATCH_LIMITS.candidates),
    })
    .strict(),
  z
    .object({
      operation: z.literal('message'),
      account: gmailAddressSchema,
      observation: gmailWatchObservationSchema,
    })
    .strict(),
]);
export const gmailWatchFailureSchema = z.enum([
  'authority-changed',
  'account-unavailable',
  'wrong-account',
  'cursor-expired',
  'rate-limited',
  'source-unavailable',
  'invalid-source',
  'source-too-large',
  'source-changed',
  'worker-stopped',
  'worker-deadline',
  'reader-busy',
]);
export type GmailWatchFailure = z.infer<typeof gmailWatchFailureSchema>;
export class GmailWatchError extends Error {
  constructor(
    readonly reason: GmailWatchFailure,
    readonly retryAfterSeconds?: number,
  ) {
    super(reason);
    this.name = 'GmailWatchError';
  }
}
export type GmailWatchSource = z.infer<typeof gmailWatchSourceSchema>;
export type GmailWatchCursor = z.infer<typeof gmailWatchCursorSchema>;
export type GmailWatchRead = z.infer<typeof gmailWatchReadSchema>;
export type GmailWatchResult = z.infer<typeof gmailWatchResultSchema>;
export type GmailWatchObservation = z.infer<typeof gmailWatchObservationSchema>;
