import type Database from 'better-sqlite3';
import { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { companionActionThread } from './chat-action-scope.js';
import { requireBackendGeneration } from '../operations/backend-state-compatibility.js';

export const ATTENTION_PAGE_SIZE = 50;
/** Routine chat is not an alert. A long owner operation may finish away from the phone. */
export const OWNER_WORK_NOTICE_MS = 30_000;
export const attentionRouteRequestSchema = z
  .object({ revision: z.number().int().nonnegative(), enabled: z.boolean() })
  .strict();
export const attentionSourceRequestSchema = z
  .object({
    sourceVersion: z.coerce
      .number()
      .pipe(z.union([z.literal(2), z.literal(3)]))
      .optional(),
  })
  .strict();
export const attentionPageRequestSchema = attentionSourceRequestSchema
  .extend({ after: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) })
  .strict();
export const attentionItemsRequestSchema = attentionSourceRequestSchema
  .extend({ after: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional() })
  .strict();
export const attentionRouteSchema = z.object({
  revision: z.number().int().nonnegative(),
  enabled: z.boolean(),
  deviceId: z.uuid().nullable(),
  currentDeviceId: z.uuid(),
  startAfter: z.number().int().nonnegative(),
  transport: z.literal('persistent-service'),
  deliveryMode: z.literal('per-device').optional(),
});
export const attentionItemSchema = z.object({
  seq: z.number().int().positive(),
  kind: z.enum(['run', 'gmail-draft', 'watch']),
  id: z.uuid(),
  agentId: z.uuid(),
  threadId: z.uuid(),
  category: z.enum(['routine', 'needs-input']),
  createdAt: z.iso.datetime(),
  available: z.boolean(),
  action: z.object({ kind: z.literal('directory'), id: z.uuid() }).optional(),
  // Optional navigation metadata; legacy source fields and their directory action remain intact.
  destination: z
    .object({
      kind: z.enum(['run', 'gmail-draft', 'watch', 'directory', 'composio-action', 'choice']),
      id: z.uuid(),
      threadId: z.uuid(),
    })
    .optional(),
});
export const attentionPageSchema = z.object({
  items: z.array(attentionItemSchema).max(ATTENTION_PAGE_SIZE),
  nextAfter: z.number().int().nonnegative(),
  more: z.boolean(),
  route: attentionRouteSchema,
});

const taskQuestionFrom = `FROM app_chat_questions q
  JOIN app_tasks t ON t.thread_id=q.thread_id AND t.latest_run_id=q.run_id
  JOIN app_runs r ON r.id=q.run_id LEFT JOIN app_run_meta rm ON rm.run_id=r.id
  JOIN app_agents executor ON executor.id=t.executor_id AND executor.id=q.agent_id
  JOIN app_agents requester ON requester.id=t.delegator_id
  JOIN app_threads destination ON destination.id=t.return_thread_id AND destination.agent_id=requester.id AND destination.kind='main'`;
const taskQuestionPending = `q.selected IS NULL AND r.status='completed'
  AND COALESCE(rm.origin,'owner') IN ('owner','task')
  AND executor.status='active' AND requester.status='active'
  AND (executor.id=requester.id OR requester.role='companion' AND executor.parent_id=requester.id)
  AND NOT EXISTS(SELECT 1 FROM app_peer_work p WHERE p.thread_id=t.thread_id)
  AND NOT EXISTS(SELECT 1 FROM app_watch_analysis w WHERE w.thread_id=t.thread_id)
  AND NOT EXISTS(SELECT 1 FROM app_deleted_minions deleted WHERE deleted.agent_id=q.agent_id)`;

/** Resolve from saved sources, not caller/event text. Shared by delivery and authenticated opening. */
export function attentionAvailableSql(a: string, now = Date.now()) {
  if (!Number.isFinite(now)) throw Error('Invalid notification clock');
  return `CASE WHEN EXISTS(SELECT 1 FROM app_deleted_minions deleted WHERE deleted.agent_id=${a}.agent_id) THEN 0 WHEN ${a}.kind='gmail-draft' THEN EXISTS(SELECT 1 FROM app_gmail_drafts d WHERE d.id=${a}.id AND d.status='pending')
  WHEN ${a}.kind='watch' THEN EXISTS(SELECT 1 FROM app_watches w WHERE w.id=${a}.id AND w.status IN ('gap','needs_review') AND w.approved_stamp IS NOT NULL AND ${a}.source_key='watch-review:'||w.id||':'||w.revision)
  WHEN ${a}.source_key LIKE 'task-question:%' THEN EXISTS(SELECT 1 ${taskQuestionFrom} WHERE q.id=substr(${a}.source_key,15) AND ${taskQuestionPending})
  WHEN ${a}.source_key LIKE 'composio-request:%' THEN EXISTS(SELECT 1 FROM app_composio_actions c WHERE c.id=substr(${a}.source_key,18) AND c.status='pending')
  WHEN ${a}.source_key LIKE 'directory-request:%' THEN EXISTS(SELECT 1 FROM app_directory_requests d JOIN app_runs r ON r.id=d.run_id JOIN app_work_claims c ON c.run_id=r.id AND c.worker_id=d.worker_id AND c.fence=d.fence WHERE d.id=substr(${a}.source_key,19) AND d.status='pending' AND d.expires_at>${now} AND r.status='running' AND c.status='active' AND c.lease_until>${now})
  ELSE EXISTS(SELECT 1 FROM app_runs r LEFT JOIN app_run_meta m ON m.run_id=r.id WHERE r.id=${a}.id AND COALESCE(m.origin,'owner')!='task'
    AND (r.status IN ('failed','interrupted') OR r.status='completed' AND (m.origin='return' OR CAST(round((julianday(r.updated_at)-julianday(r.created_at))*86400000) AS INTEGER)>=${OWNER_WORK_NOTICE_MS}))) END`;
}

export function installAttentionSchema(db: Database.Database) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS app_attention(
    seq INTEGER PRIMARY KEY AUTOINCREMENT,source_key TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,id TEXT NOT NULL,agent_id TEXT NOT NULL REFERENCES app_agents(id),
    thread_id TEXT NOT NULL REFERENCES app_threads(id),category TEXT NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS app_attention_route(
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL,
    enabled INTEGER NOT NULL,device_id TEXT REFERENCES app_devices(id),start_after INTEGER NOT NULL);
  INSERT OR IGNORE INTO app_attention_route VALUES(1,0,0,NULL,0);
  CREATE TABLE IF NOT EXISTS app_attention_subscriptions(
    device_id TEXT PRIMARY KEY REFERENCES app_devices(id),revision INTEGER NOT NULL UNIQUE,
    enabled INTEGER NOT NULL,start_after INTEGER NOT NULL);
`);
}

/** Source event transaction; no email, chat, provider key or device credential is copied. */
export function captureAttention(
  db: Database.Database,
  type: string,
  data: unknown,
  runId?: string,
  installation?: { root: string; id: string },
) {
  let source:
    | {
        key: string;
        kind: string;
        id: string;
        agentId: string;
        threadId: string;
        category: string;
        createdAt?: string;
      }
    | undefined;
  if (type === 'task.updated' && data && typeof data === 'object' && 'id' in data) {
    const question = db
      .prepare(
        `SELECT q.id,q.run_id,q.agent_id,t.return_thread_id AS thread_id,q.created_at
      ${taskQuestionFrom} WHERE t.id=? AND ${taskQuestionPending}`,
      )
      .get(String(data.id)) as
      | { id: string; run_id: string; agent_id: string; thread_id: string; created_at: string }
      | undefined;
    if (question)
      source = {
        key: 'task-question:' + question.id,
        kind: 'run',
        id: question.run_id,
        agentId: question.agent_id,
        threadId: question.thread_id,
        category: 'needs-input',
        createdAt: question.created_at,
      };
  } else if (
    type === 'integration.updated' &&
    data &&
    typeof data === 'object' &&
    'actionId' in data
  ) {
    const action = db
      .prepare(
        "SELECT id,source_agent,source_thread,source_run FROM app_composio_actions WHERE id=? AND status='pending' AND source_run IS NOT NULL",
      )
      .get(String(data.actionId)) as
      { id: string; source_agent: string; source_thread: string; source_run: string } | undefined;
    if (action)
      source = {
        key: 'composio-request:' + action.id,
        kind: 'run',
        id: action.source_run,
        agentId: action.source_agent,
        threadId: action.source_thread,
        category: 'needs-input',
      };
  } else if (
    type === 'directory.requested' &&
    runId &&
    data &&
    typeof data === 'object' &&
    'id' in data
  ) {
    const run = db
      .prepare(
        `SELECT r.id,r.agent_id,r.thread_id FROM app_runs r JOIN app_directory_requests d ON d.run_id=r.id
      WHERE r.id=? AND d.id=? AND d.status='pending'`,
      )
      .get(runId, String(data.id)) as
      { id: string; agent_id: string; thread_id: string } | undefined;
    if (run)
      source = {
        key: 'directory-request:' + String(data.id),
        kind: 'run',
        id: run.id,
        agentId: run.agent_id,
        threadId: run.thread_id,
        category: 'needs-input',
      };
  } else if (
    type === 'watch.updated' &&
    data &&
    typeof data === 'object' &&
    'id' in data &&
    typeof data.id === 'string'
  ) {
    const watch = db
      .prepare(
        `SELECT w.id,w.revision,w.executor_id,t.id AS thread_id,w.updated_at FROM app_watches w JOIN app_threads t ON t.agent_id=w.executor_id AND t.kind='main'
      WHERE w.id=? AND w.status IN ('gap','needs_review') AND w.approved_stamp IS NOT NULL`,
      )
      .get(data.id) as
      | { id: string; revision: number; executor_id: string; thread_id: string; updated_at: string }
      | undefined;
    if (watch) {
      if (!installation) throw Error('Watch attention requires installation custody');
      requireBackendGeneration(installation.root, installation.id, 2);
      source = {
        key: `watch-review:${watch.id}:${watch.revision}`,
        kind: 'watch',
        id: watch.id,
        agentId: watch.executor_id,
        threadId: watch.thread_id,
        category: 'needs-input',
        createdAt: watch.updated_at,
      };
    }
  } else if (type === 'run.updated' && runId) {
    const run = db
      .prepare(
        `SELECT r.id,r.agent_id,r.thread_id,r.status,r.created_at,r.updated_at,COALESCE(m.origin,'owner') AS origin
      FROM app_runs r LEFT JOIN app_run_meta m ON m.run_id=r.id WHERE r.id=?`,
      )
      .get(runId) as
      | {
          id: string;
          agent_id: string;
          thread_id: string;
          status: string;
          origin: string;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    const noteworthy =
      run &&
      (run.status !== 'completed' ||
        run.origin === 'return' ||
        Date.parse(run.updated_at) - Date.parse(run.created_at) >= OWNER_WORK_NOTICE_MS);
    if (
      run &&
      noteworthy &&
      run.origin !== 'task' &&
      ['completed', 'failed', 'interrupted'].includes(run.status) &&
      !(
        run.status === 'completed' &&
        db.prepare("SELECT 1 FROM sqlite_master WHERE name='app_chat_reaction_replies'").get() &&
        db.prepare('SELECT 1 FROM app_chat_reaction_replies WHERE run_id=?').get(run.id)
      )
    ) {
      // The prepared draft is the actionable result; avoid a second completion alert.
      const draft = db
        .prepare(
          `SELECT 1 FROM app_gmail_drafts d WHERE d.source_kind='agent' AND (d.run_id=? OR d.run_id IN
        (SELECT source_run_id FROM app_coordination WHERE kind IN ('result','result-retry') AND return_run_id=?))`,
        )
        .get(run.id, run.id);
      const failedSource = db
        .prepare(
          `SELECT 1 FROM app_coordination c JOIN app_runs r ON r.id=c.source_run_id WHERE c.kind IN ('result','result-retry') AND c.return_run_id=? AND r.status IN ('failed','interrupted') LIMIT 1`,
        )
        .get(run.id);
      const composio = db
        .prepare("SELECT 1 FROM app_composio_actions WHERE source_run=? AND status='pending'")
        .get(run.id);
      if (!draft && !composio)
        source = {
          key: 'run:' + run.id,
          kind: 'run',
          id: run.id,
          agentId: run.agent_id,
          threadId: run.thread_id,
          category: run.status === 'completed' && !failedSource ? 'routine' : 'needs-input',
        };
    }
  } else if (
    type === 'gmail.draft' &&
    data &&
    typeof data === 'object' &&
    'id' in data &&
    typeof data.id === 'string'
  ) {
    const draft = db
      .prepare('SELECT id,agent_id,thread_id,source_kind,status FROM app_gmail_drafts WHERE id=?')
      .get(data.id) as
      | { id: string; agent_id: string; thread_id: string; source_kind: string; status: string }
      | undefined;
    if (draft?.source_kind === 'agent' && draft.status === 'pending')
      source = {
        key: 'gmail-draft:' + draft.id,
        kind: 'gmail-draft',
        id: draft.id,
        agentId: draft.agent_id,
        threadId: draft.thread_id,
        category: 'needs-input',
      };
  }
  if (source)
    db.prepare(
      'INSERT INTO app_attention(source_key,kind,id,agent_id,thread_id,category,created_at) SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM app_attention WHERE source_key=?)',
    ).run(
      source.key,
      source.kind,
      source.id,
      source.agentId,
      source.threadId,
      source.category,
      source.createdAt ?? new Date().toISOString(),
      source.key,
    );
}

export class AppAttention {
  constructor(private readonly store: AppStore) {
    // Preserve the selected phone and its delivery floor when upgrading a single-device server.
    const legacy = store.db
      .prepare('SELECT * FROM app_attention_route WHERE singleton=1')
      .get() as {
      revision: number;
      enabled: number;
      device_id: string | null;
      start_after: number;
    };
    if (
      legacy.enabled &&
      legacy.device_id &&
      !store.db.prepare('SELECT 1 FROM app_attention_subscriptions LIMIT 1').get()
    ) {
      requireBackendGeneration(store.root, store.installationId, 5);
      store.db
        .prepare('INSERT INTO app_attention_subscriptions VALUES(?,?,1,?)')
        .run(legacy.device_id, legacy.revision, legacy.start_after);
    }
  }
  /** Reconcile pre-upgrade held rules once, without polling a source or generating a model turn. */
  reconcileWatchReviews() {
    return this.store.db
      .transaction(() => {
        for (const row of this.store.db
          .prepare(
            "SELECT id FROM app_watches w WHERE status IN ('gap','needs_review') AND approved_stamp IS NOT NULL AND NOT EXISTS(SELECT 1 FROM app_attention a WHERE a.source_key='watch-review:'||w.id||':'||w.revision)",
          )
          .all() as { id: string }[])
          captureAttention(this.store.db, 'watch.updated', row, undefined, {
            root: this.store.root,
            id: this.store.installationId,
          });
      })
      .immediate();
  }
  /** Recover existing waiting questions on upgrade/reopen without re-running a task. */
  reconcileTaskQuestions() {
    this.store.db
      .transaction(() => {
        const rows = this.store.db
          .prepare(
            `SELECT t.id ${taskQuestionFrom}
        WHERE ${taskQuestionPending} AND NOT EXISTS(SELECT 1 FROM app_attention a WHERE a.source_key='task-question:'||q.id)`,
          )
          .all() as { id: string }[];
        for (const row of rows) captureAttention(this.store.db, 'task.updated', row);
      })
      .immediate();
  }
  cursor() {
    return (
      this.store.db
        .prepare(
          "SELECT COALESCE((SELECT seq FROM sqlite_sequence WHERE name='app_attention'),0) AS n",
        )
        .get() as { n: number }
    ).n;
  }
  route(actorId: string) {
    const row = this.store.db
      .prepare('SELECT * FROM app_attention_subscriptions WHERE device_id=?')
      .get(actorId) as { revision: number; enabled: number; start_after: number } | undefined;
    const device = this.store.device(actorId),
      enabled = !!row?.enabled && device.status === 'active' && device.expiresAt > Date.now();
    return {
      revision: row?.revision ?? 0,
      enabled,
      deviceId: enabled ? actorId : null,
      currentDeviceId: actorId,
      startAfter: row?.start_after ?? 0,
      transport: 'persistent-service' as const,
      deliveryMode: 'per-device' as const,
    };
  }
  enabledRoutes() {
    return (
      this.store.db
        .prepare('SELECT device_id FROM app_attention_subscriptions WHERE enabled=1')
        .all() as { device_id: string }[]
    )
      .map((row) => this.route(row.device_id))
      .filter((route) => route.enabled);
  }
  select(actorId: string, input: z.infer<typeof attentionRouteRequestSchema>) {
    return this.store.db
      .transaction(() => {
        const prior = this.route(actorId);
        const desired = input.enabled ? actorId : null;
        if (prior.enabled === input.enabled && prior.deviceId === desired) return prior;
        if (prior.revision !== input.revision)
          throw new AppError(
            409,
            'This device’s notification settings changed. Refresh before saving.',
          );
        if (this.store.device(actorId).status !== 'active')
          throw new AppError(403, 'This device no longer has notification access');
        requireBackendGeneration(this.store.root, this.store.installationId, 5);
        // Revisions remain globally unique so existing delivery memberships and receipts stay intact.
        const revision = (
          this.store.db
            .prepare(
              'UPDATE app_attention_route SET revision=revision+1 WHERE singleton=1 RETURNING revision',
            )
            .get() as { revision: number }
        ).revision;
        this.store.db
          .prepare(
            'INSERT INTO app_attention_subscriptions VALUES(?,?,?,?) ON CONFLICT(device_id) DO UPDATE SET revision=excluded.revision,enabled=excluded.enabled,start_after=excluded.start_after',
          )
          .run(actorId, revision, input.enabled ? 1 : 0, this.cursor());
        this.store.event('notification-route.updated', { revision, deviceId: actorId });
        return this.route(actorId);
      })
      .immediate();
  }
  page(actorId: string, after: number, sourceVersion?: 2 | 3) {
    const route = this.route(actorId);
    if (!route.enabled || route.deviceId !== actorId)
      throw new AppError(
        409,
        'Background notifications are off for this device.',
        'notification_route_changed',
      );
    const grouped = this.store.db
      .prepare('SELECT 1 FROM app_notice_routes WHERE revision=?')
      .get(route.revision);
    if (grouped || !this.store.notificationPolicy.legacyCompatible())
      throw new AppError(
        409,
        'Update Furby to receive alerts with the selected notification preferences and saved receipts. Saved results remain available.',
        'notification_client_update',
      );
    if (after > this.cursor())
      throw new AppError(400, 'Notification cursor is ahead of this installation');
    const floor = Math.max(after, route.startAfter);
    const rows = this.store.db
      .prepare('SELECT seq FROM app_attention WHERE seq>? ORDER BY seq LIMIT ?')
      .all(floor, ATTENTION_PAGE_SIZE + 1) as { seq: number }[];
    const items = rows
      .slice(0, ATTENTION_PAGE_SIZE)
      .map((row) => this.get(actorId, row.seq, sourceVersion));
    return {
      items,
      nextAfter: items.at(-1)?.seq ?? floor,
      more: rows.length > ATTENTION_PAGE_SIZE,
      route,
    };
  }
  get(actorId: string, seq: number, sourceVersion?: 2 | 3) {
    const row = this.store.db
      .prepare(
        `SELECT seq,source_key,kind,id,agent_id AS agentId,thread_id AS threadId,category,created_at AS createdAt,(${attentionAvailableSql('app_attention', this.store.claims.clock())}) AS is_available FROM app_attention WHERE seq=?`,
      )
      .get(seq) as
      | {
          source_key: string;
          kind: string;
          id: string;
          agentId: string;
          threadId: string;
          is_available: number;
        }
      | undefined;
    if (!row) throw new AppError(404, 'Saved notification was not found');
    if (row.kind === 'watch' && sourceVersion !== 2 && sourceVersion !== 3)
      throw new AppError(
        409,
        'Update Furby to open source-check alerts. The saved check remains available.',
        'notification_client_update',
      );
    // Opening is authenticated independently from the current delivery destination.
    this.store.device(actorId);
    const deletedMinion = Boolean(
      this.store.db.prepare('SELECT 1 FROM app_deleted_minions WHERE agent_id=?').get(row.agentId),
    );
    const action = !deletedMinion && row.source_key.startsWith('directory-request:')
      ? {
          kind: 'directory' as const,
          id: z.uuid().parse(row.source_key.slice('directory-request:'.length)),
        }
      : undefined;
    const destination = deletedMinion
      ? undefined
      : row.source_key.startsWith('composio-request:')
      ? {
          kind: 'composio-action',
          id: z.uuid().parse(row.source_key.slice('composio-request:'.length)),
        }
      : row.source_key.startsWith('task-question:')
        ? { kind: 'choice', id: z.uuid().parse(row.source_key.slice('task-question:'.length)) }
        : action;
    return attentionItemSchema.parse({
      ...row,
      ...(destination
        ? {
            destination: {
              ...destination,
              threadId: companionActionThread(this.store, row.agentId) ?? row.threadId,
            },
          }
        : {}),
      available: !!row.is_available,
      ...(action ? { action } : {}),
    });
  }
}
