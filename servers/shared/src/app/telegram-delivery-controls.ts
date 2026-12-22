import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { requireBackendGeneration } from '../operations/backend-state-compatibility.js';
import {
  TELEGRAM_CONTROL_LIMITS as LIMITS,
  createTelegramControlReviewSchema,
  createTelegramControlSchema,
  telegramControlReviewSchema,
  telegramControlReceiptSchema,
} from './telegram-control-contracts.js';

interface Part {
  id: string;
  source_key: string;
  part: number;
  body_html: string;
  status: string;
  attempts: number;
  message_id: number | null;
  updated_at: string;
}
interface ReviewRow {
  id: string;
  request_key: string;
  device_id: string;
  payload_hash: string;
  parts_hash: string;
  data_json: string;
}
interface ReceiptRow {
  id: string;
  request_key: string;
  device_id: string;
  payload_hash: string;
  review_id: string;
  data_json: string;
}
const digest = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const bodyDigest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');

/** Owner review resolves delivery uncertainty only. It never creates or reruns agent work. */
export class TelegramDeliveryControls {
  constructor(
    private readonly store: AppStore,
    private readonly canSend: () => boolean,
    private readonly clock: () => number = Date.now,
  ) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS app_telegram_control_reviews(id TEXT PRIMARY KEY,request_key TEXT NOT NULL UNIQUE,device_id TEXT NOT NULL REFERENCES app_devices(id),payload_hash TEXT NOT NULL,parts_hash TEXT NOT NULL,data_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_telegram_control_receipts(id TEXT PRIMARY KEY,request_key TEXT NOT NULL UNIQUE,device_id TEXT NOT NULL REFERENCES app_devices(id),payload_hash TEXT NOT NULL,review_id TEXT NOT NULL UNIQUE REFERENCES app_telegram_control_reviews(id),data_json TEXT NOT NULL);`);
  }
  private stamp() {
    return new Date(this.clock()).toISOString();
  }
  private device(id: string) {
    const d = this.store.device(id);
    if (d.status !== 'active' || d.expiresAt <= this.clock())
      throw new AppError(401, 'This phone no longer has channel access');
  }
  private binding() {
    if (
      !this.store.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_telegram_binding'")
        .get()
    )
      throw new AppError(404, 'No saved Telegram binding exists');
    const row = this.store.db
      .prepare('SELECT id FROM app_telegram_binding WHERE singleton=1')
      .get() as { id: string } | undefined;
    if (!row) throw new AppError(404, 'No saved Telegram binding exists');
    return row.id;
  }
  private part(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_telegram_outbox WHERE id=?').get(id) as
      Part | undefined;
    if (!row) throw new AppError(404, 'Saved Telegram delivery was not found');
    return row;
  }
  private parts(source: string) {
    return this.store.db
      .prepare('SELECT * FROM app_telegram_outbox WHERE source_key=? ORDER BY part')
      .all(source) as Part[];
  }
  private fingerprint(rows: Part[]) {
    return digest(
      rows.map((p) => [
        p.id,
        p.part,
        p.status,
        p.attempts,
        p.message_id,
        p.updated_at,
        bodyDigest(p.body_html),
      ]),
    );
  }
  private ready(row: Part, action: string) {
    if (!['uncertain', 'blocked'].includes(row.status))
      throw new AppError(
        409,
        'This delivery no longer needs that review. Refresh its saved status.',
        'telegram_delivery_changed',
      );
    if (action === 'confirm-received' && row.status !== 'uncertain')
      throw new AppError(409, 'A definitively rejected delivery cannot be confirmed as received.');
    if (action === 'retry-part' && !this.canSend())
      throw new AppError(
        422,
        'Telegram is not available for retry. Reconnect its configured transport first.',
        'telegram_retry_unavailable',
      );
    if (this.parts(row.source_key).some((p) => p.status === 'sending'))
      throw new AppError(
        409,
        'A part of this response is still sending. Wait for its outcome.',
        'telegram_delivery_busy',
      );
  }
  review(deviceId: string, raw: z.input<typeof createTelegramControlReviewSchema>) {
    const input = createTelegramControlReviewSchema.parse(raw),
      hash = digest(input);
    return this.store.db
      .transaction(() => {
        this.device(deviceId);
        const old = this.store.db
          .prepare('SELECT * FROM app_telegram_control_reviews WHERE request_key=?')
          .get(input.requestKey) as ReviewRow | undefined;
        if (old) {
          if (old.device_id !== deviceId || old.payload_hash !== hash)
            throw new AppError(
              409,
              'This delivery review key belongs to a different exact request',
            );
          return telegramControlReviewSchema.parse(JSON.parse(old.data_json));
        }
        const bindingId = this.binding(),
          part = this.part(input.deliveryId);
        this.ready(part, input.action);
        const parts = this.parts(part.source_key);
        if (
          (
            this.store.db
              .prepare('SELECT count(*) AS n FROM app_telegram_control_reviews')
              .get() as { n: number }
          ).n >= LIMITS.reviews
        )
          throw new AppError(429, 'Channel review history is full');
        const value = telegramControlReviewSchema.parse({
          id: crypto.randomUUID(),
          requestKey: input.requestKey,
          installationId: this.store.installationId,
          bindingId,
          deliveryId: part.id,
          action: input.action,
          part: part.part,
          status: part.status,
          bodyHtml: part.body_html,
          bodySha256: bodyDigest(part.body_html),
          remainingParts: parts.filter(
            (p) => !['sent', 'acknowledged', 'dismissed'].includes(p.status),
          ).length,
          requiresDuplicateAcknowledgement:
            input.action === 'retry-part' && part.status === 'uncertain',
          createdAt: this.stamp(),
          expiresAt: new Date(this.clock() + LIMITS.reviewSeconds * 1000).toISOString(),
        });
        this.store.db
          .prepare('INSERT INTO app_telegram_control_reviews VALUES(?,?,?,?,?,?)')
          .run(
            value.id,
            input.requestKey,
            deviceId,
            hash,
            this.fingerprint(parts),
            JSON.stringify(value),
          );
        return value;
      })
      .immediate();
  }
  create(deviceId: string, raw: z.input<typeof createTelegramControlSchema>) {
    const input = createTelegramControlSchema.parse(raw),
      hash = digest(input);
    return this.store.db
      .transaction(() => {
        this.device(deviceId);
        const old = this.store.db
          .prepare('SELECT * FROM app_telegram_control_receipts WHERE request_key=?')
          .get(input.requestKey) as ReceiptRow | undefined;
        if (old) {
          if (old.device_id !== deviceId || old.payload_hash !== hash)
            throw new AppError(
              409,
              'This delivery control key belongs to a different exact request',
            );
          return {
            receipt: telegramControlReceiptSchema.parse(JSON.parse(old.data_json)),
            created: false,
          };
        }
        const row = this.store.db
          .prepare('SELECT * FROM app_telegram_control_reviews WHERE id=? AND device_id=?')
          .get(input.reviewId, deviceId) as ReviewRow | undefined;
        if (!row) throw new AppError(404, 'Delivery review was not found');
        const review = telegramControlReviewSchema.parse(JSON.parse(row.data_json));
        if (review.bindingId !== this.binding() || Date.parse(review.expiresAt) <= this.clock())
          throw new AppError(
            409,
            'This delivery review expired or its binding changed. Review the current saved delivery.',
            'telegram_review_expired',
          );
        const part = this.part(review.deliveryId);
        this.ready(part, review.action);
        const parts = this.parts(part.source_key);
        if (this.fingerprint(parts) !== row.parts_hash)
          throw new AppError(
            409,
            'This response changed after review. Inspect its current delivery state.',
            'telegram_delivery_changed',
          );
        if (review.requiresDuplicateAcknowledgement && !input.duplicateRiskAccepted)
          throw new AppError(
            400,
            'Explicitly accept the risk of a duplicate before retrying this uncertain part.',
          );
        if (
          this.store.db
            .prepare('SELECT 1 FROM app_telegram_control_receipts WHERE review_id=?')
            .get(review.id)
        )
          throw new AppError(409, 'This review already has a saved control receipt');
        if (
          (
            this.store.db
              .prepare('SELECT count(*) AS n FROM app_telegram_control_receipts')
              .get() as { n: number }
          ).n >= LIMITS.receipts
        )
          throw new AppError(429, 'Channel control receipt history is full');
        requireBackendGeneration(this.store.root, this.store.installationId, 3);
        let affected = 1;
        const at = this.stamp();
        if (review.action === 'retry-part')
          this.store.db
            .prepare(
              "UPDATE app_telegram_outbox SET status='pending',reason=NULL,retry_at=0,updated_at=? WHERE id=?",
            )
            .run(at, part.id);
        else if (review.action === 'confirm-received')
          this.store.db
            .prepare(
              "UPDATE app_telegram_outbox SET status='acknowledged',reason='owner-confirmed',updated_at=? WHERE id=?",
            )
            .run(at, part.id);
        else
          affected = this.store.db
            .prepare(
              "UPDATE app_telegram_outbox SET status='dismissed',reason='owner-dismissed',updated_at=? WHERE source_key=? AND status IN ('pending','uncertain','blocked')",
            )
            .run(at, part.source_key).changes;
        const receipt = telegramControlReceiptSchema.parse({
          id: crypto.randomUUID(),
          requestKey: input.requestKey,
          reviewId: review.id,
          installationId: this.store.installationId,
          bindingId: review.bindingId,
          deliveryId: part.id,
          action: review.action,
          outcome:
            review.action === 'retry-part'
              ? 'retry-queued'
              : review.action === 'confirm-received'
                ? 'owner-confirmed'
                : 'response-dismissed',
          affectedParts: affected,
          createdAt: at,
        });
        this.store.db
          .prepare('INSERT INTO app_telegram_control_receipts VALUES(?,?,?,?,?,?)')
          .run(receipt.id, input.requestKey, deviceId, hash, review.id, JSON.stringify(receipt));
        this.store.event('telegram.delivery.controlled', {
          id: receipt.id,
          requestKey: receipt.requestKey,
          deliveryId: part.id,
        });
        return { receipt, created: true };
      })
      .immediate();
  }
  byRequest(requestKey: string, deviceId: string) {
    this.device(deviceId);
    const row = this.store.db
      .prepare(
        'SELECT data_json FROM app_telegram_control_receipts WHERE request_key=? AND device_id=?',
      )
      .get(requestKey, deviceId) as { data_json: string } | undefined;
    if (!row)
      throw new AppError(
        404,
        'No channel control acceptance was found at this check',
        'telegram_control_missing',
      );
    return telegramControlReceiptSchema.parse(JSON.parse(row.data_json));
  }
}
