import type { AppStore } from './store.js';
import { validProviderHeaders, type GmailContent } from './gmail-message.js';

// Only a complete Gmail API payload can prove a plain text message. A summary,
// snippet, truncated result or missing Bcc is not evidence of an exact match.
const record = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === 'object' && !Array.isArray(v);
export function providerId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9_-]{1,128}$/.test(value) &&
    !/^(composio_|sent_)/i.test(value)
  );
}
function unwrap(raw: unknown) {
  if (
    !record(raw) ||
    raw.error ||
    raw.success === false ||
    raw.successful === false ||
    raw.truncated
  )
    return null;
  const item = 'response_data' in raw ? raw.response_data : raw;
  if (
    !record(item) ||
    item.error ||
    item.truncated ||
    item.success === false ||
    item.successful === false
  )
    return null;
  if (item.id !== undefined && item.messageId !== undefined && item.id !== item.messageId)
    return null;
  return item;
}
export function sendReceipt(value: unknown) {
  const raw = unwrap(value),
    messageId = raw?.id ?? raw?.messageId;
  if (!providerId(messageId) || (raw?.threadId != null && !providerId(raw.threadId)))
    throw Error('No provider message receipt');
  return { messageId, threadId: providerId(raw?.threadId) ? raw.threadId : null };
}
export function matchesSent(
  value: unknown,
  id: string,
  content: GmailContent,
  threadId: string | null,
) {
  const m = unwrap(value);
  if (
    !m ||
    !providerId(id) ||
    (m.id ?? m.messageId) !== id ||
    (m.threadId != null && !providerId(m.threadId)) ||
    (threadId !== null && m.threadId !== threadId) ||
    content.attachmentVersionIds.length ||
    content.delivery !== 'connector'
  )
    return false;
  const labels = m.labelIds,
    p = m.payload;
  if (
    !Array.isArray(labels) ||
    !labels.every((label) => typeof label === 'string') ||
    !labels.includes('SENT') ||
    ['TRASH', 'SPAM', 'DRAFT'].some((x) => labels.includes(x)) ||
    !record(p) ||
    p.mimeType !== 'text/plain' ||
    p.filename !== '' ||
    (p.parts !== undefined && (!Array.isArray(p.parts) || p.parts.length)) ||
    !Array.isArray(p.headers) ||
    p.headers.length > 256 ||
    !record(p.body) ||
    'attachmentId' in p.body
  )
    return false;
  const headers = new Map<string, string>();
  for (const h of p.headers) {
    if (
      !record(h) ||
      typeof h.name !== 'string' ||
      typeof h.value !== 'string' ||
      !/^[!-9;-~]+$/.test(h.name) ||
      /[\r\n\0]/.test(h.value)
    )
      return false;
    const name = h.name.toLowerCase();
    if (name.startsWith('resent-') || name === 'content-disposition') return false;
    if (!['from', 'to', 'cc', 'bcc', 'subject', 'content-type'].includes(name)) continue;
    if (headers.has(name)) return false;
    headers.set(name, h.value);
  }
  const addresses = (name: string, expected: string[]) => {
    if (!expected.length) return !headers.has(name);
    const values = headers
      .get(name)
      ?.split(',')
      .map((v) =>
        v
          .trim()
          .replace(/^<([^<>]+)>$/, '$1')
          .toLowerCase(),
      );
    return (
      values?.length === expected.length && expected.every((v, i) => v.toLowerCase() === values[i])
    );
  };
  if (
    !addresses('from', [content.account]) ||
    !addresses('to', content.to) ||
    !addresses('cc', content.cc) ||
    !addresses('bcc', content.bcc) ||
    headers.get('subject') !== content.subject ||
    !/^text\/plain(?:;\s*charset=(?:utf-8|"utf-8"))?$/i.test(headers.get('content-type') ?? '')
  )
    return false;
  const data = p.body.data;
  if (typeof data !== 'string' || data.length > 200000 || !/^[\w-]+={0,2}$/.test(data))
    return false;
  if (data.includes('=') && data.length % 4 !== 0) return false;
  const bytes = Buffer.from(data, 'base64url');
  return (
    bytes.length === p.body.size &&
    bytes.toString('base64url') === data.replace(/=+$/, '') &&
    bytes.equals(Buffer.from(content.body))
  );
}
// Existing native checks recorded provider headers. Older Composio lookups
// did not inspect the approved content. Do not rewrite historical receipts.
export function savedHeaders(text: string | null) {
  if (!text || text.length > 2048) return null;
  try {
    const h: unknown = JSON.parse(text);
    if (!record(h) || !validProviderHeaders(h.messageId, h.date)) return null;
    return { messageId: h.messageId as string, date: h.date as string };
  } catch {
    return null;
  }
}
export const exactMatch = 'matched-sent-content-v1';
export function projectReceipt<
  T extends {
    id: string;
    status: string;
    messageId: string | null;
    confirmedAt: string | null;
    checkedAt: string | null;
  },
>(store: AppStore, row: T) {
  const synthetic =
    row.messageId !== null &&
    !providerId(row.messageId) &&
    /^(composio_|sent_)/i.test(row.messageId);
  const proved =
    providerId(row.messageId) &&
    row.status === 'confirmed' &&
    row.checkedAt &&
    row.confirmedAt &&
    (
      store.db
        .prepare(
          `SELECT reason,provider_headers_json FROM app_gmail_checks
      WHERE action_id=? AND status='completed' AND (reason=? OR (reason IS NULL AND provider_headers_json IS NOT NULL))`,
        )
        .all(row.id, exactMatch) as {
        reason: string | null;
        provider_headers_json: string | null;
      }[]
    ).some(
      (check) => check.reason === exactMatch || savedHeaders(check.provider_headers_json) !== null,
    );
  if (proved) return row;
  const status =
    synthetic && ['confirmed', 'accepted'].includes(row.status)
      ? 'uncertain'
      : row.status === 'confirmed'
        ? providerId(row.messageId)
          ? 'accepted'
          : 'uncertain'
        : row.status;
  return { ...row, status, messageId: synthetic ? null : row.messageId, confirmedAt: null };
}
