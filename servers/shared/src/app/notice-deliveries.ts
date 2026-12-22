import crypto from 'node:crypto';
import { requireBackendGeneration } from '../operations/backend-state-compatibility.js';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { attentionAvailableSql } from './attention.js';
import { NOTICE_LIMITS, type NotificationFields } from './notification-policy-contracts.js';
import { noticeDueAt, eligibleNow, afterQuiet } from './notification-time.js';
import { resolveNoticeBatchPreview } from './notice-preview.js';

type Category = 'routine' | 'needs-input';
interface Batch {
  id: string;
  route_revision: number;
  device_id: string;
  policy_revision: number;
  category: Category;
  mode: 'immediate' | 'digest';
  count: number;
  first_seq: number;
  last_seq: number;
  latest_source_at: string;
  created_at: string;
  state: 'ready' | 'suppressed' | 'retired' | 'obsolete';
  outcome: 'posted' | 'uncertain' | 'seen' | null;
  outcome_at: string | null;
}
interface Route {
  revision: number;
  deviceId: string | null;
  enabled: boolean;
  startAfter: number;
}
interface Stats {
  n: number;
  first: number | null;
  last: number | null;
  oldest: string | null;
  latest: string | null;
}

/** Delivery membership is independent of execution and a linear source cursor. An urgent source can
 * bypass a deferred routine item without acknowledging or losing that earlier item. */
export class NoticeDeliveries {
  constructor(
    private readonly store: AppStore,
    private readonly clock: () => number = Date.now,
  ) {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS app_notice_routes(revision INTEGER PRIMARY KEY,device_id TEXT NOT NULL REFERENCES app_devices(id),baseline_after INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS app_notice_batches(id TEXT PRIMARY KEY,route_revision INTEGER NOT NULL,device_id TEXT NOT NULL REFERENCES app_devices(id),policy_revision INTEGER NOT NULL,category TEXT NOT NULL,mode TEXT NOT NULL,count INTEGER NOT NULL,first_seq INTEGER NOT NULL,last_seq INTEGER NOT NULL,latest_source_at TEXT NOT NULL,created_at TEXT NOT NULL,state TEXT NOT NULL,outcome TEXT,outcome_at TEXT);
    CREATE INDEX IF NOT EXISTS notice_ready ON app_notice_batches(route_revision,state,outcome,category);
    CREATE TABLE IF NOT EXISTS app_notice_items(batch_id TEXT NOT NULL REFERENCES app_notice_batches(id),route_revision INTEGER NOT NULL,attention_seq INTEGER NOT NULL REFERENCES app_attention(seq),PRIMARY KEY(route_revision,attention_seq));
    CREATE INDEX IF NOT EXISTS notice_items_batch ON app_notice_items(batch_id,attention_seq);
  `);
  }
  private active(deviceId: string) {
    if (this.store.device(deviceId).status !== 'active')
      throw new AppError(403, 'This phone no longer has notification access');
  }
  private route(deviceId: string) {
    return this.store.attention.route(deviceId);
  }
  private floor(route: Route) {
    return (
      (
        this.store.db
          .prepare('SELECT baseline_after FROM app_notice_routes WHERE revision=?')
          .get(route.revision) as { baseline_after: number } | undefined
      )?.baseline_after ?? route.startAfter
    );
  }
  private predicate(available = true) {
    return `a.seq>@floor AND a.category=@category AND NOT EXISTS(SELECT 1 FROM app_notice_items i WHERE i.route_revision=@route AND i.attention_seq=a.seq)${available ? ` AND (${attentionAvailableSql('a', this.clock())})` : ''}`;
  }
  private args(route: Route, category: Category) {
    return { floor: this.floor(route), route: route.revision, category };
  }
  private stats(where: string, args: object) {
    return this.store.db
      .prepare(
        `SELECT count(*) AS n,min(a.seq) AS first,max(a.seq) AS last,min(a.created_at) AS oldest,max(a.created_at) AS latest FROM app_attention a WHERE ${where}`,
      )
      .get(args) as Stats;
  }
  private batch(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_notice_batches WHERE id=?').get(id) as
      Batch | undefined;
    if (!row) throw new AppError(404, 'Saved alert group was not found');
    return row;
  }
  private compatible(row: Batch, sourceVersion?: 2 | 3) {
    if (row.outcome === 'seen' && sourceVersion !== 3)
      throw new AppError(
        409,
        'Update Furby to inspect alerts read in the conversation. Saved sources are retained.',
        'notification_client_update',
      );
    if (
      sourceVersion !== 2 &&
      sourceVersion !== 3 &&
      this.store.db
        .prepare(
          "SELECT 1 FROM app_notice_items i JOIN app_attention a ON a.seq=i.attention_seq WHERE i.batch_id=? AND a.kind='watch' LIMIT 1",
        )
        .get(row.id)
    )
      throw new AppError(
        409,
        'Update Furby to receive source-check alerts. Saved sources and pending alerts are retained.',
        'notification_client_update',
      );
  }
  private create(
    route: Route,
    fields: NotificationFields,
    category: Category,
    state: 'ready' | 'suppressed',
    where: string,
    args: object,
  ) {
    const stats = this.stats(where, args);
    if (!stats.n) return null;
    if (
      (this.store.db.prepare('SELECT count(*) AS n FROM app_notice_batches').get() as { n: number })
        .n >= NOTICE_LIMITS.batches
    )
      throw new AppError(
        429,
        'Alert delivery history is full. Saved work stays available in Activity',
      );
    if (
      (this.store.db.prepare('SELECT count(*) AS n FROM app_notice_items').get() as { n: number })
        .n +
        stats.n >
      NOTICE_LIMITS.memberships
    )
      throw new AppError(
        429,
        'Alert reference history is full. Saved work stays available in Activity',
      );
    const id = crypto.randomUUID(),
      policy = this.store.notificationPolicy.get();
    this.store.db
      .prepare('INSERT INTO app_notice_batches VALUES(?,?,?,?,?,?,?,?,?,?,?,?,NULL,NULL)')
      .run(
        id,
        route.revision,
        route.deviceId,
        policy.revision,
        category,
        category === 'routine' && fields.routine === 'digest' ? 'digest' : 'immediate',
        stats.n,
        stats.first,
        stats.last,
        stats.latest,
        new Date(this.clock()).toISOString(),
        state,
      );
    this.store.db
      .prepare(
        `INSERT INTO app_notice_items SELECT @id,@route,a.seq FROM app_attention a WHERE ${where}`,
      )
      .run({ ...args, id });
    return this.batch(id);
  }
  pending() {
    const count = (category: Category) =>
      (
        this.store.db
          .prepare(
            `SELECT count(DISTINCT a.seq) AS n FROM app_attention a JOIN app_attention_subscriptions s ON a.seq>COALESCE((SELECT baseline_after FROM app_notice_routes WHERE revision=s.revision),s.start_after) JOIN app_devices d ON d.id=s.device_id WHERE s.enabled=1 AND d.status='active' AND d.expires_at>@now AND a.category=@category AND (${attentionAvailableSql('a', this.clock())}) AND NOT EXISTS(SELECT 1 FROM app_notice_items i JOIN app_notice_batches b ON b.id=i.batch_id WHERE i.route_revision=s.revision AND i.attention_seq=a.seq AND (b.outcome IS NOT NULL OR b.state!='ready'))`,
          )
          .get({ category, now: Date.now() }) as { n: number }
      ).n;
    const fields = this.store.notificationPolicy.get().fields;
    return {
      routine: fields.routine === 'off' ? 0 : count('routine'),
      needsInput: fields.needsInput ? count('needs-input') : 0,
    };
  }
  /** Called inside a policy transaction, including before re-enabling a previously muted category. */
  suppress(fields: NotificationFields) {
    for (const route of this.store.attention.enabledRoutes())
      for (const category of ['needs-input', 'routine'] as const) {
        if (category === 'routine' ? fields.routine !== 'off' : fields.needsInput) continue;
        this.store.db
          .prepare(
            "UPDATE app_notice_batches SET state='suppressed' WHERE route_revision=? AND category=? AND state='ready' AND outcome IS NULL",
          )
          .run(route.revision, category);
        this.create(
          route,
          fields,
          category,
          'suppressed',
          this.predicate(false),
          this.args(route, category),
        );
      }
  }
  private due(fields: NotificationFields, category: Category, createdAt: string, now: number) {
    const first = noticeDueAt(fields, category, Date.parse(createdAt));
    return first === null
      ? null
      : Math.max(first, eligibleNow(fields, category, now) ? now : afterQuiet(fields, now));
  }
  private projection(row: Batch) {
    const policy = this.store.notificationPolicy.get();
    const stats = this.store.db
      .prepare(
        `SELECT count(*) AS n,count(DISTINCT a.agent_id) AS identities,min(a.agent_id) AS agent FROM app_notice_items i JOIN app_attention a ON a.seq=i.attention_seq WHERE i.batch_id=? AND (${attentionAvailableSql('a', this.clock())})`,
      )
      .get(row.id) as { n: number; identities: number; agent: string | null };
    const main = this.store.agents().find((agent) => agent.role === 'companion')!;
    const display =
      policy.fields.attribution === 'source' && stats.identities === 1 && stats.agent
        ? this.store.agent(stats.agent)
        : main;
    return {
      id: row.id,
      routeRevision: row.route_revision,
      policyRevision: row.policy_revision,
      category: row.category,
      mode: row.mode,
      count: row.count,
      availableCount: stats.n,
      firstSeq: row.first_seq,
      lastSeq: row.last_seq,
      createdAt: row.created_at,
      state: row.state,
      outcome: row.outcome,
      outcomeAt: row.outcome_at,
      displayAgentId: display.id,
      displayName: display.name.replace(/[\x00-\x1f]/gu, ' '),
      showNames: policy.fields.showNames,
    };
  }
  next(
    deviceId: string,
    input: { routeRevision: number; legacyAfter: number; sourceVersion?: 2 | 3 },
  ) {
    return this.store.db
      .transaction(() => {
        this.active(deviceId);
        const route = this.route(deviceId);
        if (!route.enabled || route.deviceId !== deviceId || route.revision !== input.routeRevision)
          throw new AppError(
            409,
            'Background notification settings changed for this device',
            'notification_route_changed',
          );
        if (input.legacyAfter > this.store.attention.cursor())
          throw new AppError(400, 'Notification cursor is ahead of this installation');
        this.store.db
          .prepare('INSERT OR IGNORE INTO app_notice_routes VALUES(?,?,?)')
          .run(route.revision, deviceId, Math.max(route.startAfter, input.legacyAfter));
        this.store.db
          .prepare(
            "UPDATE app_notice_batches SET state='retired' WHERE device_id=? AND route_revision!=? AND state='ready' AND outcome IS NULL",
          )
          .run(deviceId, route.revision);
        const policy = this.store.notificationPolicy.get(),
          now = this.clock();
        this.suppress(policy.fields);
        let next: number | null = null;
        const hold = (at: number | null) => {
          if (at !== null && at > now) next = next === null ? at : Math.min(next, at);
        };
        for (const category of ['needs-input', 'routine'] as const) {
          const prior = this.store.db
            .prepare(
              "SELECT * FROM app_notice_batches WHERE route_revision=? AND category=? AND state='ready' AND outcome IS NULL ORDER BY rowid LIMIT 1",
            )
            .get(route.revision, category) as Batch | undefined;
          if (prior) {
            const view = this.projection(prior);
            if (view.availableCount === 0)
              this.store.db
                .prepare("UPDATE app_notice_batches SET state='obsolete' WHERE id=?")
                .run(prior.id);
            else {
              const due = this.due(policy.fields, category, prior.latest_source_at, now);
              if (due !== null && due <= now) {
                this.compatible(prior, input.sourceVersion);
                const display = this.store.agent(view.displayAgentId);
                return {
                  batch: view,
                  preview: resolveNoticeBatchPreview(
                    this.store,
                    prior.id,
                    display,
                    view.availableCount,
                    view.mode,
                    policy.fields.showPreviews,
                    now,
                  ),
                  nextCheckAt: null,
                  serverTime: new Date(now).toISOString(),
                  policy,
                };
              }
              hold(due);
              continue;
            }
          }
          const args = this.args(route, category),
            all = this.stats(this.predicate(), args);
          if (!all.n) continue;
          const due = this.due(policy.fields, category, all.oldest!, now);
          if (due === null) continue;
          if (due > now) {
            hold(due);
            continue;
          }
          const digest = category === 'routine' && policy.fields.routine === 'digest';
          const cutoff = new Date(
            digest
              ? Math.floor(now / (policy.fields.digestMinutes * 60000)) *
                  policy.fields.digestMinutes *
                  60000
              : now,
          ).toISOString();
          const created = this.create(
            route,
            policy.fields,
            category,
            'ready',
            this.predicate() + ` AND a.created_at${digest ? '<' : '<='}@cutoff`,
            { ...args, cutoff },
          );
          if (created) {
            this.compatible(created, input.sourceVersion);
            const view = this.projection(created);
            const display = this.store.agent(view.displayAgentId);
            return {
              batch: view,
              preview: resolveNoticeBatchPreview(
                this.store,
                created.id,
                display,
                view.availableCount,
                view.mode,
                policy.fields.showPreviews,
                now,
              ),
              nextCheckAt: null,
              serverTime: new Date(now).toISOString(),
              policy,
            };
          }
          hold(noticeDueAt(policy.fields, category, Date.parse(all.oldest!)));
        }
        return {
          batch: null,
          preview: null,
          nextCheckAt: next === null ? null : new Date(next).toISOString(),
          serverTime: new Date(now).toISOString(),
          policy,
        };
      })
      .immediate();
  }
  receipt(
    deviceId: string,
    id: string,
    input: { routeRevision: number; outcome: 'posted' | 'uncertain' | 'seen' },
  ) {
    return this.store.db
      .transaction(() => {
        this.active(deviceId);
        const batch = this.batch(id);
        if (batch.device_id !== deviceId || batch.route_revision !== input.routeRevision)
          throw new AppError(403, 'This alert receipt belongs to a different phone or route');
        if (batch.outcome && batch.outcome !== input.outcome)
          throw new AppError(409, 'An alert posting outcome was already recorded');
        if (input.outcome === 'seen')
          requireBackendGeneration(this.store.root, this.store.installationId, 4);
        if (!batch.outcome)
          this.store.db
            .prepare('UPDATE app_notice_batches SET outcome=?,outcome_at=? WHERE id=?')
            .run(input.outcome, new Date(this.clock()).toISOString(), id);
        return this.projection(this.batch(id));
      })
      .immediate();
  }
  get(deviceId: string, id: string, sourceVersion?: 2 | 3) {
    this.active(deviceId);
    const row = this.batch(id);
    if (row.outcome === 'seen') this.compatible(row, sourceVersion);
    return this.projection(row);
  }
  history(deviceId: string, before?: string, sourceVersion?: 2 | 3) {
    this.active(deviceId);
    let cursor: number | null = null;
    if (before) {
      const row = this.store.db
        .prepare('SELECT rowid AS n FROM app_notice_batches WHERE id=?')
        .get(before) as { n: number } | undefined;
      if (!row) throw new AppError(400, 'Alert history cursor was not found');
      cursor = row.n;
    }
    const rows = this.store.db
      .prepare(
        'SELECT * FROM app_notice_batches WHERE (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?',
      )
      .all(cursor, cursor, NOTICE_LIMITS.page + 1) as Batch[];
    return {
      batches: rows.slice(0, NOTICE_LIMITS.page).map((row) => {
        if (row.outcome === 'seen') this.compatible(row, sourceVersion);
        return this.projection(row);
      }),
      nextBefore: rows.length > NOTICE_LIMITS.page ? rows[NOTICE_LIMITS.page - 1].id : null,
    };
  }
  items(deviceId: string, id: string, after = 0, sourceVersion?: 2 | 3) {
    const batch = this.get(deviceId, id, sourceVersion);
    const rows = this.store.db
      .prepare(
        'SELECT attention_seq AS seq FROM app_notice_items WHERE batch_id=? AND attention_seq>? ORDER BY attention_seq LIMIT ?',
      )
      .all(id, after, NOTICE_LIMITS.page + 1) as { seq: number }[];
    const shown = rows.slice(0, NOTICE_LIMITS.page);
    return {
      batch,
      items: shown.map((row) => this.store.attention.get(deviceId, row.seq, sourceVersion)),
      nextAfter: rows.length > shown.length ? shown.at(-1)!.seq : null,
    };
  }
}
