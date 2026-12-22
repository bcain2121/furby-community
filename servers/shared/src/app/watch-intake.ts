import crypto from 'node:crypto';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import type { WatchRow } from './watch-definitions.js';
import { watchDigest } from './watch-definitions.js';
import { WATCH_LIMITS } from './watch-contracts.js';
import {
  GmailWatchError,
  gmailWatchCursorSchema,
  gmailWatchResultSchema,
  type GmailWatchRead,
  type GmailWatchResult,
} from '../integrations/gmail-watch-contracts.js';

export interface WatchReader {
  accountRevision(account: string): string;
  read(
    input: GmailWatchRead,
    revision: string,
    assertAuthority: () => void,
    signal?: AbortSignal,
  ): Promise<GmailWatchResult>;
  close(): Promise<void>;
}
interface Lease {
  holder: string;
  fence: number;
  expires_at: number;
  next_allowed_at: number;
}
interface Candidate {
  id: string;
  message_id: string;
  thread_id: string;
  definition_revision: number;
}

/** One paced native source operation per tick, fenced across processes. No Pi/model is used to poll. */
export class WatchIntake {
  private readonly holder = crypto.randomUUID();
  private pending?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private closed = false;
  private abort?: AbortController;
  constructor(
    readonly store: AppStore,
    readonly reader: WatchReader,
    readonly clock: () => number = store.watches.clock,
  ) {}
  private lease() {
    return this.store.db.prepare('SELECT * FROM app_watch_lease WHERE singleton=1').get() as Lease;
  }
  private take() {
    return this.store.db
      .transaction(() => {
        const prior = this.lease(),
          now = this.clock();
        if (prior.expires_at > now || prior.next_allowed_at > now) return null;
        this.store.db
          .prepare(
            'UPDATE app_watch_lease SET holder=?,fence=fence+1,expires_at=?,next_allowed_at=? WHERE singleton=1',
          )
          .run(this.holder, now + WATCH_LIMITS.leaseMs, now + WATCH_LIMITS.operationSpacingMs);
        return this.lease();
      })
      .immediate();
  }
  private owns(lease: Lease) {
    const live = this.lease();
    return (
      !this.closed &&
      live.holder === lease.holder &&
      live.fence === lease.fence &&
      live.expires_at > this.clock()
    );
  }
  private assert(row: WatchRow, lease: Lease) {
    if (!this.owns(lease)) throw new GmailWatchError('authority-changed');
    const current = this.store.watches.row(row.id),
      fields = this.store.watches.fields(current);
    if (
      !this.store.watches.hasControlCapacity() ||
      current.status !== 'active' ||
      current.epoch !== row.epoch ||
      current.definition_revision !== row.definition_revision ||
      current.approved_stamp !== row.approved_stamp ||
      !current.account_revision ||
      this.reader.accountRevision(fields.source.account) !== current.account_revision ||
      this.store.watches.authority(fields, current.account_revision) !== current.approved_stamp
    )
      throw new GmailWatchError('authority-changed');
  }
  private pendingCandidate(row: WatchRow) {
    return this.store.db
      .prepare(
        "SELECT id,message_id,thread_id,definition_revision FROM app_watch_candidates WHERE watch_id=? AND definition_revision=? AND status='pending' ORDER BY rowid LIMIT 1",
      )
      .get(row.id, row.definition_revision) as Candidate | undefined;
  }
  private blocked(id: string, reason: string, gap = false) {
    const at = new Date(this.clock()).toISOString();
    this.store.db
      .prepare(
        "UPDATE app_watches SET status=?,revision=revision+1,next_at=NULL,reason=?,gap_since=CASE WHEN ? THEN coalesce(gap_since,last_checked_at,baseline_at,?) ELSE gap_since END,updated_at=? WHERE id=? AND status='active'",
      )
      .run(gap ? 'gap' : 'needs_review', reason, gap ? 1 : 0, at, at, id);
    this.store.watches.event(id);
  }
  private nextAfterMessage(row: WatchRow) {
    return this.pendingCandidate(row)
      ? this.clock() + WATCH_LIMITS.operationSpacingMs
      : Math.max(
          this.clock() + WATCH_LIMITS.operationSpacingMs,
          Date.parse(row.poll_at ?? new Date(this.clock()).toISOString()),
        );
  }
  private commit(
    row: WatchRow,
    lease: Lease,
    input: GmailWatchRead,
    result: GmailWatchResult,
    candidate?: Candidate,
  ) {
    this.store.db
      .transaction(() => {
        this.assert(row, lease);
        if (result.operation !== input.operation || result.account !== input.source.account)
          throw new GmailWatchError('invalid-source');
        const at = new Date(this.clock()).toISOString();
        let next: number;
        if (input.operation === 'baseline' && result.operation === 'baseline') {
          this.store.watches.receipt(row.id, 'baseline');
          next = this.clock() + this.store.watches.fields(row).cadenceMinutes * 60000;
          this.store.db
            .prepare('UPDATE app_watches SET cursor_json=?,baseline_at=?,poll_at=? WHERE id=?')
            .run(
              JSON.stringify({ historyId: result.historyId }),
              at,
              new Date(next).toISOString(),
              row.id,
            );
        } else if (input.operation === 'history' && result.operation === 'history') {
          if (
            JSON.stringify(result.from) !== JSON.stringify(input.cursor) ||
            BigInt(result.next.historyId) < BigInt(input.cursor.historyId) ||
            result.complete === !!result.next.pageToken ||
            (!result.complete && result.next.historyId !== input.cursor.historyId) ||
            new Set(result.candidates.map((item) => item.id)).size !== result.candidates.length
          )
            throw new GmailWatchError('invalid-source');
          const nextHash = watchDigest(result.next),
            seen = this.store.db
              .prepare(
                'SELECT 1 FROM app_watch_pages WHERE watch_id=? AND epoch=? AND cursor_hash=?',
              )
              .get(row.id, row.epoch, nextHash);
          if (!result.complete && (nextHash === watchDigest(input.cursor) || seen))
            throw new GmailWatchError('invalid-source');
          const pages = (
            this.store.db
              .prepare('SELECT count(*) AS n FROM app_watch_pages WHERE watch_id=?')
              .get(row.id) as { n: number }
          ).n;
          if (!result.complete && pages >= WATCH_LIMITS.pagesPerCycle)
            throw new GmailWatchError('source-too-large');
          const fresh = result.candidates.filter((item) => {
            const existing = this.store.db
              .prepare(
                'SELECT thread_id FROM app_watch_candidates WHERE watch_id=? AND message_id=?',
              )
              .get(row.id, item.id) as { thread_id: string } | undefined;
            if (existing && existing.thread_id !== item.threadId)
              throw new GmailWatchError('invalid-source');
            return !existing;
          });
          if (
            this.store.watches.count('app_watch_candidates') + fresh.length >
            WATCH_LIMITS.candidates
          )
            throw new AppError(429, 'Saved watch candidate history is full');
          for (const item of fresh)
            this.store.db
              .prepare(
                "INSERT INTO app_watch_candidates VALUES(?,?,?,?,?,'pending',NULL,?,NULL,?,NULL)",
              )
              .run(
                crypto.randomUUID(),
                row.id,
                item.id,
                item.threadId,
                row.definition_revision,
                at,
                row.epoch,
              );
          this.store.watches.receipt(row.id, 'history', null, fresh.length);
          if (result.complete)
            this.store.db.prepare('DELETE FROM app_watch_pages WHERE watch_id=?').run(row.id);
          else
            this.store.db
              .prepare('INSERT INTO app_watch_pages VALUES(?,?,?)')
              .run(row.id, row.epoch, watchDigest(input.cursor));
          const poll = this.clock() + this.store.watches.fields(row).cadenceMinutes * 60000;
          next =
            !result.complete || this.pendingCandidate(row)
              ? this.clock() + WATCH_LIMITS.operationSpacingMs
              : poll;
          this.store.db
            .prepare('UPDATE app_watches SET cursor_json=?,poll_at=? WHERE id=?')
            .run(JSON.stringify(result.next), new Date(poll).toISOString(), row.id);
        } else if (input.operation === 'message' && result.operation === 'message' && candidate) {
          if (
            result.observation.id !== candidate.message_id ||
            (result.observation.disposition === 'matched' &&
              result.observation.threadId !== candidate.thread_id)
          )
            throw new GmailWatchError('invalid-source');
          if (
            result.observation.disposition === 'matched' &&
            !input.source.includeBody &&
            (result.observation.body.status !== 'not-requested' ||
              result.observation.body.text !== null)
          )
            throw new GmailWatchError('invalid-source');
          if (
            result.observation.disposition === 'matched' &&
            ((input.source.sender && input.source.sender !== result.observation.sender) ||
              !result.observation.subject
                .normalize('NFKC')
                .toLowerCase()
                .includes(input.source.subjectContains.normalize('NFKC').toLowerCase()))
          )
            throw new GmailWatchError('invalid-source');
          const json = JSON.stringify(result.observation),
            bytes = (
              this.store.db
                .prepare(
                  'SELECT coalesce(sum(length(CAST(observation_json AS BLOB))),0) AS n FROM app_watch_candidates',
                )
                .get() as { n: number }
            ).n;
          if (bytes + Buffer.byteLength(json) > WATCH_LIMITS.observationBytes)
            throw new AppError(429, 'Saved watch observations need owner retention review');
          const changed = this.store.db
            .prepare(
              "UPDATE app_watch_candidates SET status='recorded',observation_json=?,observed_at=?,observed_epoch=? WHERE id=? AND status='pending' AND definition_revision=?",
            )
            .run(json, at, row.epoch, candidate.id, row.definition_revision);
          if (changed.changes !== 1) throw new GmailWatchError('authority-changed');
          this.store.watches.receipt(row.id, 'observation', candidate.message_id, 1);
          next = this.nextAfterMessage(row);
        } else throw new GmailWatchError('invalid-source');
        this.store.db
          .prepare(
            'UPDATE app_watches SET next_at=?,last_checked_at=?,failures=0,reason=NULL,updated_at=? WHERE id=?',
          )
          .run(new Date(next).toISOString(), at, at, row.id);
        this.store.watches.event(row.id);
      })
      .immediate();
  }
  private failure(row: WatchRow, lease: Lease, error: unknown) {
    if (!this.owns(lease)) return;
    this.store.db
      .transaction(() => {
        const current = this.store.watches.row(row.id);
        if (
          current.status !== 'active' ||
          current.epoch !== row.epoch ||
          current.definition_revision !== row.definition_revision
        )
          return;
        const reason =
          error instanceof GmailWatchError
            ? error.reason
            : error instanceof AppError && error.status === 429
              ? 'history-full'
              : 'source-unavailable';
        if (reason === 'authority-changed') {
          let valid = false;
          try {
            this.assert(row, lease);
            valid = true;
          } catch {}
          if (!valid) {
            this.blocked(
              row.id,
              'Source credentials or executor authority changed; review before continuing',
            );
            return;
          }
        }
        if (reason === 'history-full') {
          this.blocked(
            row.id,
            'Retained source history is full; preserve its progress before continuing',
          );
          return;
        }
        const retry = [
          'rate-limited',
          'source-unavailable',
          'worker-stopped',
          'worker-deadline',
          'reader-busy',
        ].includes(reason);
        try {
          this.store.watches.receipt(
            row.id,
            reason === 'cursor-expired' ? 'gap' : retry ? 'retry' : 'hold',
            null,
            0,
            reason,
          );
        } catch {
          this.blocked(
            row.id,
            'Retained source history is full; saved cursor and candidates are preserved',
          );
          return;
        }
        if (!retry) {
          this.blocked(row.id, reason, reason === 'cursor-expired');
          return;
        }
        const seconds = Math.max(
          Math.min(WATCH_LIMITS.maxBackoffSeconds, 5 * 2 ** Math.min(current.failures, 10)),
          error instanceof GmailWatchError ? (error.retryAfterSeconds ?? 0) : 0,
        );
        if (reason === 'rate-limited')
          this.store.db
            .prepare(
              'INSERT INTO app_watch_accounts VALUES(?,?) ON CONFLICT(account) DO UPDATE SET not_before=max(not_before,excluded.not_before)',
            )
            .run(this.store.watches.fields(row).source.account, this.clock() + seconds * 1000);
        this.store.db
          .prepare(
            'UPDATE app_watches SET failures=failures+1,next_at=?,reason=?,updated_at=? WHERE id=?',
          )
          .run(
            new Date(this.clock() + seconds * 1000).toISOString(),
            reason,
            new Date(this.clock()).toISOString(),
            row.id,
          );
        this.store.watches.event(row.id);
      })
      .immediate();
  }
  tick() {
    if (this.closed) return Promise.resolve();
    if (this.pending) return this.pending;
    this.pending = this.sweep().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }
  private async sweep() {
    // A full receipt journal cannot commit even an empty successful check.
    // Stop before contacting the source; preserve cursor, dedup keys and approvals.
    if (this.store.watches.count('app_watch_receipts') >= WATCH_LIMITS.receipts) {
      for (const watch of this.store.db
        .prepare("SELECT id FROM app_watches WHERE status='active'")
        .all() as { id: string }[])
        this.store.watches.hold(
          watch.id,
          'Retained source history is full; saved cursor and candidates are preserved',
        );
      return;
    }
    if (!this.store.watches.hasControlCapacity()) {
      for (const watch of this.store.db
        .prepare("SELECT id FROM app_watches WHERE status='active'")
        .all() as { id: string }[])
        this.store.watches.hold(
          watch.id,
          'Watch control history is full; new reads and analysis starts are held. Stop, Revoke and Archive remain available.',
        );
      return;
    }
    const row = this.store.db
      .prepare(
        "SELECT * FROM app_watches WHERE status='active' AND next_at<=? AND NOT EXISTS(SELECT 1 FROM app_watch_accounts a WHERE a.account=json_extract(app_watches.fields_json,'$.source.account') AND a.not_before>?) ORDER BY next_at,id LIMIT 1",
      )
      .get(new Date(this.clock()).toISOString(), this.clock()) as WatchRow | undefined;
    if (!row) return;
    const lease = this.take();
    if (!lease) return;
    const controller = new AbortController();
    this.abort = controller;
    try {
      this.assert(row, lease);
      const source = this.store.watches.fields(row).source,
        cursor = row.cursor_json ? gmailWatchCursorSchema.parse(JSON.parse(row.cursor_json)) : null;
      const candidate = cursor?.pageToken ? undefined : this.pendingCandidate(row);
      const input: GmailWatchRead = !cursor
        ? { operation: 'baseline', source }
        : candidate
          ? { operation: 'message', source, messageId: candidate.message_id }
          : { operation: 'history', source, cursor };
      const parsed = gmailWatchResultSchema.safeParse(
        await this.reader.read(
          input,
          row.account_revision!,
          () => this.assert(row, lease),
          controller.signal,
        ),
      );
      if (!parsed.success) throw new GmailWatchError('invalid-source');
      this.commit(row, lease, input, parsed.data, candidate);
    } catch (error) {
      this.failure(row, lease, error);
    } finally {
      if (this.abort === controller) this.abort = undefined;
      this.store.db
        .prepare(
          'UPDATE app_watch_lease SET holder=NULL,expires_at=0 WHERE singleton=1 AND holder=? AND fence=?',
        )
        .run(lease.holder, lease.fence);
    }
  }
  start() {
    if (this.timer || this.closed) return;
    this.timer = setInterval(() => {
      void this.tick().catch(() => {
        /* Saved work stays pending on a storage outage; never log private source content. */
      });
    }, WATCH_LIMITS.tickMs);
    void this.tick().catch(() => {});
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.abort?.abort();
    await this.reader.close();
    await this.pending;
  }
}
