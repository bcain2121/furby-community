import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import type { AppModelDescriptor } from './model-policy-contracts.js';
import {
  scheduleRevisionRequestSchema,
  scheduleReviewSchema,
  SCHEDULE_LIMITS,
  type ScheduleFields,
} from './schedule-contracts.js';
import { scheduleTimingPreview, scheduleDueWindow } from '../scheduler/calendar.js';
import { scheduleAuthority, validateScheduleModel } from './schedule-authority.js';
import { scheduleDigest } from './schedule-definitions.js';

type Review = z.infer<typeof scheduleReviewSchema>;
type Row = {
  id: string;
  request_key: string;
  payload_hash: string;
  schedule_id: string;
  revision: number;
  device_id: string;
  owner_id: string;
  authority_stamp: string;
  snapshot_json: string;
  expires_at: number;
  created_at: string;
};

/** A frozen owner/device-bound review grants no authority and creates no Pi work. */
export class ScheduleReviews {
  constructor(
    readonly store: AppStore,
    readonly models: () => Promise<AppModelDescriptor[]>,
    readonly clock: () => number = Date.now,
  ) {}
  private device(id: string) {
    if (
      !this.store.db
        .prepare("SELECT 1 FROM app_devices WHERE id=? AND status='active' AND expires_at>?")
        .get(id, this.clock())
    )
      throw new AppError(401, 'Pair this device or renew its access');
  }
  private authority(fields: ScheduleFields) {
    return scheduleAuthority(this.store, fields);
  }
  private row(id: string): Row {
    const row = this.store.db.prepare('SELECT * FROM app_schedule_reviews WHERE id=?').get(id) as
      Row | undefined;
    if (!row) throw new AppError(404, 'Schedule review not found');
    return row;
  }
  get(id: string, deviceId: string): Review {
    this.device(deviceId);
    const row = this.row(id);
    if (row.device_id !== deviceId || row.owner_id !== this.store.ownerId)
      throw new AppError(404, 'Schedule review not found');
    const snapshot = JSON.parse(row.snapshot_json);
    if (
      !('plannedNextAt' in snapshot) &&
      !('queuedWork' in snapshot) &&
      !('replacesQueuedWork' in snapshot)
    ) {
      // Earlier builds could review drafts but had no activation/execution support. Preserve the original,
      // expose it as historical, and require a new review before granting standing execution authority.
      Object.assign(snapshot, {
        plannedNextAt: snapshot.preview?.[0] ?? null,
        queuedWork: 0,
        replacesQueuedWork: false,
        legacy: true,
      });
    }
    return scheduleReviewSchema.parse(snapshot);
  }
  private available(models: AppModelDescriptor[], model: string, thinking: string) {
    validateScheduleModel(this.store, models, model, thinking);
  }
  async create(
    scheduleId: string,
    deviceId: string,
    input: z.input<typeof scheduleRevisionRequestSchema>,
    reauthorize: () => void = () => {},
  ) {
    const fields = scheduleRevisionRequestSchema.parse(input);
    const hash = scheduleDigest({ scheduleId, deviceId, ownerId: this.store.ownerId, ...fields });
    const previous = () => {
      const row = this.store.db
        .prepare('SELECT * FROM app_schedule_reviews WHERE request_key=?')
        .get(fields.requestKey) as Row | undefined;
      if (!row) return null;
      if (row.payload_hash !== hash)
        throw new AppError(409, 'Schedule review key was used with different content');
      return { ...this.get(row.id, deviceId), replayed: true };
    };
    reauthorize();
    this.device(deviceId);
    const replay = previous();
    if (replay) return replay;
    const schedule = this.store.schedules.get(scheduleId);
    if (schedule.revision !== fields.revision)
      throw new AppError(409, 'Schedule changed. Compare the current definition before reviewing');
    if (schedule.status === 'archived')
      throw new AppError(409, 'Archived schedules cannot be activated');
    const before = this.authority(schedule.fields);
    const models = await this.models();
    return this.store.db
      .transaction(() => {
        reauthorize();
        this.device(deviceId);
        const duplicate = previous();
        if (duplicate) return duplicate;
        const current = this.store.schedules.get(scheduleId);
        if (current.revision !== fields.revision)
          throw new AppError(409, 'Schedule changed while the review was being prepared');
        const authority = this.authority(current.fields);
        if (authority.stamp !== before.stamp)
          throw new AppError(
            409,
            'Executor permissions or intelligence changed. Review them again',
          );
        this.available(models, authority.model, authority.thinking);
        const count = (
          this.store.db.prepare('SELECT count(*) AS n FROM app_schedule_reviews').get() as {
            n: number;
          }
        ).n;
        if (count >= SCHEDULE_LIMITS.reviews)
          throw new AppError(429, 'Schedule review history needs owner review');
        const timestamp = this.clock();
        const preview = scheduleTimingPreview(current.fields.timing, timestamp, 3);
        const row = this.store.schedules.row(scheduleId);
        const queued = this.store.schedules.occurrences.queued(scheduleId);
        const replacesQueuedWork = queued.some(
          (occurrence) => occurrence.authority_stamp !== authority.stamp,
        );
        let plannedNextAt = row.next_at ?? (row.status === 'draft' ? (preview[0] ?? null) : null);
        if (replacesQueuedWork)
          for (const occurrence of queued.filter((item) => item.trigger === 'scheduled'))
            if (!plannedNextAt || occurrence.from_at < plannedNextAt)
              plannedNextAt = occurrence.from_at;
        const due = plannedNextAt
          ? scheduleDueWindow(
              current.fields.timing,
              plannedNextAt,
              timestamp,
              current.fields.catchUp,
              current.fields.graceSeconds,
            )
          : null;
        if (!preview.length && !due && !queued.length)
          throw new AppError(
            409,
            'This one-time date has passed. Choose a future time before reviewing',
          );
        const overdue = due
          ? {
              fromAt: due.fromAt,
              scheduledAt: due.scheduledAt,
              coalesced: due.coalesced,
              skippedEarlier: due.skippedEarlier,
              decision: due.decision,
            }
          : null;
        const { stamp, ...details } = authority;
        const id = crypto.randomUUID();
        const review = scheduleReviewSchema.parse({
          id,
          schedule: current,
          expiresAt: timestamp + SCHEDULE_LIMITS.reviewSeconds * 1000,
          preview,
          overdue,
          plannedNextAt,
          queuedWork: queued.length,
          replacesQueuedWork,
          ...details,
          capabilities: [
            'Scoped saved learning and procedures',
            'Own registered files',
            ...(authority.workspaceGrants.length ? ['Currently granted workspace operations'] : []),
            ...(authority.peerPermissions.length
              ? ['Reviewed peer directions using the bound task brief']
              : []),
            'Local Gmail draft preparation; separate owner approval is required to send',
          ],
          createdAt: new Date(timestamp).toISOString(),
        });
        this.store.db
          .prepare('INSERT INTO app_schedule_reviews VALUES(?,?,?,?,?,?,?,?,?,?,?)')
          .run(
            id,
            fields.requestKey,
            hash,
            scheduleId,
            current.revision,
            deviceId,
            this.store.ownerId,
            stamp,
            JSON.stringify(review),
            review.expiresAt,
            review.createdAt,
          );
        return { ...review, replayed: false };
      })
      .immediate();
  }
  /** Future activation must call this inside its final transaction, with fresh registry metadata. */
  assertCurrent(id: string, deviceId: string, models: AppModelDescriptor[]) {
    const review = this.get(id, deviceId);
    const row = this.row(id);
    if (review.legacy)
      throw new AppError(
        409,
        'This review predates schedule activation. Review the current plan again',
      );
    if (row.expires_at <= this.clock())
      throw new AppError(409, 'Schedule review expired. Review the current plan again');
    const schedule = this.store.schedules.get(row.schedule_id);
    if (schedule.revision !== row.revision || schedule.status === 'archived')
      throw new AppError(409, 'Schedule changed after review');
    if (this.authority(schedule.fields).stamp !== row.authority_stamp)
      throw new AppError(409, 'Executor permissions or intelligence changed after review');
    this.available(models, review.model, review.thinking);
    return { review, authorityStamp: row.authority_stamp };
  }
}
