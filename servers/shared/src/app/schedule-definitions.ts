import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { rejectSavedRuleInput } from './saved-rule-input.js';
import { parseModelName } from '../models/model-selection.js';
import { normalizeScheduleTiming } from '../scheduler/calendar.js';
import { ScheduleOccurrences } from './schedule-occurrences.js';
import { scheduleAuthority } from './schedule-authority.js';
import {
  createScheduleSchema,
  editScheduleSchema,
  schedulePageRequestSchema,
  scheduleRevisionRequestSchema,
  SCHEDULE_LIMITS,
  type ScheduleFields,
} from './schedule-contracts.js';

export type ScheduleStatus =
  'draft' | 'active' | 'paused' | 'needs_review' | 'completed' | 'archived';
export interface ScheduleRow {
  id: string;
  executor_id: string;
  revision: number;
  definition_revision: number;
  status: ScheduleStatus;
  fields_json: string;
  next_at: string | null;
  continued_task_id: string | null;
  approved_stamp: string | null;
  block_reason: string | null;
  created_at: string;
  updated_at: string;
  approval_epoch: number;
}
export const scheduleDigest = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Owner definitions and the final queued-start policy; Pi still owns execution. */
export class ScheduleDefinitions {
  readonly occurrences: ScheduleOccurrences;
  constructor(
    readonly store: AppStore,
    readonly clock: () => number = Date.now,
  ) {
    this.occurrences = new ScheduleOccurrences(store, clock);
  }
  row(id: string): ScheduleRow {
    const row = this.store.db.prepare('SELECT * FROM app_schedules WHERE id=?').get(id) as
      ScheduleRow | undefined;
    if (!row) throw new AppError(404, 'Schedule not found');
    if (this.store.minionDeletions.isDeleted(row.executor_id))
      throw new AppError(410, 'This Minion was deleted and its saved work is no longer available');
    return row;
  }
  get(id: string) {
    const row = this.row(id);
    const task = this.store.db
      .prepare(
        'SELECT task_id,thread_id FROM app_schedule_occurrences WHERE schedule_id=? AND task_id IS NOT NULL ORDER BY rowid DESC LIMIT 1',
      )
      .get(id) as { task_id: string; thread_id: string } | undefined;
    return {
      id: row.id,
      revision: row.revision,
      definitionRevision: row.definition_revision,
      status: row.status,
      fields: JSON.parse(row.fields_json) as ScheduleFields,
      nextAt: row.next_at,
      latestTaskId: task?.task_id ?? null,
      latestThreadId: task?.thread_id ?? null,
      lastOccurrence: this.occurrences.latest(id),
      blockReason: row.block_reason,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  page(input: z.input<typeof schedulePageRequestSchema> = {}) {
    const { agentId, before } = schedulePageRequestSchema.parse(input);
    if (agentId) this.store.agent(agentId);
    const cursor = before
      ? (this.store.db
          .prepare('SELECT rowid,executor_id FROM app_schedules WHERE id=?')
          .get(before) as { rowid: number; executor_id: string } | undefined)
      : undefined;
    if (before && (!cursor || (agentId && cursor.executor_id !== agentId)))
      throw new AppError(400, 'Schedule cursor does not belong to this list');
    const rows = this.store.db
      .prepare(
        `SELECT id FROM app_schedules
      WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_schedules.executor_id) AND (? IS NULL OR executor_id=?) AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?`,
      )
      .all(
        agentId ?? null,
        agentId ?? null,
        cursor?.rowid ?? null,
        cursor?.rowid ?? null,
        SCHEDULE_LIMITS.page + 1,
      ) as { id: string }[];
    return {
      schedules: rows.slice(0, SCHEDULE_LIMITS.page).map(({ id }) => {
        const { fields, lastOccurrence, ...schedule } = this.get(id);
        return {
          ...schedule,
          title: fields.title,
          executorId: fields.executorId,
          excerpt: fields.brief.slice(0, 200),
          lastStatus: lastOccurrence?.status ?? null,
        };
      }),
      nextBefore: rows.length > SCHEDULE_LIMITS.page ? rows[SCHEDULE_LIMITS.page - 1].id : null,
    };
  }
  private fields(input: ScheduleFields): ScheduleFields {
    rejectSavedRuleInput(input.title);
    rejectSavedRuleInput(input.brief);
    const executor = this.store.agent(input.executorId);
    if (executor.status === 'archived')
      throw new AppError(409, 'Restore this identity before saving a schedule for it');
    if (
      executor.role === 'minion' &&
      executor.parentId !== this.store.agents().find((agent) => agent.role === 'companion')!.id
    )
      throw new AppError(403, 'Choose this Companion or one of its Minions');
    if (input.modelPin && parseModelName(input.modelPin).canonical !== input.modelPin)
      throw new AppError(400, 'Choose a canonical configured model');
    if (
      input.modelRoute &&
      parseModelName(input.modelRoute.model).canonical !== input.modelRoute.model
    )
      throw new AppError(400, 'Choose a canonical configured model');
    try {
      return { ...input, timing: normalizeScheduleTiming(input.timing) };
    } catch (error) {
      if (error instanceof RangeError) throw new AppError(400, error.message);
      throw error;
    }
  }
  private count(table: 'app_schedules' | 'app_schedule_revisions' | 'app_schedule_requests') {
    return (this.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  }
  private prior(key: string, payloadHash: string) {
    const row = this.store.db
      .prepare('SELECT * FROM app_schedule_requests WHERE request_key=?')
      .get(key) as
      { payload_hash: string; schedule_id: string; accepted_revision: number } | undefined;
    if (!row) return null;
    if (row.payload_hash !== payloadHash)
      throw new AppError(409, 'Schedule request key was used with different content');
    return {
      schedule: this.get(row.schedule_id),
      replayed: true,
      acceptedRevision: row.accepted_revision,
    };
  }
  private receipt(key: string, payloadHash: string, id: string) {
    const schedule = this.get(id);
    this.store.db
      .prepare(
        'INSERT INTO app_schedule_requests(request_key,payload_hash,schedule_id,accepted_revision) VALUES(?,?,?,?)',
      )
      .run(key, payloadHash, id, schedule.revision);
    this.store.event(
      'schedule.updated',
      { id, revision: schedule.revision, status: schedule.status },
      schedule.fields.executorId,
    );
    return { schedule, replayed: false, acceptedRevision: schedule.revision };
  }
  private capacity() {
    if (this.count('app_schedule_requests') >= SCHEDULE_LIMITS.requests)
      throw new AppError(429, 'Schedule receipt history needs owner review');
    if (this.count('app_schedule_revisions') >= SCHEDULE_LIMITS.revisions)
      throw new AppError(429, 'Schedule definition history needs owner review');
  }
  create(input: z.input<typeof createScheduleSchema>, reauthorize: () => void = () => {}) {
    const request = createScheduleSchema.parse(input);
    // Hash the parsed request, not current permissions: a saved receipt still recovers after revocation.
    const hash = scheduleDigest({ kind: 'create', ...request });
    return this.store.db
      .transaction(() => {
        reauthorize();
        const prior = this.prior(request.requestKey, hash);
        if (prior) return prior;
        this.capacity();
        if (this.count('app_schedules') >= SCHEDULE_LIMITS.definitions)
          throw new AppError(429, 'Schedule record limit reached');
        const fields = this.fields(request.fields);
        const id = crypto.randomUUID();
        const at = new Date(this.clock()).toISOString();
        const json = JSON.stringify(fields);
        this.store.db
          .prepare(
            `INSERT INTO app_schedules(id,executor_id,revision,definition_revision,status,fields_json,created_at,updated_at)
        VALUES(?,?,1,1,'draft',?,?,?)`,
          )
          .run(id, fields.executorId, json, at, at);
        this.store.db
          .prepare('INSERT INTO app_schedule_revisions VALUES(?,1,?,?)')
          .run(id, json, at);
        return this.receipt(request.requestKey, hash, id);
      })
      .immediate();
  }
  edit(id: string, input: z.input<typeof editScheduleSchema>, reauthorize: () => void = () => {}) {
    const request = editScheduleSchema.parse(input);
    const hash = scheduleDigest({ kind: 'edit', id, ...request });
    return this.store.db
      .transaction(() => {
        reauthorize();
        const prior = this.prior(request.requestKey, hash);
        if (prior) return prior;
        const row = this.row(id);
        if (row.revision !== request.revision)
          throw new AppError(409, 'Schedule changed. Compare the saved revision before editing');
        if (row.status === 'archived')
          throw new AppError(409, 'Archived schedules retain their history. Create a new draft');
        this.capacity();
        const fields = this.fields(request.fields);
        const json = JSON.stringify(fields);
        const at = new Date(this.clock()).toISOString();
        this.occurrences.cancelQueued(
          id,
          'Schedule was edited before this occurrence started. Review and activate the new definition.',
        );
        this.store.db
          .prepare(
            `UPDATE app_schedules SET executor_id=?,fields_json=?,revision=revision+1,definition_revision=definition_revision+1,
        status='draft',next_at=NULL,continued_task_id=NULL,approved_stamp=NULL,block_reason=NULL,updated_at=? WHERE id=?`,
          )
          .run(fields.executorId, json, at, id);
        this.store.db
          .prepare('INSERT INTO app_schedule_revisions VALUES(?,?,?,?)')
          .run(id, row.definition_revision + 1, json, at);
        return this.receipt(request.requestKey, hash, id);
      })
      .immediate();
  }
  archiveDraft(
    id: string,
    input: z.input<typeof scheduleRevisionRequestSchema>,
    reauthorize: () => void = () => {},
  ) {
    const request = scheduleRevisionRequestSchema.parse(input);
    const hash = scheduleDigest({ kind: 'archive-draft', id, ...request });
    return this.store.db
      .transaction(() => {
        reauthorize();
        const prior = this.prior(request.requestKey, hash);
        if (prior) return prior;
        const row = this.row(id);
        if (row.revision !== request.revision)
          throw new AppError(409, 'Schedule changed. Review it before archiving');
        if (row.status !== 'draft')
          throw new AppError(409, 'Only an inactive draft can be archived here');
        if (this.count('app_schedule_requests') >= SCHEDULE_LIMITS.requests)
          throw new AppError(429, 'Schedule receipt history needs owner review');
        this.store.db
          .prepare(
            "UPDATE app_schedules SET status='archived',revision=revision+1,approved_stamp=NULL,updated_at=? WHERE id=?",
          )
          .run(new Date(this.clock()).toISOString(), id);
        return this.receipt(request.requestKey, hash, id);
      })
      .immediate();
  }
  /** Called inside AppWorkClaims.claim's immediate transaction, including competing workers. */
  mayStart(runId: string) {
    const occurrence = this.occurrences.forRun(runId);
    if (!occurrence) return true;
    const row = this.row(occurrence.schedule_id);
    if (row.status === 'archived' || row.definition_revision !== occurrence.definition_revision) {
      this.store.transition(runId, 'cancelled', {
        error: 'This schedule occurrence was superseded before it started',
      });
      return false;
    }
    if (
      row.status === 'draft' ||
      row.status === 'needs_review' ||
      (occurrence.trigger === 'scheduled' && row.status !== 'active')
    )
      return false;
    if (this.store.agent(row.executor_id).status !== 'active') return false;
    try {
      if (
        scheduleAuthority(this.store, JSON.parse(row.fields_json)).stamp === row.approved_stamp &&
        row.approved_stamp === occurrence.authority_stamp
      )
        return true;
    } catch {
      /* Changed policy is held for owner review; no model or action is repeated. */
    }
    this.needsReview(
      row.id,
      'Executor permissions or intelligence changed before queued work started',
    );
    return false;
  }
  needsReview(id: string, reason: string) {
    const row = this.row(id);
    if (row.status === 'archived' || row.status === 'draft' || row.status === 'needs_review')
      return;
    this.store.db
      .prepare(
        "UPDATE app_schedules SET status='needs_review',revision=revision+1,block_reason=?,updated_at=? WHERE id=?",
      )
      .run(reason, new Date(this.clock()).toISOString(), id);
    this.store.event('schedule.updated', { id, status: 'needs_review' }, row.executor_id);
  }
}
