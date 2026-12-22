import { z } from 'zod';
const reference = { searchId: z.uuid(), toolkit: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/u) };
export const composioActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('search'), query: z.string().trim().min(2).max(200), toolkit: z.string().regex(/^[a-z][a-z0-9_]{0,79}$/u).optional() }).strict(),
  z.object({ action: z.literal('accounts'), ...reference }).strict(),
  z
    .object({
      action: z.literal('schema'),
      ...reference,
      toolSlug: z.string().regex(/^[A-Z][A-Z0-9_]{1,199}$/u),
    })
    .strict(),
  z
    .object({
      action: z.literal('grant'),
      ...reference,
      accountId: z.string().min(1).max(200),
      agentId: z.uuid(),
      enabled: z.boolean(),
    })
    .strict(),
  z.object({ action: z.literal('grants'), ...reference, agentId: z.uuid().optional() }).strict(),
  z
    .object({
      action: z.literal('connect'),
      ...reference,
      alias: z.string().trim().max(120).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('disconnect'),
      ...reference,
      accountId: z.string().min(1).max(200),
    })
    .strict(),
  z
    .object({
      action: z.literal('calendars'),
      ...reference,
      accountId: z.string().min(1).max(200),
      pageToken: z.string().max(2048).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal('events'),
      ...reference,
      accountId: z.string().min(1).max(200),
      calendarId: z.string().min(1).max(1024),
      pageToken: z.string().max(2048).optional(),
    })
    .strict(),
]);
export const composioRequestSchema = z
  .object({
    requestKey: z.uuid(),
    connectionId: z.uuid(),
    operation: composioActionSchema,
    chatContextId: z.uuid().optional(),
  })
  .strict();
export type ComposioAction = z.infer<typeof composioActionSchema>;
export function composioData(raw: any): any {
  for (let n = 0; n < 5; n++) {
    if (raw?.isError || raw?.successful === false)
      throw Error('Composio could not complete this request');
    if (Array.isArray(raw?.content)) {
      const text = raw.content.find(
        (p: any) => p.type === 'text' && typeof p.text === 'string',
      )?.text;
      if (text) {
        try {
          raw = JSON.parse(text);
          continue;
        } catch {}
      }
    }
    if (raw?.structuredContent) {
      raw = raw.structuredContent;
      continue;
    }
    if (raw?.data) {
      raw = raw.data;
      continue;
    }
    return raw;
  }
  return raw;
}
export function projectComposioSearch(raw: any) {
  const d = composioData(raw);
  const statuses = d.toolkit_connection_statuses ?? [];
  return {
    sessionId: String(d.session?.id ?? ''),
    apps: statuses.map((s: any) => ({
      slug: String(s.toolkit),
      name: String(s.toolkit)
        .replace(/googlecalendar/gu, 'Google Calendar')
        .replaceAll('_', ' '),
      description: String(s.description ?? '').slice(0, 1000),
      connected: s.has_active_connection === true,
    })),
    tools: Object.entries(d.tool_schemas ?? {}).map(([slug, t]: [string, any]) => ({
      slug,
      description: String(t.description ?? '').slice(0, 2000),
      inputSchema: t.input_schema ?? null,
    })),
  };
}

export const integrationOperationSchema = z.object({
  id: z.uuid(),
  connectionId: z.uuid(),
  action: z.enum([
    'search',
    'accounts',
    'schema',
    'connect',
    'disconnect',
    'grant',
    'grants',
    'calendars',
    'events',
  ]),
  status: z.enum(['running', 'succeeded', 'uncertain']),
  data: z.json().nullable(),
});
export function projectAccounts(accounts: any[]) {
  return accounts
    .slice(0, 100)
    .map((a) => ({
      id: String(a.id ?? a.account_id ?? a.connected_account_id ?? ''),
      alias: String(a.alias ?? '').slice(0, 120),
      status: String(a.status ?? 'unknown').slice(0, 32),
    }))
    .filter((a) => a.id);
}
export function projectCalendarRead(raw: any, action: 'calendars' | 'events', slug: string) {
  const results = composioData(raw).results;
  if (!Array.isArray(results) || results.length !== 1 || results[0].tool_slug !== slug)
    throw Error('Unexpected Calendar result');
  const response = results[0].response;
  if (response?.successful !== true) throw Error('Calendar read failed');
  const d = response.data ?? {};
  const source = action === 'calendars' ? d.calendars : (d.items ?? d.events);
  if (!Array.isArray(source)) throw Error('Calendar result has no list');
  const items = source.map((i: any) =>
    action === 'calendars'
      ? {
          id: String(i.id),
          title: String(i.summary ?? i.id),
          primary: i.primary === true,
          timeZone: String(i.timeZone ?? ''),
          accessRole: String(i.accessRole ?? ''),
        }
      : {
          id: String(i.id),
          title: String(i.summary ?? 'Untitled event'),
          status: String(i.status ?? ''),
          start: String(i.start?.dateTime ?? i.start?.date ?? ''),
          end: String(i.end?.dateTime ?? i.end?.date ?? ''),
        },
  );
  return {
    items,
    composioLogId: typeof d.composioLogId === 'string' ? d.composioLogId : null,
    nextPageToken: d.next_page_token ?? d.nextPageToken ?? null,
    timeZone: d.timeZone ?? null,
  };
}
/** Defense in depth in the native no-model worker; remote shell/proxy and writes are never dispatched. */
export function validateCatalogCall(tool: string, args: any) {
  const session = z.string().min(1).max(200),
    toolkit = z.string().regex(/^[a-z][a-z0-9_]{0,79}$/u);
  const slugs = z.enum(['GOOGLECALENDAR_LIST_CALENDARS', 'GOOGLECALENDAR_EVENTS_LIST']);
  if (tool === 'COMPOSIO_SEARCH_TOOLS')
    return z
      .object({
        queries: z.array(z.object({ use_case: z.string().min(2).max(200) }).strict()).length(1),
        session: z.object({ generate_id: z.literal(true) }).strict(),
      })
      .strict()
      .parse(args);
  if (tool === 'COMPOSIO_MANAGE_CONNECTIONS')
    return z
      .object({
        session_id: session,
        toolkits: z
          .array(
            z
              .object({
                name: toolkit,
                action: z.enum(['list', 'add', 'remove']),
                alias: z.string().max(120).optional(),
                account_id: z.string().min(1).max(200).optional(),
              })
              .strict(),
          )
          .length(1),
      })
      .strict()
      .parse(args);
  if (tool === 'COMPOSIO_GET_TOOL_SCHEMAS')
    return z
      .object({ session_id: session, tool_slugs: z.array(slugs).length(1) })
      .strict()
      .parse(args);
  if (tool === 'COMPOSIO_MULTI_EXECUTE_TOOL')
    return z
      .object({
        session_id: session,
        sync_response_to_workbench: z.literal(false),
        tools: z
          .array(
            z
              .object({
                tool_slug: slugs,
                account: z.string().min(1).max(200),
                arguments: z.union([
                  z
                    .object({
                      max_results: z.literal(50),
                      page_token: z.string().max(2048).optional(),
                    })
                    .strict(),
                  z
                    .object({
                      calendarId: z.string().min(1).max(1024),
                      timeMin: z.iso.datetime(),
                      timeMax: z.iso.datetime(),
                      maxResults: z.literal(50),
                      singleEvents: z.literal(true),
                      orderBy: z.literal('startTime'),
                      timeZone: z.literal('America/Los_Angeles'),
                      fields: z.literal(
                        'items(id,status,summary,start,end),nextPageToken,timeZone',
                      ),
                      pageToken: z.string().max(2048).optional(),
                    })
                    .strict(),
                ]),
              })
              .strict(),
          )
          .length(1),
      })
      .strict()
      .parse(args);
  throw Error('Unsupported integration operation');
}

/** Real app actions such as COMPOSIO_SEARCH_WEB are distinct from orchestration meta tools. */
export const composioMetaTool = (slug: string) =>
  /^(?:COMPOSIO_(?:REMOTE_|PROXY_))/u.test(slug) ||
  new Set([
    'COMPOSIO_SEARCH_TOOLS',
    'COMPOSIO_GET_TOOL_SCHEMAS',
    'COMPOSIO_MULTI_EXECUTE_TOOL',
    'COMPOSIO_MANAGE_CONNECTIONS',
    'COMPOSIO_WAIT_FOR_CONNECTIONS',
    'COMPOSIO_EXECUTE_TOOL',
  ]).has(slug);


const COMPOSIO_PREVIEW_TARGET_BYTES = 900 * 1024;
function stripPairedHtmlBlock(input: string, tag: string): string {
  const lower = input.toLowerCase();
  const open = '<' + tag;
  const close = '</' + tag + '>';
  let cursor = 0;
  let out = '';
  while (cursor < input.length) {
    const start = lower.indexOf(open, cursor);
    if (start < 0) {
      out += input.slice(cursor);
      break;
    }
    const nextChar = lower[start + open.length] ?? '';
    if (nextChar && !/[\s>/]/.test(nextChar)) {
      out += input.slice(cursor, start + open.length);
      cursor = start + open.length;
      continue;
    }
    out += input.slice(cursor, start);
    const end = lower.indexOf(close, start + open.length);
    if (end < 0) break;
    cursor = end + close.length;
  }
  return out;
}

function stripHtmlComments(input: string): string {
  let cursor = 0;
  let out = '';
  while (cursor < input.length) {
    const start = input.indexOf('<!--', cursor);
    if (start < 0) {
      out += input.slice(cursor);
      break;
    }
    out += input.slice(cursor, start);
    const end = input.indexOf('-->', start + 4);
    if (end < 0) break;
    cursor = end + 3;
  }
  return out;
}

export function htmlToReadableEmailText(html: string): string {
  let s = stripHtmlComments(html);
  for (const tag of ['head', 'style', 'script', 'svg', 'noscript']) s = stripPairedHtmlBlock(s, tag);
  // Linear scan over tags to insert block line breaks and strip markup without backtracking.
  let out = '';
  let i = 0;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '<') {
      const next = s[i + 1] ?? '';
      if (/[a-zA-Z/!?]/.test(next)) {
        const close = s.indexOf('>', i + 1);
        if (close > i && close - i < 16_384) {
          const rawTag = s.slice(i + 1, close).trim();
          const tagMatch = /^\/?([a-zA-Z0-9]+)/.exec(rawTag);
          const tagName = tagMatch ? tagMatch[1].toLowerCase() : '';
          if (
            ['br', 'p', 'div', 'tr', 'li', 'ul', 'ol', 'blockquote', 'section', 'article', 'header', 'footer', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(
              tagName,
            )
          )
            out += '\n';
          else if (tagName === 'td' || tagName === 'th') out += '  ';
          i = close + 1;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  const entities: Record<string, string> = {
    nbsp: ' ',
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    '#39': "'",
    ndash: '–',
    mdash: '—',
    lsquo: "'",
    rsquo: "'",
    ldquo: '"',
    rdquo: '"',
    bull: '•',
    hellip: '…',
    copy: '©',
    reg: '®',
    zwnj: '',
    zwj: '',
    shy: '',
  };
  out = out.replace(/&(#x[0-9a-fA-F]{1,6}|#[0-9]{1,7}|[a-zA-Z0-9]+);/g, (full, code: string) => {
    const key = code.toLowerCase();
    if (key in entities) return entities[key];
    if (key.startsWith('#x') || key.startsWith('#')) {
      const cp = key.startsWith('#x') ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      if (cp === 0x034f || cp === 0x2007 || (cp >= 0x200b && cp <= 0x200f) || cp === 0xfeff) return '';
      if (Number.isFinite(cp) && cp >= 32 && cp <= 0x10ffff) {
        try {
          return String.fromCodePoint(cp);
        } catch {}
      }
    }
    return full;
  });
  out = out.replace(/[\u034F\u2007\u200B-\u200F\uFEFF\r]/g, '');
  const lines = out.split('\n').map((line) => line.replace(/[ \t\u00A0]+/g, ' ').trim());
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function stripRedundantGmailMime(node: unknown, depth = 0): unknown {
  if (depth > 8 || !node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((item) => stripRedundantGmailMime(item, depth + 1));
  const record = node as Record<string, unknown>;
  const hasDecodedText =
    typeof record.messageText === 'string' && record.messageText.trim().length > 0;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === 'payload' && hasDecodedText && value && typeof value === 'object' && !Array.isArray(value)) {
      const payload = value as Record<string, unknown>;
      const headers = Array.isArray(payload.headers) ? payload.headers.slice(0, 64) : undefined;
      out.payload = {
        ...(typeof payload.mimeType === 'string' ? { mimeType: payload.mimeType } : {}),
        ...(headers ? { headers } : {}),
        rawMimeOmitted: true,
      };
      continue;
    }
    if (
      key === 'messageText' &&
      typeof value === 'string' &&
      value.length > 1_500 &&
      /<(?:!doctype|html|head|style|body|table|div)\b/i.test(value)
    ) {
      const readable = htmlToReadableEmailText(value);
      out.messageText = readable.length > 0 ? readable : value;
      continue;
    }
    out[key] = stripRedundantGmailMime(value, depth + 1);
  }
  return out;
}

function boundJsonValue(node: unknown, maxStringChars: number, maxArrayItems: number, depth = 0): { value: unknown; truncated: boolean } {
  if (typeof node === 'string') {
    if (node.length > maxStringChars)
      return { value: node.slice(0, maxStringChars) + '… [truncated]', truncated: true };
    return { value: node, truncated: false };
  }
  if (!node || typeof node !== 'object') return { value: node, truncated: false };
  if (depth > 8) return { value: '[nested content omitted]', truncated: true };
  if (Array.isArray(node)) {
    let truncated = node.length > maxArrayItems;
    const items = node.slice(0, maxArrayItems).map((item) => {
      const next = boundJsonValue(item, maxStringChars, maxArrayItems, depth + 1);
      if (next.truncated) truncated = true;
      return next.value;
    });
    return { value: items, truncated };
  }
  let truncated = false;
  const out: Record<string, unknown> = {};
  const entries = Object.entries(node as Record<string, unknown>);
  if (entries.length > maxArrayItems * 2) truncated = true;
  for (const [key, val] of entries.slice(0, maxArrayItems * 2)) {
    const next = boundJsonValue(val, maxStringChars, maxArrayItems, depth + 1);
    if (next.truncated) truncated = true;
    out[key] = next.value;
  }
  return { value: out, truncated };
}

/** Strips duplicated Gmail raw MIME payloads when decoded messageText is present and bounds >900 KiB responses under 1 MiB. */
export function compactComposioProviderResult(
  toolSlug: string,
  raw: unknown,
  maxBytes = COMPOSIO_PREVIEW_TARGET_BYTES,
): unknown {
  let current = /^GMAIL_/i.test(toolSlug) ? stripRedundantGmailMime(raw) : raw;
  if (Buffer.byteLength(JSON.stringify(current ?? null)) <= maxBytes) return current;
  current = stripRedundantGmailMime(current);
  if (Buffer.byteLength(JSON.stringify(current ?? null)) <= maxBytes) return current;
  for (const [strCap, arrCap] of [
    [32_000, 50],
    [12_000, 25],
    [4_000, 15],
    [1_500, 10],
  ] as const) {
    const bounded = boundJsonValue(current, strCap, arrCap);
    const wrapped =
      bounded.value && typeof bounded.value === 'object' && !Array.isArray(bounded.value)
        ? { ...(bounded.value as Record<string, unknown>), resultTruncated: true }
        : { data: bounded.value, resultTruncated: true };
    if (Buffer.byteLength(JSON.stringify(wrapped)) <= maxBytes) return wrapped;
  }
  const preview = JSON.stringify(current ?? null).slice(0, Math.max(1024, maxBytes - 512));
  return { resultTruncated: true, preview };
}
