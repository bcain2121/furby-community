import crypto from 'node:crypto';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { APP_LIMITS } from './contracts.js';
import { combineInteractiveMessages } from '../runtime/interactive-message-broker.js';
import { debugRedactor } from './debug-redaction.js';
import {
  TELEGRAM_CHANNEL_LIMITS as LIMITS,
  telegramInputPageSchema,
  telegramDeliveryPageSchema,
} from './telegram-channel-contracts.js';
import { splitTelegramMarkdownText, markdownToTelegramHtml } from '../bot/telegram-format.js';

export interface ChannelUpdate {
  updateId: number;
  messageId: number;
  text: string;
  replyToMessageId?: number;
}
interface InputRow {
  id: string;
  update_id: number;
  message_id: number;
  reply_to_message_id: number | null;
  hash: string;
  text: string;
  admission_text: string;
  kind: string;
  status: string;
  agent_id: string | null;
  thread_id: string | null;
  batch_id: string | null;
  reason: string | null;
  control_json: string | null;
  created_at: string;
}
export const channelKey = (value: string) => {
  const b = crypto.createHash('sha256').update(value).digest().subarray(0, 16);
  b[6] = (b[6] & 15) | 64;
  b[8] = (b[8] & 63) | 128;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
};
const hash = (input: ChannelUpdate) =>
  crypto
    .createHash('sha256')
    .update(
      JSON.stringify([input.updateId, input.messageId, input.text, input.replyToMessageId ?? null]),
    )
    .digest('hex');

/** Telegram intake is a transport journal; app_messages/app_runs remain the canonical conversation. */
export class TelegramChannelJournal {
  readonly bindingId: string;
  private pendingFlushAt: number | null = null;
  get nextFlushAt() {
    return this.pendingFlushAt;
  }
  constructor(
    readonly store: AppStore,
    readonly botId: number,
    readonly ownerTelegramId: number,
    readonly coalesceMs: number,
    readonly clock: () => number = Date.now,
  ) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS app_telegram_binding(singleton INTEGER PRIMARY KEY CHECK(singleton=1),id TEXT NOT NULL UNIQUE,bot_id INTEGER NOT NULL,owner_telegram_id INTEGER NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_telegram_batches(id TEXT PRIMARY KEY,run_id TEXT NOT NULL UNIQUE REFERENCES app_runs(id),thread_id TEXT NOT NULL REFERENCES app_threads(id),created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS app_telegram_inputs(id TEXT PRIMARY KEY,update_id INTEGER NOT NULL UNIQUE,message_id INTEGER NOT NULL,reply_to_message_id INTEGER,hash TEXT NOT NULL,text TEXT NOT NULL,admission_text TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,
        agent_id TEXT REFERENCES app_agents(id),thread_id TEXT REFERENCES app_threads(id),batch_id TEXT REFERENCES app_telegram_batches(id),reason TEXT,control_json TEXT,created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS app_telegram_pending ON app_telegram_inputs(status,thread_id);
      CREATE TABLE IF NOT EXISTS app_telegram_outbox(id TEXT PRIMARY KEY,source_key TEXT NOT NULL,part INTEGER NOT NULL,run_id TEXT REFERENCES app_runs(id),body_html TEXT NOT NULL,status TEXT NOT NULL,
        message_id INTEGER,attempts INTEGER NOT NULL DEFAULT 0,retry_at INTEGER NOT NULL DEFAULT 0,reason TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,UNIQUE(source_key,part));
      CREATE INDEX IF NOT EXISTS app_telegram_outbox_ready ON app_telegram_outbox(status,retry_at);
      CREATE INDEX IF NOT EXISTS app_telegram_task_sources ON app_tasks(source_run_id);`);
    this.bindingId = store.db.transaction(() => {
      let row = store.db
        .prepare('SELECT id,bot_id,owner_telegram_id FROM app_telegram_binding')
        .get() as { id: string; bot_id: number; owner_telegram_id: number } | undefined;
      if (row && (row.bot_id !== botId || row.owner_telegram_id !== ownerTelegramId))
        throw new AppError(
          409,
          'This installation has a different Telegram binding. Inspect it before changing the bot or owner.',
        );
      if (!row) {
        row = { id: crypto.randomUUID(), bot_id: botId, owner_telegram_id: ownerTelegramId };
        store.db
          .prepare('INSERT INTO app_telegram_binding VALUES(1,?,?,?,?)')
          .run(row.id, botId, ownerTelegramId, this.stamp());
      }
      return row.id;
    })();
    this.refreshPendingFlushAt();
  }
  refreshPendingFlushAt() {
    if (!this.store.db.open) {
      this.pendingFlushAt = null;
      return null;
    }
    const rows = this.store.db
      .prepare(
        "SELECT min(created_at) AS oldest FROM app_telegram_inputs WHERE status='pending' GROUP BY thread_id LIMIT ?",
      )
      .all(LIMITS.pending) as { oldest: string }[];
    const now = this.clock();
    let earliest: number | null = null;
    for (const row of rows) {
      const dueAt = Date.parse(row.oldest) + this.coalesceMs;
      if (dueAt > now && (earliest === null || dueAt < earliest)) earliest = dueAt;
    }
    this.pendingFlushAt = earliest;
    return earliest;
  }
  stamp() {
    return new Date(this.clock()).toISOString();
  }
  prior(input: ChannelUpdate) {
    const row = this.store.db
      .prepare('SELECT * FROM app_telegram_inputs WHERE update_id=?')
      .get(input.updateId) as InputRow | undefined;
    if (row && row.hash !== hash(input))
      throw new AppError(409, 'This Telegram update already has different content.');
    return row;
  }
  private insert(
    input: ChannelUpdate,
    kind: string,
    status: string,
    threadId: string | null,
    reason: string | null = null,
    admissionText = input.text,
  ) {
    const old = this.prior(input);
    if (old) return old;
    if (
      (
        this.store.db.prepare('SELECT count(*) AS n FROM app_telegram_inputs').get() as {
          n: number;
        }
      ).n >= LIMITS.updates
    )
      throw new AppError(
        429,
        'Telegram input history is full. Inspect/export it before accepting more inputs.',
      );
    const id = crypto.randomUUID(),
      agentId = threadId ? this.store.thread(threadId).agentId : null;
    this.store.db
      .prepare(
        'INSERT INTO app_telegram_inputs(id,update_id,message_id,reply_to_message_id,hash,text,admission_text,kind,status,agent_id,thread_id,reason,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        id,
        input.updateId,
        input.messageId,
        input.replyToMessageId ?? null,
        hash(input),
        input.text,
        admissionText,
        kind,
        status,
        agentId,
        threadId,
        reason,
        this.stamp(),
      );
    return this.prior(input)!;
  }
  replyThread(messageId: number) {
    const sent = this.store.db
      .prepare(
        "SELECT run_id,source_key FROM app_telegram_outbox WHERE message_id=? AND status='sent'",
      )
      .get(messageId) as { run_id: string | null; source_key: string } | undefined;
    if (sent?.run_id) return this.store.run(sent.run_id).threadId;
    const source = sent?.source_key.match(
      /^(?:control|inspection|rejected):([a-f0-9-]{36})$/u,
    )?.[1];
    const input = source
      ? this.store.db.prepare('SELECT thread_id FROM app_telegram_inputs WHERE id=?').get(source)
      : this.store.db
          .prepare('SELECT thread_id FROM app_telegram_inputs WHERE message_id=?')
          .get(messageId);
    if ((input as { thread_id: string | null } | undefined)?.thread_id)
      return (input as { thread_id: string }).thread_id;
    throw new AppError(
      409,
      'That reply has no saved thread reference. Use /minion or /thread with its explicit ID.',
    );
  }
  validateThread(threadId: string, requireActive = true) {
    const thread = this.store.thread(threadId),
      agent = this.store.agent(thread.agentId);
    if (
      !['main', 'task'].includes(thread.kind) ||
      this.store.peers.isPeerThread(threadId) ||
      this.store.watchAnalysis.forThread(threadId)
    )
      throw new AppError(
        403,
        'This thread is inspectable only. Ask in the identity’s main conversation instead.',
      );
    if (requireActive && agent.status !== 'active')
      throw new AppError(409, 'This identity is paused or archived. Open Furby to inspect it.');
    return thread;
  }
  accept(input: ChannelUpdate, threadId: string, admissionText = input.text.trim()) {
    return this.store.db.transaction(() => {
      const old = this.prior(input);
      if (old) return old;
      this.validateThread(threadId);
      if (
        (
          this.store.db
            .prepare("SELECT count(*) AS n FROM app_telegram_inputs WHERE status='pending'")
            .get() as { n: number }
        ).n >= LIMITS.pending
      )
        throw new AppError(429, 'Telegram intake is full. Wait for work to finish, then resend.');
      const created = this.insert(input, 'message', 'pending', threadId, null, admissionText);
      const oldest = this.store.db
        .prepare(
          "SELECT min(created_at) AS oldest FROM app_telegram_inputs WHERE status='pending' AND thread_id=?",
        )
        .get(threadId) as { oldest: string | null };
      if (oldest.oldest) {
        const dueAt = Date.parse(oldest.oldest) + this.coalesceMs;
        if (dueAt > this.clock() && (this.pendingFlushAt === null || dueAt < this.pendingFlushAt))
          this.pendingFlushAt = dueAt;
      }
      return created;
    })();
  }
  reject(input: ChannelUpdate, reason: 'unsupported-target' | 'input-rejected') {
    return this.store.db.transaction(() =>
      this.insert(input, 'rejected', 'rejected', null, reason),
    )();
  }
  inspect(input: ChannelUpdate, threadId: string, reply: string) {
    return this.store.db.transaction(() => {
      const row = this.insert(input, 'inspection', 'handled', threadId);
      this.queue('inspection:' + row.id, reply, null);
      return row;
    })();
  }
  stop(input: ChannelUpdate, threadId: string) {
    return this.store.db.transaction(() => {
      const old = this.prior(input);
      if (old) return { row: old, created: false, runs: [] as { id: string; status: string }[] };
      this.validateThread(threadId, false);
      const runs = this.store.db
        .prepare(
          "SELECT id,status FROM app_runs WHERE thread_id=? AND status IN ('queued','running','cancel_requested') ORDER BY rowid",
        )
        .all(threadId) as { id: string; status: string }[];
      const queued = this.store.db
        .prepare("SELECT id FROM app_telegram_inputs WHERE thread_id=? AND status='pending'")
        .all(threadId) as { id: string }[];
      const row = this.insert(input, 'stop', 'controlled', threadId);
      this.store.db
        .prepare(
          "UPDATE app_telegram_inputs SET status='cancelled' WHERE thread_id=? AND status='pending'",
        )
        .run(threadId);
      this.store.db
        .prepare('UPDATE app_telegram_inputs SET control_json=? WHERE id=?')
        .run(
          JSON.stringify({ runs: runs.map((r) => r.id), cancelledInputs: queued.map((r) => r.id) }),
          row.id,
        );
      this.queue(
        'control:' + row.id,
        `[${this.store.agent(this.store.thread(threadId).agentId).name}] Stopped the known work in this thread.\nThread: ${threadId}`,
        null,
      );
      const saved = { row: this.prior(input)!, created: true, runs };
      this.refreshPendingFlushAt();
      return saved;
    })();
  }
  flush(forceThread?: string) {
    if (!this.store.db.open) {
      this.pendingFlushAt = null;
      return 0;
    }
    let admitted = 0;
    let earliest: number | null = null;
    const threads = this.store.db
      .prepare(
        "SELECT thread_id FROM app_telegram_inputs WHERE status='pending' GROUP BY thread_id ORDER BY min(rowid) LIMIT ?",
      )
      .all(LIMITS.pending) as { thread_id: string }[];
    for (const { thread_id: threadId } of threads) {
      try {
        admitted += this.store.db.transaction(() => {
          const pending = this.store.db
            .prepare(
              "SELECT * FROM app_telegram_inputs WHERE status='pending' AND thread_id=? ORDER BY rowid LIMIT ?",
            )
            .all(threadId, LIMITS.batch) as InputRow[];
          if (!pending.length) return 0;
          const dueAt = Date.parse(pending[0].created_at) + this.coalesceMs;
          if (threadId !== forceThread && this.clock() < dueAt) {
            if (earliest === null || dueAt < earliest) earliest = dueAt;
            return 0;
          }
          const group: InputRow[] = [];
          let text = '';
          for (const row of pending) {
            if (Date.parse(row.created_at) > Date.parse(pending[0].created_at) + this.coalesceMs)
              break;
            const candidate = combineInteractiveMessages(
              [...group, row].map((r) => ({ text: r.admission_text })),
            );
            if (candidate.length > APP_LIMITS.messageCharacters) break;
            group.push(row);
            text = candidate;
          }
          if (!group.length)
            throw new AppError(400, 'Telegram input exceeds the supported text limit');
          this.validateThread(threadId);
          const id = channelKey('telegram-batch:' + this.bindingId + ':' + group[0].id),
            accepted = this.store.admit(threadId, text, id, { directChat: true });
          this.store.db
            .prepare('INSERT INTO app_telegram_batches VALUES(?,?,?,?)')
            .run(id, accepted.run.id, threadId, this.stamp());
          for (const row of group)
            this.store.db
              .prepare(
                "UPDATE app_telegram_inputs SET status='admitted',batch_id=? WHERE id=? AND status='pending'",
              )
              .run(id, row.id);
          return 1;
        })();
      } catch (error) {
        if (error instanceof AppError && error.status === 429) continue;
        if (!(error instanceof AppError)) throw error;
        this.store.db.transaction(() => {
          const rows = this.store.db
            .prepare("SELECT id FROM app_telegram_inputs WHERE status='pending' AND thread_id=?")
            .all(threadId) as { id: string }[];
          for (const row of rows) {
            this.queue(
              'rejected:' + row.id,
              'This Telegram input could not be admitted. The saved intake record is available in Furby; no agent action was repeated.',
              null,
            );
            this.store.db
              .prepare(
                "UPDATE app_telegram_inputs SET status='rejected',reason='identity-unavailable' WHERE id=?",
              )
              .run(row.id);
          }
        })();
      }
    }
    if (!this.store.db.inTransaction) this.pendingFlushAt = earliest;
    return admitted;
  }
  queue(source: string, text: string, runId: string | null) {
    return this.store.db.transaction(() => {
      const old = this.store.db
        .prepare('SELECT 1 FROM app_telegram_outbox WHERE source_key=?')
        .get(source);
      if (old) return;
      const parts = splitTelegramMarkdownText(text);
      if (
        (
          this.store.db.prepare('SELECT count(*) AS n FROM app_telegram_outbox').get() as {
            n: number;
          }
        ).n +
          parts.length >
        LIMITS.outbox
      )
        throw new AppError(429, 'Telegram delivery history is full.');
      for (const [index, part] of parts.entries())
        this.store.db
          .prepare(
            "INSERT INTO app_telegram_outbox(id,source_key,part,run_id,body_html,status,created_at,updated_at) VALUES(?,?,?,?,?,'pending',?,?)",
          )
          .run(
            crypto.randomUUID(),
            source,
            index,
            runId,
            markdownToTelegramHtml(part),
            this.stamp(),
            this.stamp(),
          );
    })();
  }
  discover() {
    return this.store.db.transaction(() => {
      const rows = this.store.db
        .prepare(
          `WITH RECURSIVE roots(run_id,thread_id,depth) AS (
      SELECT run_id,thread_id,0 FROM app_telegram_batches UNION ALL
      SELECT r.id,roots.thread_id,roots.depth+1 FROM roots JOIN app_tasks t ON t.source_run_id=roots.run_id
      JOIN app_run_meta m ON m.task_id=t.id AND m.origin='return' JOIN app_runs r ON r.id=m.run_id AND r.thread_id=roots.thread_id WHERE roots.depth<16)
      SELECT DISTINCT r.id FROM roots JOIN app_runs r ON r.id=roots.run_id WHERE r.status IN ('completed','failed','cancelled','interrupted')
      AND NOT EXISTS(SELECT 1 FROM app_telegram_outbox o WHERE o.source_key='run:'||r.id) ORDER BY r.rowid LIMIT ?`,
        )
        .all(LIMITS.batch) as { id: string }[];
      for (const { id } of rows) {
        const run = this.store.run(id),
          agent = this.store.runConfiguration(id);
        const message =
          run.output ||
          (
            {
              completed: 'Finished.',
              cancelled: 'Stopped.',
              failed: 'This work failed. Inspect its saved run in Furby.',
              interrupted:
                'This work was interrupted. Inspect its saved partial answer before repeating it.',
            } as Record<string, string>
          )[run.status];
        const state = run.status === 'completed' ? '' : `Status: ${run.status}\n`;
        this.queue(
          'run:' + id,
          `[${agent.name}]\n${state}${message}\n\nThread: ${run.threadId}`,
          id,
        );
      }
      return rows.length;
    })();
  }
  history(before: number | undefined, environment: NodeJS.ProcessEnv = {}) {
    return telegramInputHistory(this.store, before, environment);
  }
}

export function telegramInputHistory(
  store: AppStore,
  before?: number,
  environment: NodeJS.ProcessEnv = {},
) {
  if (
    !store.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_telegram_inputs'")
      .get()
  )
    return telegramInputPageSchema.parse({
      installationId: store.installationId,
      items: [],
      nextBefore: null,
      redaction: 'known-patterns-and-current-keys',
    });
  const rows = store.db
    .prepare(
      `SELECT i.*,i.rowid AS seq,b.run_id FROM app_telegram_inputs i LEFT JOIN app_telegram_batches b ON b.id=i.batch_id WHERE (? IS NULL OR i.rowid<?) ORDER BY i.rowid DESC LIMIT ?`,
    )
    .all(before ?? null, before ?? null, LIMITS.page + 1) as (InputRow & {
    seq: number;
    run_id: string | null;
  })[];
  const shown = rows.slice(0, LIMITS.page),
    redactor = debugRedactor(store.db, store.root, store.installationId, environment);
  return telegramInputPageSchema.parse({
    installationId: store.installationId,
    items: shown.map((row) => ({
      id: row.id,
      updateId: row.update_id,
      messageId: row.message_id,
      replyToMessageId: row.reply_to_message_id,
      kind: row.kind,
      status: row.status,
      agentId: row.agent_id,
      threadId: row.thread_id,
      runId: row.run_id,
      text: redactor.redact(row.text),
      createdAt: row.created_at,
      reason: row.reason,
      control: row.control_json ? JSON.parse(row.control_json) : null,
    })),
    nextBefore: rows.length > shown.length ? shown.at(-1)!.seq : null,
    redaction: redactor.status,
  });
}

export function telegramDeliveryHistory(store: AppStore, before?: number, controlVersion?: 1) {
  if (
    !store.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_telegram_outbox'")
      .get()
  )
    return { installationId: store.installationId, items: [], nextBefore: null };
  const rows = store.db
    .prepare(
      'SELECT *,rowid AS seq FROM app_telegram_outbox WHERE (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?',
    )
    .all(before ?? null, before ?? null, LIMITS.page + 1) as {
    id: string;
    seq: number;
    source_key: string;
    part: number;
    run_id: string | null;
    body_html: string;
    status: string;
    message_id: number | null;
    attempts: number;
    retry_at: number;
    reason: string | null;
    created_at: string;
    updated_at: string;
  }[];
  const shown = rows.slice(0, LIMITS.page);
  if (
    controlVersion !== 1 &&
    shown.some((row) => ['acknowledged', 'dismissed'].includes(row.status))
  )
    throw new AppError(
      409,
      'Update Furby to inspect reconciled Telegram deliveries. Saved controls and messages are retained.',
      'telegram_delivery_client_update',
    );
  return telegramDeliveryPageSchema.parse({
    installationId: store.installationId,
    items: shown.map((row) => {
      const source = row.source_key.match(/^(run|control|inspection|rejected):([a-f0-9-]{36})$/u);
      return {
        id: row.id,
        source: { kind: source?.[1] ?? 'unknown', id: source?.[2] ?? null },
        runId: row.run_id,
        part: row.part,
        status: row.status,
        messageId: row.message_id,
        attempts: row.attempts,
        retryAt: row.retry_at ? new Date(row.retry_at).toISOString() : null,
        reason: row.status === 'sending' ? null : row.reason,
        bodySha256: crypto.createHash('sha256').update(row.body_html).digest('hex'),
        createdAt: row.created_at,
        updatedAt: row.updated_at,
      };
    }),
    nextBefore: rows.length > shown.length ? shown.at(-1)!.seq : null,
  });
}
