import { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import type { WatchReader } from './watch-intake.js';
import {
  GMAIL_WATCH_LIMITS,
  GmailWatchError,
  gmailWatchResultSchema,
  type GmailWatchRead,
  type GmailWatchResult,
  type GmailWatchObservation,
} from '../integrations/gmail-watch-contracts.js';

/**
 * Reads a Gmail inbox connected through Composio for owner-approved watches. Plain code, no model.
 *
 * Composio exposes list/read actions rather than Gmail's history API, so the saved cursor is the
 * Gmail timestamp (milliseconds) of the newest message already seen. The same intake loop, leases,
 * candidate de-duplication and backoff apply as for the Google CLI reader.
 */
export interface ComposioGmailClient {
  accounts(signal?: AbortSignal): Promise<{ id: string; alias: string; status: string }[]>;
  execute(
    tool: string,
    args: Record<string, unknown>,
    accountId: string,
    signal?: AbortSignal,
  ): Promise<unknown>;
}

export const COMPOSIO_GMAIL_TOOLS = {
  list: 'GMAIL_FETCH_EMAILS',
  message: 'GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID',
} as const;
const PAGE_SIZE = 50;
const REVISION_PREFIX = 'composio:';

const listedMessageSchema = z.looseObject({
  messageId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(128),
  messageTimestamp: z.string().max(64),
});
const listSchema = z.looseObject({
  messages: z.array(listedMessageSchema).max(500).default([]),
  nextPageToken: z.string().max(2000).optional().nullable(),
});
const messageSchema = z.looseObject({
  messageId: z.string().min(1).max(128),
  threadId: z.string().min(1).max(128),
  messageTimestamp: z.string().max(64),
  labelIds: z.array(z.string().max(200)).max(200).default([]),
  sender: z.string().max(2048).default(''),
  subject: z.string().max(100_000).default(''),
  messageText: z.string().max(5_000_000).default(''),
});

export function composioTimestamp(value: string) {
  const ms = Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) throw new GmailWatchError('invalid-source');
  return ms;
}
/** "Name" <a@b.c>, Name <a@b.c> or a bare address. Returns null when no single plausible address is present. */
export function senderAddress(value: string) {
  const angle = [...value.matchAll(/<([^<>\s]+@[^<>\s]+)>/g)].map((match) => match[1]);
  const candidate =
    angle.length === 1
      ? angle[0]
      : angle.length === 0 && /^[^\s<>"]+@[^\s<>"]+$/.test(value.trim())
        ? value.trim()
        : null;
  if (!candidate) return null;
  const parsed = z.email().safeParse(candidate.toLowerCase());
  return parsed.success ? parsed.data : null;
}
function sanitize(text: string, limit: number) {
  return text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, limit);
}
class MissingComposioMessage extends Error {}
function mapFailure(error: unknown): never {
  if (error instanceof GmailWatchError) throw error;
  if (error instanceof AppError) {
    if (error.status === 429) throw new GmailWatchError('rate-limited');
    if (error.status === 401 || error.status === 403 || error.code === 'composio_key_required')
      throw new GmailWatchError('account-unavailable');
  }
  const text = String((error as { message?: unknown })?.message ?? '');
  if (/rate.?limit|429/i.test(text)) throw new GmailWatchError('rate-limited');
  if (/aborted|timed out/i.test(text)) throw new GmailWatchError('worker-deadline');
  throw new GmailWatchError('source-unavailable');
}
/** Page tokens carry the newest timestamp seen on earlier pages so the final page can advance the cursor. */
function encodePage(newest: number, token: string) {
  return `m${newest}.${token}`;
}
function decodePage(value: string | undefined) {
  if (!value) return null;
  const match = /^m([0-9]{1,16})\.(.+)$/s.exec(value);
  if (!match) throw new GmailWatchError('invalid-source');
  return { newest: Number(match[1]), token: match[2] };
}

export class ComposioGmailWatchReader {
  constructor(
    readonly store: AppStore,
    readonly client: () => ComposioGmailClient | undefined,
    readonly clock: () => number = Date.now,
  ) {
    store.db.exec(
      'CREATE TABLE IF NOT EXISTS app_watch_composio_accounts(account TEXT PRIMARY KEY,connected_account_id TEXT NOT NULL,refreshed_at INTEGER NOT NULL)',
    );
  }
  /** Saved, owner-visible mapping from an approved Gmail address to its Composio connection. Synchronous for transaction checks. */
  connectedAccount(account: string) {
    return (
      (
        this.store.db
          .prepare(
            'SELECT connected_account_id AS id FROM app_watch_composio_accounts WHERE account=?',
          )
          .get(account.toLowerCase()) as { id: string } | undefined
      )?.id ?? null
    );
  }
  accounts() {
    return (
      this.store.db
        .prepare('SELECT account FROM app_watch_composio_accounts ORDER BY account')
        .all() as { account: string }[]
    ).map((row) => row.account);
  }
  accountRevision(account: string) {
    const id = this.connectedAccount(account);
    if (!id) throw new GmailWatchError('account-unavailable');
    return REVISION_PREFIX + id;
  }
  /** Refresh from Composio: active Gmail connections whose alias is a single email address. Unique aliases only. */
  async refresh(signal?: AbortSignal) {
    const client = this.client();
    if (!client) return;
    let rows: { id: string; alias: string; status: string }[];
    try {
      rows = await client.accounts(signal);
    } catch {
      return;
    }
    const byEmail = new Map<string, string[]>();
    for (const row of rows) {
      if (String(row.status).toUpperCase() !== 'ACTIVE') continue;
      const parsed = z.email().safeParse(
        String(row.alias ?? '')
          .trim()
          .toLowerCase(),
      );
      if (parsed.success) byEmail.set(parsed.data, [...(byEmail.get(parsed.data) ?? []), row.id]);
    }
    const at = this.clock();
    this.store.db
      .transaction(() => {
        for (const known of this.accounts())
          if ((byEmail.get(known) ?? []).length !== 1)
            this.store.db
              .prepare('DELETE FROM app_watch_composio_accounts WHERE account=?')
              .run(known);
        for (const [email, ids] of byEmail)
          if (ids.length === 1)
            this.store.db
              .prepare(
                'INSERT INTO app_watch_composio_accounts VALUES(?,?,?) ON CONFLICT(account) DO UPDATE SET connected_account_id=excluded.connected_account_id,refreshed_at=excluded.refreshed_at',
              )
              .run(email, ids[0], at);
      })
      .immediate();
  }
  private async call(
    tool: string,
    args: Record<string, unknown>,
    accountId: string,
    assertAuthority: () => void,
    signal?: AbortSignal,
  ) {
    const client = this.client();
    if (!client) throw new GmailWatchError('account-unavailable');
    assertAuthority();
    let result: unknown;
    try {
      result = await client.execute(tool, args, accountId, signal);
    } catch (error) {
      // Only an explicit Gmail entity-not-found response settles a candidate as missing. Transport, auth and
      // generic provider failures must retain it for retry instead of silently discarding unread mail.
      if (
        tool === COMPOSIO_GMAIL_TOOLS.message &&
        error instanceof AppError &&
        error.code === 'composio_provider_failed' &&
        /requested entity was not found/i.test(error.message)
      )
        throw new MissingComposioMessage();
      mapFailure(error);
    }
    if (Buffer.byteLength(JSON.stringify(result ?? null)) > GMAIL_WATCH_LIMITS.responseBytes * 4)
      throw new GmailWatchError('source-too-large');
    assertAuthority();
    return result;
  }
  async read(
    input: GmailWatchRead,
    accountRevision: string,
    assertAuthority: () => void,
    signal?: AbortSignal,
  ): Promise<GmailWatchResult> {
    if (!accountRevision.startsWith(REVISION_PREFIX))
      throw new GmailWatchError('authority-changed');
    const accountId = accountRevision.slice(REVISION_PREFIX.length),
      source = input.source,
      check = () => {
        assertAuthority();
        if (this.accountRevision(source.account) !== accountRevision)
          throw new GmailWatchError('authority-changed');
      };
    check();
    if (input.operation === 'baseline') {
      const listed = listSchema.safeParse(
        await this.call(
          COMPOSIO_GMAIL_TOOLS.list,
          {
            user_id: 'me',
            label_ids: [source.labelId],
            max_results: 1,
            include_payload: false,
            verbose: true,
            include_spam_trash: false,
          },
          accountId,
          check,
          signal,
        ),
      );
      if (!listed.success) throw new GmailWatchError('invalid-source');
      const newest = Math.max(
        1,
        ...listed.data.messages.map((message) => composioTimestamp(message.messageTimestamp)),
      );
      return gmailWatchResultSchema.parse({
        operation: 'baseline',
        account: source.account,
        historyId: String(newest),
      });
    }
    if (input.operation === 'history') {
      const cursor = Number(input.cursor.historyId),
        page = decodePage(input.cursor.pageToken);
      if (!Number.isSafeInteger(cursor)) throw new GmailWatchError('invalid-source');
      // Gmail's after: is second-granular and inclusive of the boundary second; the millisecond filter below removes already-seen mail.
      const query = `after:${Math.max(0, Math.floor(cursor / 1000) - 1)}`;
      const listed = listSchema.safeParse(
        await this.call(
          COMPOSIO_GMAIL_TOOLS.list,
          {
            user_id: 'me',
            label_ids: [source.labelId],
            query,
            max_results: PAGE_SIZE,
            include_payload: false,
            verbose: true,
            include_spam_trash: false,
            ...(page ? { page_token: page.token } : {}),
          },
          accountId,
          check,
          signal,
        ),
      );
      if (!listed.success) throw new GmailWatchError('invalid-source');
      const fresh = listed.data.messages.filter(
        (message) => composioTimestamp(message.messageTimestamp) > cursor,
      );
      const ids = new Set<string>();
      const candidates = fresh
        .filter((message) => {
          if (ids.has(message.messageId)) return false;
          ids.add(message.messageId);
          return true;
        })
        .map((message) => ({ id: message.messageId, threadId: message.threadId }));
      const newest = Math.max(
        page?.newest ?? 0,
        ...fresh.map((message) => composioTimestamp(message.messageTimestamp)),
      );
      const nextToken = listed.data.nextPageToken || null;
      // Timestamps are whole seconds: keep the cursor one second behind the newest message so a sibling delivered in that
      // same second is still listed next time. Re-listed messages are de-duplicated by message ID in the intake loop.
      const advanced = Math.max(cursor, newest - 1000);
      const next = nextToken
        ? { historyId: input.cursor.historyId, pageToken: encodePage(newest, nextToken) }
        : { historyId: String(advanced) };
      return gmailWatchResultSchema.parse({
        operation: 'history',
        account: source.account,
        from: input.cursor,
        next,
        complete: !nextToken,
        candidates,
      });
    }
    let raw: unknown;
    try {
      raw = await this.call(
        COMPOSIO_GMAIL_TOOLS.message,
        { user_id: 'me', message_id: input.messageId, format: 'full' },
        accountId,
        check,
        signal,
      );
    } catch (error) {
      if (error instanceof MissingComposioMessage)
        return gmailWatchResultSchema.parse({
          operation: 'message',
          account: source.account,
          observation: { disposition: 'missing', id: input.messageId },
        });
      throw error;
    }
    const message = messageSchema.safeParse(raw);
    if (!message.success || message.data.messageId !== input.messageId)
      throw new GmailWatchError('invalid-source');
    return gmailWatchResultSchema.parse({
      operation: 'message',
      account: source.account,
      observation: this.observe(input.messageId, message.data, source),
    });
  }
  private observe(
    id: string,
    message: z.infer<typeof messageSchema>,
    source: GmailWatchRead['source'],
  ): GmailWatchObservation {
    if (!message.labelIds.includes(source.labelId))
      return { disposition: 'filtered', id, reason: 'label' };
    const sender = senderAddress(message.sender);
    if (!sender) return { disposition: 'unsupported', id, reason: 'sender' };
    if (source.sender && source.sender !== sender)
      return { disposition: 'filtered', id, reason: 'sender' };
    const subject = sanitize(message.subject, GMAIL_WATCH_LIMITS.headerCharacters);
    if (
      !subject
        .normalize('NFKC')
        .toLowerCase()
        .includes(source.subjectContains.normalize('NFKC').toLowerCase())
    )
      return { disposition: 'filtered', id, reason: 'subject' };
    const text = sanitize(message.messageText, GMAIL_WATCH_LIMITS.bodyCharacters + 1);
    const body = !source.includeBody
      ? { status: 'not-requested' as const, text: null }
      : !message.messageText
        ? { status: 'unavailable' as const, text: null }
        : text.length > GMAIL_WATCH_LIMITS.bodyCharacters
          ? { status: 'truncated' as const, text: text.slice(0, GMAIL_WATCH_LIMITS.bodyCharacters) }
          : { status: 'plain-text' as const, text };
    return {
      disposition: 'matched',
      id,
      threadId: message.threadId,
      internalDate: String(composioTimestamp(message.messageTimestamp)),
      sender,
      subject,
      body,
    };
  }
  async close() {}
}

/** Uses the Google CLI reader for accounts signed in on this server, otherwise an approved Composio Gmail connection. */
export class RoutedWatchReader implements WatchReader {
  private refreshed = 0;
  constructor(
    readonly google: WatchReader,
    readonly composio: ComposioGmailWatchReader,
    readonly clock: () => number = Date.now,
  ) {}
  accountRevision(account: string) {
    const id = this.composio.connectedAccount(account);
    if (id) return this.composio.accountRevision(account);
    return this.google.accountRevision(account);
  }
  async refresh(signal?: AbortSignal) {
    this.refreshed = this.clock();
    await this.composio.refresh(signal);
  }
  async read(
    input: GmailWatchRead,
    accountRevision: string,
    assertAuthority: () => void,
    signal?: AbortSignal,
  ) {
    if (this.clock() - this.refreshed > 10 * 60_000) await this.refresh(signal).catch(() => {});
    return accountRevision.startsWith(REVISION_PREFIX)
      ? this.composio.read(input, accountRevision, assertAuthority, signal)
      : this.google.read(input, accountRevision, assertAuthority, signal);
  }
  async close() {
    await this.google.close();
    await this.composio.close();
  }
}

/** Lists approved Composio Gmail inboxes beside Google CLI accounts so Furby can propose watches for them. */
export interface GmailWatchAccount {
  email: string;
  configured: boolean;
  watchProvider?: 'google-cli' | 'composio';
  watchOperations?: ('record' | 'analyze' | 'prepare')[];
}
export function withComposioGmail<T extends { accounts: { email: string; configured: boolean }[] }>(
  catalog: T,
  composioAccounts: string[],
): Omit<T, 'accounts'> & { accounts: GmailWatchAccount[] } {
  const composio = new Set(composioAccounts.map((email) => email.toLowerCase()));
  const details = (account: { email: string; configured: boolean }): GmailWatchAccount => {
    const routed = composio.has(account.email.toLowerCase());
    return {
      ...account,
      configured: account.configured || routed,
      watchProvider: routed ? 'composio' : 'google-cli',
      watchOperations: ['record', 'analyze', 'prepare'],
    };
  };
  const known = new Set(catalog.accounts.map((account) => account.email.toLowerCase()));
  return {
    ...catalog,
    accounts: [
      ...catalog.accounts.map(details),
      ...composioAccounts
        .filter((email) => !known.has(email.toLowerCase()))
        .map((email) => details({ email, configured: false })),
    ],
  };
}
export const isComposioWatchRevision = (revision: string) => revision.startsWith(REVISION_PREFIX);
