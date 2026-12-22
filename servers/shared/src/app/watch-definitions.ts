import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { rejectSavedRuleInput } from './saved-rule-input.js';
import { parseModelName } from '../models/model-selection.js';
import {
  WATCH_LIMITS,
  createWatchSchema,
  editWatchSchema,
  watchPageRequestSchema,
  watchHistorySchema,
  watchObservationsSchema,
  type WatchFields,
} from './watch-contracts.js';

export const watchDigest = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
export interface WatchRow {
  id: string;
  executor_id: string;
  revision: number;
  definition_revision: number;
  status: 'draft' | 'active' | 'paused' | 'needs_review' | 'gap' | 'archived';
  fields_json: string;
  approved_stamp: string | null;
  account_revision: string | null;
  epoch: number;
  cursor_json: string | null;
  next_at: string | null;
  last_checked_at: string | null;
  baseline_at: string | null;
  gap_since: string | null;
  poll_at: string | null;
  failures: number;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

/** Definitions, receipts and read observations are app state; they are never a second Pi runtime. */
export class WatchDefinitions {
  constructor(
    readonly store: AppStore,
    readonly clock: () => number = Date.now,
  ) {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS app_watches(id TEXT PRIMARY KEY,executor_id TEXT NOT NULL REFERENCES app_agents(id),revision INTEGER NOT NULL,definition_revision INTEGER NOT NULL,status TEXT NOT NULL,
      fields_json TEXT NOT NULL,approved_stamp TEXT,account_revision TEXT,epoch INTEGER NOT NULL DEFAULT 0,cursor_json TEXT,next_at TEXT,last_checked_at TEXT,baseline_at TEXT,poll_at TEXT,gap_since TEXT,
      failures INTEGER NOT NULL DEFAULT 0,reason TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS watch_due ON app_watches(status,next_at);
    CREATE TABLE IF NOT EXISTS app_watch_revisions(watch_id TEXT NOT NULL REFERENCES app_watches(id),revision INTEGER NOT NULL,fields_json TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(watch_id,revision));
    CREATE TABLE IF NOT EXISTS app_watch_requests(request_key TEXT PRIMARY KEY,device_id TEXT NOT NULL REFERENCES app_devices(id),payload_hash TEXT NOT NULL,watch_id TEXT NOT NULL REFERENCES app_watches(id),accepted_revision INTEGER NOT NULL,review_id TEXT REFERENCES app_watch_reviews(id));
    CREATE TABLE IF NOT EXISTS app_watch_reviews(id TEXT PRIMARY KEY,request_key TEXT NOT NULL UNIQUE,device_id TEXT NOT NULL REFERENCES app_devices(id),payload_hash TEXT NOT NULL,watch_id TEXT NOT NULL REFERENCES app_watches(id),revision INTEGER NOT NULL,authority_stamp TEXT NOT NULL,snapshot_json TEXT NOT NULL,expires_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS app_watch_approvals(watch_id TEXT NOT NULL REFERENCES app_watches(id),epoch INTEGER NOT NULL,review_id TEXT NOT NULL REFERENCES app_watch_reviews(id),authority_stamp TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(watch_id,epoch));
    CREATE TABLE IF NOT EXISTS app_watch_candidates(id TEXT PRIMARY KEY,watch_id TEXT NOT NULL REFERENCES app_watches(id),message_id TEXT NOT NULL,thread_id TEXT NOT NULL,definition_revision INTEGER NOT NULL,status TEXT NOT NULL,observation_json TEXT,created_at TEXT NOT NULL,observed_at TEXT,intake_epoch INTEGER NOT NULL,observed_epoch INTEGER,UNIQUE(watch_id,message_id),FOREIGN KEY(watch_id,intake_epoch) REFERENCES app_watch_approvals(watch_id,epoch),FOREIGN KEY(watch_id,observed_epoch) REFERENCES app_watch_approvals(watch_id,epoch));
    CREATE INDEX IF NOT EXISTS watch_pending ON app_watch_candidates(watch_id,status);
    CREATE TABLE IF NOT EXISTS app_watch_receipts(id TEXT PRIMARY KEY,watch_id TEXT NOT NULL REFERENCES app_watches(id),definition_revision INTEGER NOT NULL,kind TEXT NOT NULL,candidate_id TEXT,count INTEGER NOT NULL,reason TEXT,created_at TEXT NOT NULL,approval_epoch INTEGER NOT NULL,FOREIGN KEY(watch_id,approval_epoch) REFERENCES app_watch_approvals(watch_id,epoch));
    CREATE TABLE IF NOT EXISTS app_watch_pages(watch_id TEXT NOT NULL REFERENCES app_watches(id),epoch INTEGER NOT NULL,cursor_hash TEXT NOT NULL,PRIMARY KEY(watch_id,epoch,cursor_hash));
    CREATE TABLE IF NOT EXISTS app_watch_lease(singleton INTEGER PRIMARY KEY CHECK(singleton=1),holder TEXT,fence INTEGER NOT NULL,expires_at INTEGER NOT NULL,next_allowed_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS app_watch_accounts(account TEXT PRIMARY KEY,not_before INTEGER NOT NULL);
    INSERT OR IGNORE INTO app_watch_lease VALUES(1,NULL,0,0,0);
  `);
  }
  row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_watches WHERE id=?').get(id) as
      WatchRow | undefined;
    if (!row) throw new AppError(404, 'Watch not found');
    if (this.store.minionDeletions.isDeleted(row.executor_id))
      throw new AppError(410, 'This Minion was deleted and its saved work is no longer available');
    return row;
  }
  fields(row: WatchRow) {
    return JSON.parse(row.fields_json) as WatchFields;
  }
  device(id: string) {
    const device = this.store.device(id);
    if (device.status !== 'active' || device.expiresAt <= this.clock())
      throw new AppError(401, 'This phone no longer has access');
  }
  count(
    table:
      | 'app_watches'
      | 'app_watch_revisions'
      | 'app_watch_requests'
      | 'app_watch_reviews'
      | 'app_watch_candidates'
      | 'app_watch_receipts'
      | 'app_watch_pages',
  ) {
    return (this.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;
  }
  get(id: string) {
    const row = this.row(id);
    const pending = (
      this.store.db
        .prepare(
          "SELECT count(*) AS n FROM app_watch_candidates WHERE watch_id=? AND status='pending'",
        )
        .get(id) as { n: number }
    ).n;
    const observed = (
      this.store.db
        .prepare(
          "SELECT count(*) AS n FROM app_watch_candidates WHERE watch_id=? AND status='recorded'",
        )
        .get(id) as { n: number }
    ).n;
    const fields = this.fields(row),
      backoff =
        (
          this.store.db
            .prepare('SELECT not_before FROM app_watch_accounts WHERE account=?')
            .get(fields.source.account) as { not_before: number } | undefined
        )?.not_before ?? 0;
    const deferred = row.status === 'active' && backoff > this.clock();
    const nextAt =
      row.next_at && deferred
        ? new Date(Math.max(Date.parse(row.next_at), backoff)).toISOString()
        : row.next_at;
    const approval = row.approved_stamp
      ? (this.store.db
          .prepare('SELECT review_id FROM app_watch_approvals WHERE watch_id=? AND epoch=?')
          .get(id, row.epoch) as { review_id: string } | undefined)
      : undefined;
    return {
      id,
      revision: row.revision,
      definitionRevision: row.definition_revision,
      status: row.status,
      fields,
      approvalEpoch: row.epoch,
      approvedReviewId: approval?.review_id ?? null,
      phase:
        row.status === 'gap'
          ? ('gap' as const)
          : row.status !== 'active'
            ? ('inactive' as const)
            : row.cursor_json
              ? ('watching' as const)
              : ('awaiting-baseline' as const),
      nextAt,
      lastCheckedAt: row.last_checked_at,
      baselineAt: row.baseline_at,
      gapSince: row.gap_since,
      pending,
      observed,
      reason: row.reason ?? (deferred ? 'Waiting for this account’s rate-limit backoff' : null),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  page(raw: z.input<typeof watchPageRequestSchema> = {}) {
    const { agentId, before } = watchPageRequestSchema.parse(raw);
    if (agentId) this.store.agent(agentId);
    const cursor = before
      ? (this.store.db
          .prepare('SELECT rowid AS n,executor_id FROM app_watches WHERE id=?')
          .get(before) as { n: number; executor_id: string } | undefined)
      : undefined;
    if (before && (!cursor || (agentId && agentId !== cursor.executor_id)))
      throw new AppError(400, 'Watch cursor belongs to a different list');
    const rows = this.store.db
      .prepare(
        'SELECT id FROM app_watches WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_watches.executor_id) AND (? IS NULL OR executor_id=?) AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?',
      )
      .all(
        agentId ?? null,
        agentId ?? null,
        cursor?.n ?? null,
        cursor?.n ?? null,
        WATCH_LIMITS.page + 1,
      ) as { id: string }[];
    return {
      watches: rows.slice(0, WATCH_LIMITS.page).map((row) => this.get(row.id)),
      nextBefore: rows.length > WATCH_LIMITS.page ? rows[WATCH_LIMITS.page - 1].id : null,
    };
  }
  authority(fields: WatchFields, accountRevision: string) {
    const agent = this.store.agent(fields.executorId),
      main = this.store.agents().find((agent) => agent.role === 'companion')!;
    if (agent.status !== 'active' || main.status !== 'active')
      throw new AppError(409, 'Resume the executor and Companion before watching');
    if (agent.id !== main.id && agent.parentId !== main.id)
      throw new AppError(403, 'Choose this Companion or one of its Minions');
    return watchDigest({
      fields,
      accountRevision,
      executorId: agent.id,
      parentId: agent.parentId,
      returnAgentId: main.id,
      ...(fields.analysis ? { analysisPolicy: this.store.modelPolicies.get(agent.id) } : {}),
    });
  }
  prior(deviceId: string, key: string, hash: string) {
    this.device(deviceId);
    const row = this.store.db
      .prepare('SELECT * FROM app_watch_requests WHERE request_key=?')
      .get(key) as
      | {
          device_id: string;
          payload_hash: string;
          watch_id: string;
          accepted_revision: number;
          review_id: string | null;
        }
      | undefined;
    if (!row) return null;
    if (row.device_id !== deviceId || row.payload_hash !== hash)
      throw new AppError(409, 'This watch request key belongs to a different exact change');
    return {
      watch: this.get(row.watch_id),
      acceptedRevision: row.accepted_revision,
      reviewId: row.review_id,
      replayed: true,
    };
  }
  hasControlCapacity() {
    return this.count('app_watch_requests') < WATCH_LIMITS.requests;
  }
  capacity(terminal = false) {
    if (
      this.count('app_watch_requests') >=
      WATCH_LIMITS.requests + (terminal ? WATCH_LIMITS.terminalRequests : 0)
    )
      throw new AppError(429, 'Watch control history needs owner review');
  }
  accepted(
    deviceId: string,
    key: string,
    hash: string,
    id: string,
    reviewId: string | null = null,
  ) {
    this.store.db
      .prepare('INSERT INTO app_watch_requests VALUES(?,?,?,?,?,?)')
      .run(key, deviceId, hash, id, this.row(id).revision, reviewId);
    this.event(id);
    return {
      watch: this.get(id),
      acceptedRevision: this.row(id).revision,
      reviewId,
      replayed: false,
    };
  }
  event(id: string) {
    const row = this.row(id);
    this.store.event(
      'watch.updated',
      { id, revision: row.revision, status: row.status },
      row.executor_id,
    );
  }
  private validate(fields: WatchFields) {
    rejectSavedRuleInput(fields.title);
    rejectSavedRuleInput(fields.source.subjectContains);
    const agent = this.store.agent(fields.executorId);
    const main = this.store.agents().find((agent) => agent.role === 'companion')!;
    if (fields.analysis) {
      rejectSavedRuleInput(fields.analysis.brief);
      if (parseModelName(fields.analysis.model).canonical !== fields.analysis.model)
        throw new AppError(400, 'Choose a canonical configured model for watch analysis');
    }
    if (agent.status === 'archived' || (agent.id !== main.id && agent.parentId !== main.id))
      throw new AppError(409, 'Choose this Companion or one of its retained Minions');
    return fields;
  }
  create(deviceId: string, raw: z.input<typeof createWatchSchema>) {
    const input = createWatchSchema.parse(raw),
      hash = watchDigest({ kind: 'create', input });
    return this.store.db
      .transaction(() => {
        const prior = this.prior(deviceId, input.requestKey, hash);
        if (prior) return prior;
        const watch = this.createInactive(input.fields);
        return this.accepted(deviceId, input.requestKey, hash, watch.id);
      })
      .immediate();
  }
  /** Internal canonical insert; caller owns its transaction and device or native-run receipt. Never activates. */
  createInactive(input: WatchFields) {
    this.capacity();
    if (
      this.count('app_watches') >= WATCH_LIMITS.definitions ||
      this.count('app_watch_revisions') >= WATCH_LIMITS.revisions
    )
      throw new AppError(429, 'Retained watch definitions need owner review');
    const fields = this.validate(input),
      at = new Date(this.clock()).toISOString(),
      id = crypto.randomUUID();
    this.store.db
      .prepare(
        "INSERT INTO app_watches(id,executor_id,revision,definition_revision,status,fields_json,created_at,updated_at) VALUES(?,?,1,1,'draft',?,?,?)",
      )
      .run(id, fields.executorId, JSON.stringify(fields), at, at);
    this.store.db
      .prepare('INSERT INTO app_watch_revisions VALUES(?,1,?,?)')
      .run(id, JSON.stringify(fields), at);
    return this.get(id);
  }
  withhold(id: string) {
    this.store.db
      .prepare(
        "UPDATE app_watch_candidates SET status='withheld' WHERE watch_id=? AND status='pending'",
      )
      .run(id);
    this.store.watchAnalysis.withholdUnadmitted(
      id,
      'The source rule was replaced, revoked, archived or explicitly rebaselined',
    );
    this.store.watchAnalysis.cancelQueued(
      id,
      'The source rule was replaced, revoked, archived or explicitly rebaselined',
    );
  }
  hold(id: string, reason: string) {
    return this.store.db
      .transaction(() => {
        const row = this.row(id);
        if (row.status !== 'active') return;
        this.store.db
          .prepare(
            "UPDATE app_watches SET status='needs_review',revision=revision+1,next_at=NULL,reason=?,updated_at=? WHERE id=?",
          )
          .run(reason, new Date(this.clock()).toISOString(), id);
        this.event(id);
      })
      .immediate();
  }
  /** Same-source proposals update a canonical check rather than starting another reader. */
  matching(fields: WatchFields) {
    const identity = (value: WatchFields) =>
      watchDigest({
        executorId: value.executorId,
        account: value.source.account,
        labelId: value.source.labelId,
        sender: value.source.sender ?? null,
        subjectContains: value.source.subjectContains ?? '',
      });
    const key = identity(fields);
    return (
      this.store.db
        .prepare(
          "SELECT id FROM app_watches WHERE executor_id=? AND status!='archived' ORDER BY rowid DESC",
        )
        .all(fields.executorId) as { id: string }[]
    )
      .map((row) => this.get(row.id))
      .filter((rule) => identity(rule.fields) === key);
  }
  /** Canonical edit; caller owns the transaction and an authenticated device or live owner-run receipt. */
  editInactive(id: string, revision: number, input: WatchFields) {
    const row = this.row(id);
    this.capacity();
    if (row.status === 'archived')
      throw new AppError(
        409,
        'This check is archived and cannot be edited. Prepare a new inactive check for review; the archived check stays unchanged.',
      );
    if (row.revision !== revision)
      throw new AppError(409, 'Check changed. Inspect its current definition before editing');
    if (this.count('app_watch_revisions') >= WATCH_LIMITS.revisions)
      throw new AppError(429, 'Retained watch revisions need owner review');
    const fields = this.validate(input),
      at = new Date(this.clock()).toISOString();
    if (this.matching(fields).some((other) => other.id !== id && other.status !== 'paused'))
      throw new AppError(
        409,
        'Another check already monitors this source for this executor. Update that existing check instead',
      );
    this.withhold(id);
    this.store.db
      .prepare(
        "UPDATE app_watches SET executor_id=?,fields_json=?,revision=revision+1,definition_revision=definition_revision+1,status='draft',approved_stamp=NULL,account_revision=NULL,cursor_json=NULL,next_at=NULL,baseline_at=NULL,poll_at=NULL,failures=0,reason=NULL,updated_at=? WHERE id=?",
      )
      .run(fields.executorId, JSON.stringify(fields), at, id);
    this.store.db
      .prepare('INSERT INTO app_watch_revisions VALUES(?,?,?,?)')
      .run(id, row.definition_revision + 1, JSON.stringify(fields), at);
    return this.get(id);
  }
  edit(id: string, deviceId: string, raw: z.input<typeof editWatchSchema>) {
    const input = editWatchSchema.parse(raw),
      hash = watchDigest({ kind: 'edit', id, input });
    return this.store.db
      .transaction(() => {
        const prior = this.prior(deviceId, input.requestKey, hash);
        if (prior) return prior;
        this.editInactive(id, input.revision, input.fields);
        return this.accepted(deviceId, input.requestKey, hash, id);
      })
      .immediate();
  }

  receipt(
    id: string,
    kind: 'baseline' | 'history' | 'observation' | 'retry' | 'gap' | 'hold' | 'rebaseline',
    candidateId: string | null = null,
    count = 0,
    reason: string | null = null,
    epoch?: number,
  ) {
    if (this.count('app_watch_receipts') >= WATCH_LIMITS.receipts)
      throw new AppError(429, 'Watch source history is full; saved progress is retained');
    const row = this.row(id);
    this.store.db
      .prepare('INSERT INTO app_watch_receipts VALUES(?,?,?,?,?,?,?,?,?)')
      .run(
        crypto.randomUUID(),
        id,
        row.definition_revision,
        kind,
        candidateId,
        count,
        reason,
        new Date(this.clock()).toISOString(),
        epoch ?? row.epoch,
      );
  }
  history(id: string, before?: string) {
    this.row(id);
    const cursor = before
      ? (this.store.db
          .prepare('SELECT rowid AS n FROM app_watch_receipts WHERE watch_id=? AND id=?')
          .get(id, before) as { n: number } | undefined)
      : undefined;
    if (before && !cursor)
      throw new AppError(400, 'Source receipt cursor belongs to a different watch');
    const rows = this.store.db
      .prepare(
        'SELECT r.id,r.watch_id AS watchId,r.definition_revision AS definitionRevision,r.kind,r.candidate_id AS candidateId,r.count,r.reason,r.created_at AS createdAt,r.approval_epoch AS approvalEpoch,a.review_id AS reviewId FROM app_watch_receipts r JOIN app_watch_approvals a ON a.watch_id=r.watch_id AND a.epoch=r.approval_epoch WHERE r.watch_id=? AND (? IS NULL OR r.rowid<?) ORDER BY r.rowid DESC LIMIT ?',
      )
      .all(id, cursor?.n ?? null, cursor?.n ?? null, WATCH_LIMITS.page + 1) as { id: string }[];
    return watchHistorySchema.parse({
      receipts: rows.slice(0, WATCH_LIMITS.page),
      nextBefore: rows.length > WATCH_LIMITS.page ? rows[WATCH_LIMITS.page - 1].id : null,
    });
  }
  observations(id: string, before?: string) {
    this.row(id);
    const cursor = before
      ? (this.store.db
          .prepare('SELECT rowid AS n FROM app_watch_candidates WHERE watch_id=? AND id=?')
          .get(id, before) as { n: number } | undefined)
      : undefined;
    if (before && !cursor)
      throw new AppError(400, 'Observation cursor belongs to a different watch');
    const rows = this.store.db
      .prepare(
        'SELECT c.*,a.review_id AS intake_review_id,b.review_id AS observed_review_id FROM app_watch_candidates c JOIN app_watch_approvals a ON a.watch_id=c.watch_id AND a.epoch=c.intake_epoch LEFT JOIN app_watch_approvals b ON b.watch_id=c.watch_id AND b.epoch=c.observed_epoch WHERE c.watch_id=? AND (? IS NULL OR c.rowid<?) ORDER BY c.rowid DESC LIMIT ?',
      )
      .all(id, cursor?.n ?? null, cursor?.n ?? null, WATCH_LIMITS.page + 1) as {
      id: string;
      message_id: string;
      definition_revision: number;
      status: string;
      observation_json: string | null;
      created_at: string;
      observed_at: string | null;
      intake_epoch: number;
      observed_epoch: number | null;
      intake_review_id: string;
      observed_review_id: string | null;
    }[];
    return watchObservationsSchema.parse({
      observations: rows.slice(0, WATCH_LIMITS.page).map((row) => ({
        candidateId: row.message_id,
        definitionRevision: row.definition_revision,
        intakeEpoch: row.intake_epoch,
        intakeReviewId: row.intake_review_id,
        observedEpoch: row.observed_epoch,
        observedReviewId: row.observed_review_id,
        status: row.status,
        observation: row.observation_json ? JSON.parse(row.observation_json) : null,
        createdAt: row.created_at,
        observedAt: row.observed_at,
      })),
      nextBefore: rows.length > WATCH_LIMITS.page ? rows[WATCH_LIMITS.page - 1].id : null,
    });
  }
}
