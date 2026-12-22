import crypto from 'node:crypto';
import { GrammyError, type Bot } from 'grammy';
import { TELEGRAM_CHANNEL_LIMITS as LIMITS } from './telegram-channel-contracts.js';
import type { TelegramChannelJournal } from './telegram-channel-journal.js';

interface Part {
  id: string;
  source_key: string;
  part: number;
  body_html: string;
  attempts: number;
}
const ELIGIBLE_HEAD_SQL = `status='pending'
      AND NOT EXISTS(SELECT 1 FROM app_telegram_outbox p WHERE p.source_key=o.source_key AND p.part<o.part AND p.status NOT IN ('sent','acknowledged'))`;
/** Persist each effect claim before sending. A lost Telegram response is never a safe automatic retry. */
export class TelegramChannelDelivery {
  private current?: Promise<void>;
  private dirty = false;
  private txWakeQueued = false;
  private txRetryTimer?: NodeJS.Timeout;
  private pendingWakeAt: number | null = null;
  private stopping = false;
  private readonly controller = new AbortController();
  private readonly attempt = crypto.randomUUID();
  private nextSendAt = 0;
  attention = false;
  constructor(
    private journal: TelegramChannelJournal,
    private bot: Bot,
    private onSettled?: (hadInflightWake: boolean, attemptedSend: boolean) => void,
  ) {
    journal.store.db.exec(
      "UPDATE app_telegram_outbox SET status='uncertain',reason='process-interrupted' WHERE status='sending'",
    );
    const recent = journal.store.db
      .prepare(
        "SELECT max(updated_at) AS at FROM app_telegram_outbox WHERE status IN ('sent','uncertain')",
      )
      .get() as { at: string | null };
    if (recent.at) this.nextSendAt = Date.parse(recent.at) + 1000;
    this.pendingWakeAt = this.earliestSendableWakeAt();
  }
  get busy() {
    return !!this.current;
  }
  get nextWakeAt() {
    return this.pendingWakeAt;
  }
  rescan() {
    if (
      this.stopping ||
      this.current ||
      !this.journal.store.db.open ||
      this.journal.store.db.inTransaction
    )
      return;
    this.journal.discover();
    this.pendingWakeAt = this.earliestSendableWakeAt();
  }
  tick() {
    if (this.stopping || !this.journal.store.db.open) return;
    if (this.current) {
      this.dirty = true;
      return;
    }
    if (this.journal.store.db.inTransaction) {
      this.dirty = true;
      if (!this.txWakeQueued) {
        this.txWakeQueued = true;
        queueMicrotask(() => {
          this.txWakeQueued = false;
          if (this.stopping || !this.journal.store.db.open) return;
          if (this.journal.store.db.inTransaction) {
            this.dirty = true;
            if (this.onSettled) this.onSettled(true, false);
            else if (!this.txRetryTimer) {
              this.txRetryTimer = setTimeout(() => {
                this.txRetryTimer = undefined;
                this.tick();
              }, 250);
              this.txRetryTimer.unref();
            }
            return;
          }
          this.tick();
        });
      }
      return;
    }
    clearTimeout(this.txRetryTimer);
    this.txRetryTimer = undefined;
    this.dirty = false;
    let attemptedSend = false;
    this.current = this.deliver()
      .then((attempted) => {
        attemptedSend = attempted;
        this.attention = false;
      })
      .catch(() => {
        this.attention = true;
        this.pendingWakeAt = null;
      })
      .finally(() => {
        const hadInflightWake = this.dirty;
        this.current = undefined;
        this.dirty = false;
        if (this.stopping || !this.journal.store.db.open) return;
        this.onSettled?.(hadInflightWake, attemptedSend);
      });
  }
  private earliestSendableWakeAt(): number | null {
    if (this.stopping || !this.journal.store.db.open || this.journal.store.db.inTransaction)
      return null;
    const row = this.journal.store.db
      .prepare(
        `SELECT min(retry_at) AS retry_at FROM app_telegram_outbox o WHERE ${ELIGIBLE_HEAD_SQL}`,
      )
      .get() as { retry_at: number | null };
    if (row.retry_at === null) return null;
    return Math.max(this.nextSendAt, row.retry_at);
  }
  private async deliver(): Promise<boolean> {
    const { store, clock } = this.journal;
    if (this.stopping || !store.db.open || store.db.inTransaction) return false;
    this.pendingWakeAt = null;
    this.journal.discover();
    const now = clock();
    if (now < this.nextSendAt) {
      this.pendingWakeAt = this.earliestSendableWakeAt();
      return false;
    }
    const rows = store.db
      .prepare(
        `SELECT * FROM app_telegram_outbox o WHERE ${ELIGIBLE_HEAD_SQL} AND retry_at<=? ORDER BY rowid LIMIT 1`,
      )
      .all(now) as Part[];
    if (!rows.length) {
      this.pendingWakeAt = this.earliestSendableWakeAt();
      return false;
    }
    let attempted = false;
    for (const row of rows) {
      if (this.stopping || !store.db.open || store.db.inTransaction) break;
      const changed = store.db
        .prepare(
          "UPDATE app_telegram_outbox SET status='sending',reason=?,attempts=attempts+1,updated_at=? WHERE id=? AND status='pending'",
        )
        .run(this.attempt, this.journal.stamp(), row.id).changes;
      if (!changed) continue;
      attempted = true;
      const finish = (
        status: string,
        reason: string | null,
        messageId: number | null = null,
        retryAt = 0,
      ) =>
        store.db
          .prepare(
            "UPDATE app_telegram_outbox SET status=?,reason=?,message_id=?,retry_at=?,updated_at=? WHERE id=? AND status='sending' AND reason=?",
          )
          .run(status, reason, messageId, retryAt, this.journal.stamp(), row.id, this.attempt);
      // Guard against sub-millisecond clock floor truncation before transport entry (>=1000ms between attempt starts).
      const attemptAt = clock();
      this.nextSendAt = attemptAt + 1001;
      try {
        const signal = AbortSignal.any([
          this.controller.signal,
          AbortSignal.timeout(15000),
        ]) as unknown as Parameters<Bot['api']['sendMessage']>[3];
        const sent = await this.bot.api.sendMessage(
          this.journal.ownerTelegramId,
          row.body_html,
          { parse_mode: 'HTML', link_preview_options: { is_disabled: true } },
          signal,
        );
        if (!Number.isSafeInteger(sent.message_id) || sent.message_id <= 0)
          throw Error('Unconfirmed Telegram receipt');
        finish('sent', null, sent.message_id);
      } catch (error) {
        if (
          error instanceof GrammyError &&
          error.error_code === 429 &&
          row.attempts + 1 < LIMITS.deliveryAttempts
        ) {
          const seconds = Number(error.parameters.retry_after);
          finish(
            'pending',
            'rate-limited',
            null,
            clock() +
              Math.max(1000, Math.min(Number.isFinite(seconds) ? seconds * 1000 : 1000, 3600000)),
          );
        } else if (
          error instanceof GrammyError &&
          [400, 401, 403, 404, 429].includes(error.error_code)
        )
          finish('blocked', 'api-rejected');
        else finish('uncertain', this.stopping ? 'shutdown-interrupted' : 'response-unconfirmed');
      }
    }
    if (!this.stopping && store.db.open) {
      this.pendingWakeAt = this.earliestSendableWakeAt();
    }
    return attempted;
  }
  async stop() {
    this.stopping = true;
    this.dirty = false;
    this.txWakeQueued = false;
    clearTimeout(this.txRetryTimer);
    this.txRetryTimer = undefined;
    this.pendingWakeAt = null;
    this.controller.abort();
    await this.current;
  }
}
