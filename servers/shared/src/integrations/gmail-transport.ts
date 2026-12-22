import { providerId } from '../app/sent-evidence.js';
import {
  GMAIL_LIMITS,
  gmailAddressSchema,
  gmailProviderHeaders,
  matchesGmailPacket,
  type GmailPacket,
  type GmailVerificationPacket,
} from '../app/gmail-message.js';

export type GmailSendResult =
  | {
      status: 'accepted';
      messageId: string;
      threadId: string | null;
      providerHeaders?: { messageId: string; date: string };
    }
  | {
      status: 'failed' | 'uncertain';
      reason:
        | 'provider-rejected'
        | 'provider-outcome-unknown'
        | 'message-not-observed'
        | 'message-mismatch'
        | 'multiple-matches'
        | 'verification-window-exceeded';
      providerStatus?: number;
    };
const id = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const inSent = (message: any) =>
  Array.isArray(message?.labelIds) &&
  message.labelIds.every((label: unknown) => typeof label === 'string') &&
  !message.labelIds.includes('DRAFT') &&
  message.labelIds.includes('SENT') &&
  !message.labelIds.includes('TRASH') &&
  !message.labelIds.includes('SPAM');
/** The production worker supplies one token privately; endpoints are fixed, not model supplied. */
export class GmailTransport {
  constructor(
    private token: string,
    private request: typeof fetch = fetch,
    private base = 'https://gmail.googleapis.com/gmail/v1/users/me',
  ) {}
  private async json(response: Response, limit: number = GMAIL_LIMITS.replyBytes) {
    const length = Number(response.headers.get('content-length'));
    if (length > limit) {
      await response.body?.cancel();
      throw Error('Google response exceeds its limit');
    }
    if (!response.body) throw Error('Google response was empty');
    let bytes = 0;
    const chunks: Uint8Array[] = [];
    const reader = response.body.getReader();
    try {
      while (true) {
        const next = await reader.read();
        if (next.done) break;
        bytes += next.value.length;
        if (bytes > limit) {
          await reader.cancel();
          throw Error('Google response exceeds its limit');
        }
        chunks.push(next.value);
      }
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } finally {
      reader.releaseLock();
    }
  }
  private options(signal: AbortSignal) {
    return {
      headers: { Authorization: 'Bearer ' + this.token, 'Content-Type': 'application/json' },
      signal: AbortSignal.any([signal, AbortSignal.timeout(GMAIL_LIMITS.requestMs)]),
      redirect: 'error' as const,
    };
  }
  async verifyAccount(account: string, signal: AbortSignal) {
    const response = await this.request(this.base + '/profile', {
      ...this.options(signal),
      method: 'GET',
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw Error('Gmail account could not be verified');
    }
    const profile = await this.json(response);
    if (gmailAddressSchema.parse(profile.emailAddress) !== account)
      throw Error('Gmail authorized a different account');
  }
  /** Exactly one application POST attempt. A timeout/lost reply never initiates another send. */
  async send(packet: GmailPacket, signal: AbortSignal): Promise<GmailSendResult> {
    try {
      signal.throwIfAborted();
      const response = await this.request(this.base + '/messages/send', {
        ...this.options(signal),
        method: 'POST',
        body: JSON.stringify({ raw: packet.raw }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        const rejected = [400, 401, 403, 404, 413, 422, 429].includes(response.status);
        return {
          status: rejected ? 'failed' : 'uncertain',
          reason: rejected ? 'provider-rejected' : 'provider-outcome-unknown',
          providerStatus: response.status,
        };
      }
      const result = await this.json(response);
      return providerId(result.id)
        ? {
            status: 'accepted',
            messageId: result.id,
            threadId: id(result.threadId) ? result.threadId : null,
          }
        : { status: 'uncertain', reason: 'provider-outcome-unknown' };
    } catch {
      return { status: 'uncertain', reason: 'provider-outcome-unknown' };
    }
  }
  private async get(
    path: string,
    signal: AbortSignal,
    limit: number = GMAIL_LIMITS.verificationMetadataBytes,
  ) {
    const response = await this.request(this.base + path, {
      ...this.options(signal),
      method: 'GET',
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      throw Error();
    }
    return this.json(response, limit);
  }
  private async readback(
    packet: GmailVerificationPacket,
    messageId: string,
    signal: AbortSignal,
  ): Promise<GmailSendResult> {
    const message = await this.get(
      '/messages/' + encodeURIComponent(messageId) + '?format=raw',
      signal,
      GMAIL_LIMITS.replyBytes,
    );
    if (!inSent(message)) return { status: 'uncertain', reason: 'message-not-observed' };
    if (
      !providerId(message.id) ||
      message.id !== messageId ||
      typeof message.raw !== 'string' ||
      !matchesGmailPacket(message.raw, packet, !!packet.reviewedHeadersSha256)
    )
      return { status: 'uncertain', reason: 'message-mismatch' };
    const providerHeaders = gmailProviderHeaders(message.raw);
    return {
      status: 'accepted',
      messageId: message.id,
      threadId: id(message.threadId) ? message.threadId : null,
      ...(providerHeaders ? { providerHeaders } : {}),
    };
  }
  /** GET-only verification. Gmail's receipt is preferred over its replacement RFC Message-ID. */
  async reconcile(
    packet: GmailVerificationPacket,
    signal: AbortSignal,
    providerMessageId?: string | null,
  ): Promise<GmailSendResult> {
    try {
      if (providerMessageId) {
        if (!providerId(providerMessageId)) throw Error();
        return await this.readback(packet, providerMessageId, signal);
      }
      const query = new URLSearchParams({
        q: `in:sent rfc822msgid:<${packet.messageId}>`,
        maxResults: '2',
      });
      const result = await this.get('/messages?' + query, signal);
      if (result?.nextPageToken || (Array.isArray(result?.messages) && result.messages.length > 1))
        return { status: 'uncertain', reason: 'multiple-matches' };
      if (result?.messages?.length) {
        if (!id(result.messages[0].id)) throw Error();
        return await this.readback(packet, result.messages[0].id, signal);
      }
      // A lost send reply has no provider receipt. Inspect only operation metadata in a bounded submission window.
      const at = packet.reviewedAt ? Date.parse(packet.reviewedAt) : NaN;
      if (!Number.isFinite(at) || !packet.reviewedHeadersSha256)
        return { status: 'uncertain', reason: 'message-not-observed' };
      const from = Math.floor(at / 1000) - 120;
      const to = Math.floor(at / 1000) + 600;
      const window = new URLSearchParams({
        q: `in:sent from:${gmailAddressSchema.parse(packet.account)} after:${from} before:${to}`,
        maxResults: String(GMAIL_LIMITS.verificationCandidates),
      });
      const page = await this.get('/messages?' + window, signal);
      if (page?.nextPageToken || page?.messages?.length > GMAIL_LIMITS.verificationCandidates)
        return { status: 'uncertain', reason: 'verification-window-exceeded' };
      const matches: string[] = [];
      const candidates = page?.messages ?? [];
      if (!Array.isArray(candidates)) throw Error();
      for (const candidate of candidates) {
        if (!id(candidate.id)) throw Error();
        const fields = new URLSearchParams({
          format: 'metadata',
          fields: 'id,labelIds,internalDate,payload(headers)',
        });
        fields.append('metadataHeaders', 'X-Furby-Operation');
        fields.append('metadataHeaders', 'X-Furby-Content-SHA256');
        const metadata = await this.get(
          '/messages/' + encodeURIComponent(candidate.id) + '?' + fields,
          signal,
        );
        if (!metadata) continue;
        if (
          metadata.id !== candidate.id ||
          !inSent(metadata) ||
          !Number.isFinite(Number(metadata.internalDate)) ||
          Number(metadata.internalDate) < from * 1000 ||
          Number(metadata.internalDate) >= to * 1000
        )
          continue;
        if (!Array.isArray(metadata.payload?.headers)) throw Error();
        const headers = metadata.payload.headers;
        const one = (name: string, value: string) => {
          const selected = headers.filter(
            (h: any) => typeof h.name === 'string' && h.name.toLowerCase() === name,
          );
          return selected.length === 1 && selected[0].value === value;
        };
        if (
          one('x-furby-operation', packet.operationId) &&
          one('x-furby-content-sha256', packet.bodySha256)
        )
          matches.push(candidate.id);
      }
      if (matches.length > 1) return { status: 'uncertain', reason: 'multiple-matches' };
      if (!matches.length) return { status: 'uncertain', reason: 'message-not-observed' };
      return await this.readback(packet, matches[0], signal);
    } catch {
      return { status: 'uncertain', reason: 'provider-outcome-unknown' };
    }
  }
}
