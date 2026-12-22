import { z } from 'zod';
import { gmailAddressSchema } from '../app/gmail-message.js';
import {
  GMAIL_WATCH_LIMITS as LIMITS,
  GmailWatchError,
  gmailWatchReadSchema,
  gmailWatchResultSchema,
  gmailHistoryId,
  gmailWatchId,
  type GmailWatchRead,
  type GmailWatchResult,
  type GmailWatchSource,
  type GmailWatchObservation,
} from './gmail-watch-contracts.js';

const headerSchema = z.object({ name: z.string().max(256), value: z.string().max(8192) });
const envelopeSchema = z.object({
  id: gmailWatchId,
  threadId: gmailWatchId,
  labelIds: z.array(z.string().max(128)).max(128),
  internalDate: z.string().regex(/^[0-9]{1,16}$/),
  payload: z.object({ headers: z.array(headerSchema).max(256) }),
});
const clean = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '');
const fold = (text: string) => text.normalize('NFKC').toLowerCase();
function decode(bytes: Uint8Array, charset: string) {
  if (
    !['utf-8', 'utf8', 'us-ascii', 'ascii', 'iso-8859-1', 'windows-1252'].includes(
      charset.toLowerCase(),
    )
  )
    throw new GmailWatchError('invalid-source');
  return new TextDecoder(charset, { fatal: true }).decode(bytes);
}
function subject(value: string) {
  const unfolded = value.replace(/\r?\n[ \t]+/g, ' ');
  if (/[\r\n]/.test(unfolded)) throw new GmailWatchError('invalid-source');
  const decoded = unfolded.replace(
    /=\?([^?\s]+)\?([bq])\?([^?]*)\?=/gi,
    (_word, charset: string, encoding: string, data: string) => {
      if (encoding.toLowerCase() === 'b') {
        if (!/^[A-Za-z0-9+/]*={0,2}$/.test(data)) throw new GmailWatchError('invalid-source');
        return decode(Buffer.from(data, 'base64'), charset);
      }
      const bytes: number[] = [];
      for (let i = 0; i < data.length; i++) {
        if (data[i] === '=') {
          if (!/^[0-9a-f]{2}$/i.test(data.slice(i + 1, i + 3)))
            throw new GmailWatchError('invalid-source');
          bytes.push(parseInt(data.slice(i + 1, i + 3), 16));
          i += 2;
        } else {
          if (data.charCodeAt(i) > 127) throw new GmailWatchError('invalid-source');
          bytes.push(data[i] === '_' ? 32 : data.charCodeAt(i));
        }
      }
      return decode(Uint8Array.from(bytes), charset);
    },
  );
  if (decoded.length > LIMITS.headerCharacters || /=\?/.test(decoded))
    throw new GmailWatchError('invalid-source');
  return clean(decoded);
}
function headers(payload: { headers: { name: string; value: string }[] }) {
  const one = (name: string) => {
    const values = payload.headers.filter((header) => header.name.toLowerCase() === name);
    if (values.length > 1) throw new GmailWatchError('invalid-source');
    return values[0]?.value ?? '';
  };
  const from = one('from').trim();
  if (/[\r\n]/.test(from)) return null;
  const angle = from.match(/^[^<>@]*<([^<>]+)>$/);
  const address = gmailAddressSchema.safeParse(angle ? angle[1].trim() : from);
  return address.success ? { sender: address.data, subject: subject(one('subject')) } : null;
}
function plainBody(payload: any): {
  status: 'plain-text' | 'truncated' | 'unavailable';
  text: string | null;
} {
  let count = 0;
  let truncated = false;
  const texts: string[] = [];
  let characters = 0;
  const visit = (part: any, depth: number) => {
    if (depth > LIMITS.depth || ++count > LIMITS.parts)
      throw new GmailWatchError('source-too-large');
    if (!part || typeof part !== 'object' || Array.isArray(part))
      throw new GmailWatchError('invalid-source');
    if (typeof part.filename === 'string' && part.filename) return;
    const hs = z
      .array(headerSchema)
      .max(256)
      .parse(part.headers ?? []);
    if (
      hs.some(
        (h) => h.name.toLowerCase() === 'content-disposition' && /^\s*attachment\b/i.test(h.value),
      )
    )
      return;
    if (part.mimeType === 'text/plain' && typeof part.body?.data === 'string') {
      const encoded = part.body.data;
      if (!/^[A-Za-z0-9_-]*={0,2}$/.test(encoded)) throw new GmailWatchError('invalid-source');
      const contentTypes = hs.filter((h) => h.name.toLowerCase() === 'content-type');
      if (contentTypes.length > 1) throw new GmailWatchError('invalid-source');
      const charset = contentTypes[0]?.value.match(/charset\s*=\s*"?([^";\s]+)/i)?.[1] ?? 'utf-8';
      const text = clean(decode(Buffer.from(encoded, 'base64url'), charset));
      const remaining = Math.max(0, LIMITS.bodyCharacters - characters - (texts.length ? 1 : 0));
      if (text.length > remaining) truncated = true;
      if (remaining) {
        const selected = text.slice(0, remaining).replace(/[\uD800-\uDBFF]$/, '');
        if (texts.length) characters++;
        texts.push(selected);
        characters += selected.length;
      }
    }
    if (part.mimeType?.startsWith('multipart/')) {
      if (!Array.isArray(part.parts)) return;
      for (const child of part.parts) visit(child, depth + 1);
    }
  };
  visit(payload, 0);
  return texts.length
    ? { status: truncated ? 'truncated' : 'plain-text', text: texts.join('\n') }
    : { status: 'unavailable', text: null };
}

/** Fixed GET-only Gmail source. It never invokes a model, attachment endpoint or mail mutation. */
export class GmailWatchSourceReader {
  constructor(
    private readonly token: string,
    private readonly request: typeof fetch = fetch,
    private readonly base = 'https://gmail.googleapis.com/gmail/v1/users/me',
  ) {}
  private async get(
    path: string,
    signal: AbortSignal,
    limit = LIMITS.metadataBytes,
  ): Promise<any | null> {
    signal.throwIfAborted();
    let response: Response;
    try {
      response = await this.request(this.base + path, {
        method: 'GET',
        headers: { Authorization: 'Bearer ' + this.token },
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(LIMITS.requestMs)]),
      });
    } catch {
      signal.throwIfAborted();
      throw new GmailWatchError('source-unavailable');
    }
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      if (response.status === 401 || response.status === 403)
        throw new GmailWatchError('account-unavailable');
      if (response.status === 429) {
        const value = response.headers.get('retry-after');
        const seconds =
          value && /^\d+$/.test(value)
            ? Number(value)
            : value
              ? (Date.parse(value) - Date.now()) / 1000
              : NaN;
        throw new GmailWatchError(
          'rate-limited',
          Number.isFinite(seconds) && seconds > 0 ? Math.min(86400, Math.ceil(seconds)) : undefined,
        );
      }
      throw new GmailWatchError('source-unavailable');
    }
    if (Number(response.headers.get('content-length')) > limit) {
      await response.body?.cancel();
      throw new GmailWatchError('source-too-large');
    }
    if (!response.body) throw new GmailWatchError('invalid-source');
    const reader = response.body.getReader();
    let size = 0;
    const chunks: Uint8Array[] = [];
    try {
      while (true) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > limit) {
          await reader.cancel();
          throw new GmailWatchError('source-too-large');
        }
        chunks.push(part.value);
      }
    } catch (error) {
      if (error instanceof GmailWatchError) throw error;
      signal.throwIfAborted();
      throw new GmailWatchError('source-unavailable');
    } finally {
      reader.releaseLock();
    }
    try {
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      throw new GmailWatchError('invalid-source');
    }
  }
  async verifyAccount(account: string, signal: AbortSignal) {
    const profile = await this.get('/profile', signal);
    const parsed = gmailAddressSchema.safeParse(profile?.emailAddress);
    if (!parsed.success) throw new GmailWatchError('invalid-source');
    if (parsed.data !== account) throw new GmailWatchError('wrong-account');
    const history = gmailHistoryId.safeParse(profile.historyId);
    if (!history.success) throw new GmailWatchError('invalid-source');
    return history.data;
  }
  async read(input: GmailWatchRead, signal: AbortSignal): Promise<GmailWatchResult> {
    try {
      return await this.readValid(gmailWatchReadSchema.parse(input), signal);
    } catch (error) {
      if (error instanceof GmailWatchError) throw error;
      signal.throwIfAborted();
      throw new GmailWatchError('invalid-source');
    }
  }
  private async readValid(request: GmailWatchRead, signal: AbortSignal): Promise<GmailWatchResult> {
    const source = request.source;
    if (request.operation === 'baseline')
      return {
        operation: 'baseline',
        account: source.account,
        historyId: await this.verifyAccount(source.account, signal),
      };
    if (request.operation === 'history') {
      const query = new URLSearchParams({
        startHistoryId: request.cursor.historyId,
        labelId: source.labelId,
        historyTypes: 'messageAdded',
        maxResults: String(LIMITS.historyRecords),
      });
      if (request.cursor.pageToken) query.set('pageToken', request.cursor.pageToken);
      const page = await this.get('/history?' + query, signal, LIMITS.responseBytes);
      if (page === null) throw new GmailWatchError('cursor-expired');
      const recordSchema = z.object({
        id: gmailHistoryId,
        messagesAdded: z
          .array(z.object({ message: z.object({ id: gmailWatchId, threadId: gmailWatchId }) }))
          .max(LIMITS.candidates)
          .optional(),
      });
      const parsed = z
        .object({
          historyId: gmailHistoryId,
          nextPageToken: z.string().min(1).max(2048).optional(),
          history: z.array(recordSchema).max(LIMITS.historyRecords).default([]),
        })
        .parse(page);
      if (BigInt(parsed.historyId) < BigInt(request.cursor.historyId))
        throw new GmailWatchError('invalid-source');
      const ids = new Map<string, { id: string; threadId: string }>();
      let prior = BigInt(request.cursor.historyId);
      for (const record of parsed.history) {
        const n = BigInt(record.id);
        if (n <= prior || n > BigInt(parsed.historyId)) throw new GmailWatchError('invalid-source');
        prior = n;
        for (const { message } of record.messagesAdded ?? []) {
          if (ids.has(message.id) && ids.get(message.id)!.threadId !== message.threadId)
            throw new GmailWatchError('invalid-source');
          ids.set(message.id, message);
          if (ids.size > LIMITS.candidates) throw new GmailWatchError('source-too-large');
        }
      }
      if (parsed.nextPageToken === request.cursor.pageToken && parsed.nextPageToken)
        throw new GmailWatchError('invalid-source');
      return gmailWatchResultSchema.parse({
        operation: 'history',
        account: source.account,
        from: request.cursor,
        complete: !parsed.nextPageToken,
        next: parsed.nextPageToken
          ? { historyId: request.cursor.historyId, pageToken: parsed.nextPageToken }
          : { historyId: parsed.historyId },
        candidates: [...ids.values()],
      });
    }
    return {
      operation: 'message',
      account: source.account,
      observation: await this.message(source, request.messageId, signal),
    };
  }
  private async message(
    source: GmailWatchSource,
    id: string,
    signal: AbortSignal,
  ): Promise<GmailWatchObservation> {
    const query = new URLSearchParams({
      format: 'metadata',
      fields: 'id,threadId,labelIds,internalDate,payload(headers)',
    });
    query.append('metadataHeaders', 'From');
    query.append('metadataHeaders', 'Subject');
    const raw = await this.get('/messages/' + encodeURIComponent(id) + '?' + query, signal);
    if (raw === null) return { disposition: 'missing', id };
    const message = envelopeSchema.parse(raw);
    if (message.id !== id) throw new GmailWatchError('invalid-source');
    const inScope = (labels: string[]) =>
      labels.includes(source.labelId) && !labels.includes('SPAM') && !labels.includes('TRASH');
    if (!inScope(message.labelIds)) return { disposition: 'filtered', id, reason: 'label' };
    let fields;
    try {
      fields = headers(message.payload);
    } catch {
      return { disposition: 'unsupported', id, reason: 'headers' };
    }
    if (!fields) return { disposition: 'unsupported', id, reason: 'sender' };
    if (source.sender && source.sender !== fields.sender)
      return { disposition: 'filtered', id, reason: 'sender' };
    if (source.subjectContains && !fold(fields.subject).includes(fold(source.subjectContains)))
      return { disposition: 'filtered', id, reason: 'subject' };
    let body: z.infer<typeof import('./gmail-watch-contracts.js').gmailWatchBodySchema> = {
      status: 'not-requested',
      text: null,
    };
    if (source.includeBody) {
      let full: any;
      try {
        full = await this.get(
          '/messages/' +
            encodeURIComponent(id) +
            '?format=full&fields=id,threadId,labelIds,internalDate,payload',
          signal,
          LIMITS.responseBytes,
        );
      } catch (error) {
        if (error instanceof GmailWatchError && error.reason === 'source-too-large')
          body = { status: 'too-large', text: null };
        else throw error;
      }
      if (full === null) return { disposition: 'missing', id };
      if (full !== undefined) {
        const current = envelopeSchema.parse(full);
        let currentFields;
        try {
          currentFields = headers(current.payload);
        } catch {
          throw new GmailWatchError('source-changed');
        }
        if (
          current.id !== id ||
          current.threadId !== message.threadId ||
          current.internalDate !== message.internalDate ||
          !inScope(current.labelIds) ||
          JSON.stringify(currentFields) !== JSON.stringify(fields)
        )
          throw new GmailWatchError('source-changed');
        try {
          body = plainBody(full.payload);
        } catch {
          body = { status: 'unavailable', text: null };
        }
      }
    }
    return {
      disposition: 'matched',
      id,
      threadId: message.threadId,
      internalDate: message.internalDate,
      ...fields,
      body,
    };
  }
}
