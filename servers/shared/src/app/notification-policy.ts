import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import {
  DEFAULT_NOTIFICATION_FIELDS,
  NOTICE_LIMITS,
  notificationFieldsSchema,
  notificationChangeSchema,
  type NotificationFields,
} from './notification-policy-contracts.js';
import { quietAt, noticeDueAt } from './notification-time.js';

export class NotificationPolicy {
  constructor(
    private readonly store: AppStore,
    readonly clock: () => number = Date.now,
  ) {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS app_notification_policy(singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL,fields_json TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_notification_policy_receipts(request_key TEXT PRIMARY KEY,device_id TEXT NOT NULL REFERENCES app_devices(id),payload_hash TEXT NOT NULL,accepted_revision INTEGER NOT NULL);
  `);
    store.db
      .prepare('INSERT OR IGNORE INTO app_notification_policy VALUES(1,0,?,?)')
      .run(JSON.stringify(DEFAULT_NOTIFICATION_FIELDS), new Date(clock()).toISOString());
  }
  get() {
    const row = this.store.db
      .prepare(
        'SELECT revision,fields_json,updated_at FROM app_notification_policy WHERE singleton=1',
      )
      .get() as { revision: number; fields_json: string; updated_at: string };
    return {
      revision: row.revision,
      fields: notificationFieldsSchema.parse(JSON.parse(row.fields_json)),
      updatedAt: row.updated_at,
    };
  }
  preview(raw: NotificationFields) {
    const fields = notificationFieldsSchema.parse(raw),
      now = this.clock();
    const counts = this.store.noticeDeliveries.pending();
    const routine = noticeDueAt(fields, 'routine', now),
      needs = noticeDueAt(fields, 'needs-input', now);
    return {
      revision: this.get().revision,
      fields,
      observedAt: new Date(now).toISOString(),
      quietNow: quietAt(fields, now),
      nextRoutineAt: routine === null ? null : new Date(routine).toISOString(),
      nextNeedsInputAt: needs === null ? null : new Date(needs).toISOString(),
      pending: counts,
    };
  }
  save(deviceId: string, raw: z.input<typeof notificationChangeSchema>) {
    const input = notificationChangeSchema.parse(raw);
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ revision: input.revision, fields: input.fields }))
      .digest('hex');
    return this.store.db
      .transaction(() => {
        if (this.store.device(deviceId).status !== 'active')
          throw new AppError(403, 'This phone no longer has notification access');
        const prior = this.store.db
          .prepare('SELECT * FROM app_notification_policy_receipts WHERE request_key=?')
          .get(input.requestKey) as
          { device_id: string; payload_hash: string; accepted_revision: number } | undefined;
        if (prior) {
          if (prior.device_id !== deviceId || prior.payload_hash !== hash)
            throw new AppError(
              409,
              'This notification settings key belongs to a different exact change',
            );
          return { policy: this.get(), acceptedRevision: prior.accepted_revision, replayed: true };
        }
        const current = this.get();
        if (current.revision !== input.revision)
          throw new AppError(
            409,
            'Notification preferences changed. Compare the saved settings before saving your edits',
          );
        if (
          (
            this.store.db
              .prepare('SELECT count(*) AS n FROM app_notification_policy_receipts')
              .get() as { n: number }
          ).n >= NOTICE_LIMITS.policyReceipts
        )
          throw new AppError(
            429,
            'Notification preference history is full; existing settings remain',
          );
        // Settle disabled categories under both policies. Re-enabling never replays a muted interval.
        this.store.noticeDeliveries.suppress(current.fields);
        this.store.db
          .prepare(
            'UPDATE app_notification_policy SET revision=revision+1,fields_json=?,updated_at=? WHERE singleton=1',
          )
          .run(JSON.stringify(input.fields), new Date(this.clock()).toISOString());
        this.store.noticeDeliveries.suppress(input.fields);
        this.store.db
          .prepare('INSERT INTO app_notification_policy_receipts VALUES(?,?,?,?)')
          .run(input.requestKey, deviceId, hash, current.revision + 1);
        this.store.event('notification-policy.updated', { revision: current.revision + 1 });
        return { policy: this.get(), acceptedRevision: current.revision + 1, replayed: false };
      })
      .immediate();
  }
  legacyCompatible() {
    const f = this.get().fields;
    return (
      f.routine === 'immediate' &&
      f.needsInput &&
      !f.quiet.enabled &&
      f.attribution === 'companion' &&
      !f.showNames
    );
  }
}
