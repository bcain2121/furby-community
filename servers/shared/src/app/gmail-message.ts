import crypto from 'node:crypto';
import { z } from 'zod';
import { rejectAuthChatInput } from './auth-input-policy.js';

export const GMAIL_LIMITS = {
  recipients: 10,
  attachments: 5,
  attachmentBytes: 6 * 1024 * 1024,
  bodyCharacters: 32000,
  drafts: 1024,
  actions: 2048,
  requestMs: 15000,
  replyBytes: 16 * 1024 * 1024,
  verificationCandidates: 20,
  verificationMetadataBytes: 65536,
} as const;
export const gmailAddressSchema = z
  .string()
  .email()
  .max(254)
  .refine((value) => !/[\r\n<>]/.test(value))
  .toLowerCase();
export const messageChannelSchema = z
  .string()
  .trim()
  .min(1)
  .max(40)
  .regex(/^[a-z0-9][a-z0-9_-]*$/i)
  .toLowerCase();
const recipientTokenSchema = z
  .string()
  .trim()
  .min(1)
  .max(254)
  .refine((value) => !/[\r\n\x00]/.test(value));
const CHANNEL_LABELS: Record<string, string> = {
  gmail: 'Gmail',
  email: 'Email',
  whatsapp: 'WhatsApp',
  instagram: 'Instagram',
  sms: 'SMS',
  imessage: 'iMessage',
  slack: 'Slack',
  telegram: 'Telegram',
  discord: 'Discord',
  linkedin: 'LinkedIn',
  x: 'X',
  message: 'Message',
};
export function defaultMessageChannelLabel(channel: string) {
  const slug = (channel || 'gmail').trim().toLowerCase();
  return (
    CHANNEL_LABELS[slug] ??
    slug.replace(/[-_]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase())
  );
}
export function effectiveMessageMode(input: {
  channel?: string;
  channelLabel?: string;
  format?: 'email' | 'chat';
  delivery?: 'connector' | 'agent';
}) {
  const channel = (input.channel || 'gmail').trim().toLowerCase();
  const delivery = input.delivery ?? (channel === 'gmail' ? 'connector' : 'agent');
  const format =
    input.format ?? (channel === 'gmail' || channel === 'email' ? 'email' : 'chat');
  const channelLabel = input.channelLabel?.trim() || defaultMessageChannelLabel(channel);
  return { channel, channelLabel, format, delivery } as const;
}
export const rawGmailContentSchema = z
  .object({
    channel: messageChannelSchema.default('gmail'),
    channelLabel: z
      .string()
      .trim()
      .max(60)
      .refine((value) => !/[\r\n\x00]/.test(value))
      .default(''),
    format: z.enum(['email', 'chat']).optional(),
    delivery: z.enum(['connector', 'agent']).optional(),
    contextSummary: z
      .string()
      .trim()
      .max(400)
      .refine((value) => !/[\r\n\x00]/.test(value))
      .default(''),
    account: z
      .string()
      .trim()
      .max(254)
      .refine((value) => !/[\r\n\x00]/.test(value))
      .default(''),
    to: z.array(recipientTokenSchema).min(1).max(GMAIL_LIMITS.recipients),
    cc: z.array(recipientTokenSchema).max(GMAIL_LIMITS.recipients).default([]),
    bcc: z.array(recipientTokenSchema).max(GMAIL_LIMITS.recipients).default([]),
    subject: z
      .string()
      .max(200)
      .refine((value) => !/[\r\n\x00]/.test(value))
      .default(''),
    body: z.string().min(1).max(GMAIL_LIMITS.bodyCharacters),
    attachmentVersionIds: z.array(z.uuid()).max(GMAIL_LIMITS.attachments).default([]),
  })
  .strict();
export const gmailContentSchema = rawGmailContentSchema.superRefine((value, ctx) => {
    const mode = effectiveMessageMode(value);
    if (mode.delivery === 'connector') {
      if (!gmailAddressSchema.safeParse(value.account).success)
        ctx.addIssue({ code: 'custom', path: ['account'], message: 'Enter a valid Gmail address' });
      for (const field of ['to', 'cc', 'bcc'] as const)
        for (const entry of value[field])
          if (!gmailAddressSchema.safeParse(entry).success)
            ctx.addIssue({
              code: 'custom',
              path: [field],
              message: 'Connector email recipients must be valid email addresses',
            });
    }
    if (mode.format === 'email' && value.subject.trim().length < 1)
      ctx.addIssue({ code: 'custom', path: ['subject'], message: 'Enter a subject line' });
    const normalizedRecipients = [...value.to, ...value.cc, ...value.bcc].map((entry) =>
      mode.delivery === 'connector' ? entry.toLowerCase() : entry.trim(),
    );
    if (
      normalizedRecipients.length > GMAIL_LIMITS.recipients ||
      new Set(normalizedRecipients).size !== normalizedRecipients.length
    )
      ctx.addIssue({ code: 'custom', message: 'Use at most ten distinct recipients' });
    if (new Set(value.attachmentVersionIds).size !== value.attachmentVersionIds.length)
      ctx.addIssue({ code: 'custom', message: 'Select each exact attachment version once' });
  });
export type GmailContent = z.infer<typeof gmailContentSchema>;
export function normalizeMessageContent(raw: z.input<typeof gmailContentSchema>): GmailContent {
  const parsed = gmailContentSchema.parse(raw);
  const mode = effectiveMessageMode(parsed);
  return {
    ...parsed,
    channel: mode.channel,
    channelLabel: mode.channelLabel,
    format: mode.format,
    delivery: mode.delivery,
    account: mode.delivery === 'connector' ? parsed.account.toLowerCase() : parsed.account.trim(),
    to: parsed.to.map((v) => (mode.delivery === 'connector' ? v.toLowerCase() : v.trim())),
    cc: parsed.cc.map((v) => (mode.delivery === 'connector' ? v.toLowerCase() : v.trim())),
    bcc: parsed.bcc.map((v) => (mode.delivery === 'connector' ? v.toLowerCase() : v.trim())),
    subject: mode.format === 'email' ? parsed.subject : parsed.subject.trim(),
  };
}
export interface GmailAttachment {
  versionId: string;
  name: string;
  mime: string;
  bytes: Buffer;
  sha256: string;
}
export interface GmailPacket {
  account: string;
  operationId: string;
  messageId: string;
  raw: string;
  sha256: string;
  bodySha256: string;
  headersSha256: string;
  reviewedHeadersSha256: string;
  reviewedAt: string;
}
export type GmailVerificationPacket = Pick<
  GmailPacket,
  'messageId' | 'operationId' | 'bodySha256' | 'headersSha256' | 'account'
> &
  Partial<Pick<GmailPacket, 'reviewedHeadersSha256' | 'reviewedAt'>>;
const hash = (value: string | Buffer) => crypto.createHash('sha256').update(value).digest('hex');
const b64 = (value: Buffer) =>
  value
    .toString('base64')
    .match(/.{1,76}/g)
    ?.join('\r\n') ?? '';
function encodedSubject(value: string) {
  const words: string[] = [];
  let part = '';
  for (const character of value) {
    if (Buffer.byteLength(part + character) > 42) {
      words.push(part);
      part = '';
    }
    part += character;
  }
  if (part) words.push(part);
  return words.map((word) => `=?UTF-8?B?${Buffer.from(word).toString('base64')}?=`).join('\r\n ');
}
function parameter(value: string) {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase(),
  );
}
function messageHeaders(value: string) {
  const headers = new Map<string, string[]>();
  for (const line of value.replace(/\r\n[ \t]+/g, ' ').split('\r\n')) {
    const colon = line.indexOf(':');
    if (colon < 1) throw Error('Invalid message headers');
    const key = line.slice(0, colon).toLowerCase();
    headers.set(key, [...(headers.get(key) ?? []), line.slice(colon + 1).trim()]);
  }
  return headers;
}
const originalHeaderKeys = [
  'from',
  'to',
  'cc',
  'bcc',
  'subject',
  'date',
  'message-id',
  'mime-version',
  'content-type',
];
const reviewedHeaderKeys = originalHeaderKeys.filter(
  (key) => key !== 'date' && key !== 'message-id',
);
function headersHash(headers: Map<string, string[]>, keys = originalHeaderKeys) {
  return hash(JSON.stringify(keys.map((key) => [key, headers.get(key) ?? []])));
}
function contentHeaders(content: GmailContent) {
  const addresses = (values: string[]) => values.map((email) => '<' + email + '>').join(',\r\n ');
  return [
    `From: <${content.account}>`,
    `To: ${addresses(content.to)}`,
    ...(content.cc.length ? [`Cc: ${addresses(content.cc)}`] : []),
    ...(content.bcc.length ? [`Bcc: ${addresses(content.bcc)}`] : []),
    'Subject: ' + encodedSubject(content.subject),
  ];
}
/** Derived from the immutable revision, without reopening attachments or changing the original approval hash. */
export function gmailReviewedHeadersHash(input: GmailContent, operationId: string) {
  const content = gmailContentSchema.parse(input);
  z.uuid().parse(operationId);
  return headersHash(
    messageHeaders(
      [
        ...contentHeaders(content),
        'MIME-Version: 1.0',
        `Content-Type: multipart/mixed; boundary="furby-${operationId}"`,
      ].join('\r\n'),
    ),
    reviewedHeaderKeys,
  );
}
export function gmailOriginalHeadersHash(input: GmailContent, operationId: string, at: string) {
  const content = gmailContentSchema.parse(input);
  z.uuid().parse(operationId);
  z.iso.datetime().parse(at);
  return headersHash(
    messageHeaders(
      [
        ...contentHeaders(content),
        'Date: ' + new Date(at).toUTCString(),
        `Message-ID: <furby.${operationId}@assistant.invalid>`,
        'MIME-Version: 1.0',
        `Content-Type: multipart/mixed; boundary="furby-${operationId}"`,
      ].join('\r\n'),
    ),
  );
}
/** Gmail assigns these transport fields; never use them as the reviewed content identity. */
export function validProviderHeaders(messageId: unknown, date: unknown) {
  if (typeof messageId !== 'string' || typeof date !== 'string') return false;
  if (
    !/^<[^<>\s\x00-\x1f@]{1,400}@[A-Za-z0-9.-]{1,100}>$/.test(messageId) ||
    !/^\w{3}, \d{1,2} \w{3} \d{4} \d{2}:\d{2}:\d{2} (?:[+-]\d{4}|GMT|UTC)$/.test(date) ||
    !Number.isFinite(Date.parse(date))
  )
    return false;
  return true;
}
export function gmailProviderHeaders(raw: string) {
  try {
    const text = Buffer.from(raw, 'base64url').toString('utf8');
    const end = text.indexOf('\r\n\r\n');
    if (end < 0 || end > 32768) return null;
    const headers = messageHeaders(text.slice(0, end));
    const ids = headers.get('message-id');
    const dates = headers.get('date');
    if (ids?.length !== 1 || dates?.length !== 1) return null;
    const messageId = ids[0];
    const date = dates[0];
    if (!validProviderHeaders(messageId, date)) return null;
    return { messageId, date };
  } catch {
    return null;
  }
}

/** Build once from frozen reviewed content and immutable versions. No path, shell, HTML or provider call. */
export function gmailPacket(
  input: z.input<typeof gmailContentSchema>,
  attachments: GmailAttachment[],
  operationId: string,
  at: string,
): GmailPacket {
  const content = normalizeMessageContent(input);
  z.uuid().parse(operationId);
  z.iso.datetime().parse(at);
  rejectAuthChatInput(
    [content.subject, content.contextSummary, content.body].filter(Boolean).join('\n'),
  );
  if (
    attachments.length !== content.attachmentVersionIds.length ||
    attachments.some(
      (file, index) =>
        file.versionId !== content.attachmentVersionIds[index] ||
        file.sha256 !== hash(file.bytes) ||
        !file.name ||
        file.name.length > 160 ||
        /[\r\n\x00]/.test(file.name) ||
        !/^[-a-zA-Z0-9.+]+\/[-a-zA-Z0-9.+]+$/.test(file.mime),
    ) ||
    attachments.reduce((sum, file) => sum + file.bytes.length, 0) > GMAIL_LIMITS.attachmentBytes
  )
    throw Error('Exact reviewed Gmail attachments are unavailable or exceed their limits');
  if (content.delivery === 'agent') {
    const headersPayload = JSON.stringify({
      channel: content.channel,
      channelLabel: content.channelLabel,
      format: content.format,
      account: content.account,
      to: content.to,
      cc: content.cc,
      bcc: content.bcc,
      subject: content.subject,
      contextSummary: content.contextSummary,
    });
    const bodyPayload = JSON.stringify({
      body: content.body,
      attachments: attachments.map((file) => ({
        versionId: file.versionId,
        name: file.name,
        mime: file.mime,
        sha256: file.sha256,
      })),
    });
    const envelope = JSON.stringify({
      operationId,
      reviewedAt: at,
      headers: JSON.parse(headersPayload),
      payload: JSON.parse(bodyPayload),
    });
    const headersDigest = hash(headersPayload);
    const bodyDigest = hash(bodyPayload);
    return {
      account: content.account || `agent:${content.channel}`,
      operationId,
      messageId: `furby.${operationId}@assistant.invalid`,
      raw: Buffer.from(envelope, 'utf8').toString('base64url'),
      sha256: hash(envelope),
      bodySha256: bodyDigest,
      headersSha256: headersDigest,
      reviewedHeadersSha256: headersDigest,
      reviewedAt: at,
    };
  }
  const boundary = 'furby-' + operationId;
  const parts = [
    `--${boundary}\r\nContent-Type: text/plain; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${b64(Buffer.from(content.body))}\r\n`,
  ];
  for (const file of attachments)
    parts.push(
      `--${boundary}\r\nContent-Type: ${file.mime}\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: attachment; filename*=UTF-8''${parameter(file.name)}\r\n\r\n${b64(file.bytes)}\r\n`,
    );
  const mimeBody = parts.join('') + `--${boundary}--\r\n`;
  const bodySha256 = hash(mimeBody);
  const messageId = `furby.${operationId}@assistant.invalid`;
  const headers = [
    ...contentHeaders(content),
    'Date: ' + new Date(at).toUTCString(),
    `Message-ID: <${messageId}>`,
    `X-Furby-Operation: ${operationId}`,
    `X-Furby-Content-SHA256: ${bodySha256}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="${boundary}"`,
  ];
  const raw = Buffer.from(headers.join('\r\n') + '\r\n\r\n' + mimeBody);
  return {
    account: content.account,
    operationId,
    messageId,
    raw: raw.toString('base64url'),
    sha256: hash(raw),
    bodySha256,
    headersSha256: headersHash(messageHeaders(headers.join('\r\n'))),
    reviewedHeadersSha256: gmailReviewedHeadersHash(content, operationId),
    reviewedAt: at,
  };
}

/** Gmail may add transport headers. Confirmation still requires the exact submitted MIME body. */
export function matchesGmailPacket(
  raw: string,
  packet: GmailVerificationPacket,
  allowGmailAssignedHeaders = false,
) {
  if (raw.length > GMAIL_LIMITS.replyBytes || !/^[A-Za-z0-9_-]+={0,2}$/.test(raw)) return false;
  const bytes = Buffer.from(raw, 'base64url');
  const text = bytes.toString('utf8');
  const boundary = text.indexOf('\r\n\r\n');
  if (boundary < 0 || boundary > 32768) return false;
  let headers: Map<string, string[]>;
  try {
    headers = messageHeaders(text.slice(0, boundary));
  } catch {
    return false;
  }
  const one = (key: string) => (headers.get(key)?.length === 1 ? headers.get(key)![0] : undefined);
  const identity = allowGmailAssignedHeaders
    ? !!gmailProviderHeaders(raw) &&
      !!packet.reviewedHeadersSha256 &&
      headersHash(headers, reviewedHeaderKeys) === packet.reviewedHeadersSha256
    : one('message-id') === `<${packet.messageId}>` &&
      headersHash(headers) === packet.headersSha256;
  return (
    identity &&
    one('x-furby-operation') === packet.operationId &&
    one('x-furby-content-sha256') === packet.bodySha256 &&
    one('from') === `<${packet.account}>` &&
    hash(Buffer.from(text.slice(boundary + 4))) === packet.bodySha256
  );
}
