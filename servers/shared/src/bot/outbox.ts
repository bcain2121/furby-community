import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { splitTelegramMarkdownText } from './telegram-format.js';
import { logEvent } from '../observability/logger.js';

export type OutboundPart =
  | { kind: 'text'; text: string }
  | { kind: 'document'; path: string; filename: string; caption?: string };
export interface OutboundInput {
  source: 'research' | 'fieldy' | 'scheduled' | 'system';
  sourceId: string;
  stage: string;
  chatId: number;
  parts: OutboundPart[];
}
export interface OutboundRow {
  id: string;
  source: string;
  source_id: string;
  stage: string;
  chat_id: number;
  payload_json: string;
  next_part: number;
  attempts: number;
  claim_token: string;
  status: string;
}
export const textParts = (text: string): OutboundPart[] =>
  splitTelegramMarkdownText(text).map((text) => ({ kind: 'text', text }));

export function enqueueOutbound(db: Database.Database, input: OutboundInput) {
  const payload = JSON.stringify(input.parts);
  const id = crypto
    .createHash('sha256')
    .update(JSON.stringify([input.source, input.sourceId, input.stage, input.chatId, payload]))
    .digest('hex');
  return db.transaction(() => {
    db.prepare(
      `INSERT OR IGNORE INTO outbound_deliveries
      (id, source, source_id, stage, chat_id, payload_json, status, created_at, next_attempt_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    ).run(
      id,
      input.source,
      input.sourceId,
      input.stage,
      input.chatId,
      payload,
      new Date().toISOString(),
      new Date().toISOString(),
    );
    const row = db.prepare('SELECT status FROM outbound_deliveries WHERE id=?').get(id) as {
      status: string;
    };
    const state = row.status === 'sent' ? 'sent' : 'queued';
    if (input.source === 'research' && input.stage === 'briefing')
      db.prepare('UPDATE research_jobs SET delivery_status=? WHERE id=?').run(
        state,
        input.sourceId,
      );
    if (input.source === 'fieldy')
      db.prepare(
        `UPDATE fieldy_jobs SET ${input.stage === 'document' ? 'document_delivery_status' : 'delivery_status'}=? WHERE id=?`,
      ).run(state, input.sourceId);
    if (input.source === 'scheduled')
      db.prepare('UPDATE scheduled_task_runs SET delivery_status=? WHERE id=?').run(
        state,
        input.sourceId,
      );
    return id;
  })();
}

export class OutboundDeliveryWorker {
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;
  private abort?: AbortController;
  private stopping = false;
  constructor(
    private readonly dbFactory: () => Database.Database,
    private readonly send: (
      chatId: number,
      part: OutboundPart,
      signal: AbortSignal,
    ) => Promise<unknown>,
  ) {}

  start() {
    if (this.timer) return;
    this.stopping = false;
    const wake = () => {
      void this.tick().catch((error) =>
        logEvent('error', 'outbound.worker_failed', {
          errorType: error instanceof Error ? error.name : 'Error',
        }),
      );
    };
    this.timer = setInterval(wake, 2_000);
    this.timer.unref();
    wake();
  }
  async stop() {
    this.stopping = true;
    clearInterval(this.timer);
    this.timer = undefined;
    this.abort?.abort();
    await this.active;
  }
  tick(now = new Date()) {
    if (this.active) return this.active;
    const operation = this.drain(now);
    this.active = operation.finally(() => {
      this.active = undefined;
    });
    return this.active;
  }
  private claim(now: Date) {
    const db = this.dbFactory();
    try {
      return db
        .transaction(() => {
          const row = db
            .prepare(
              `SELECT * FROM outbound_deliveries WHERE
        (status IN ('pending','retry') AND next_attempt_at <= ?) OR (status='sending' AND claim_expires_at <= ?)
        ORDER BY next_attempt_at, created_at LIMIT 1`,
            )
            .get(now.toISOString(), now.toISOString()) as OutboundRow | undefined;
          if (!row) return undefined;
          const token = crypto.randomUUID();
          db.prepare(
            `UPDATE outbound_deliveries SET status='sending', claim_token=?, claim_expires_at=?, attempts=attempts+1 WHERE id=?`,
          ).run(token, new Date(now.getTime() + 900_000).toISOString(), row.id);
          db.prepare(
            "UPDATE outbound_attempts SET status='interrupted',finished_at=? WHERE delivery_id=? AND status='sending'",
          ).run(now.toISOString(), row.id);
          db.prepare(
            "INSERT INTO outbound_attempts(claim_token,delivery_id,started_at,status) VALUES(?,?,?,'sending')",
          ).run(token, row.id, now.toISOString());
          return { ...row, claim_token: token, attempts: row.attempts + 1 };
        })
        .immediate();
    } finally {
      db.close();
    }
  }
  private finishSource(db: Database.Database, job: OutboundRow) {
    if (job.source === 'research' && job.stage === 'briefing')
      db.prepare(
        "UPDATE research_jobs SET delivery_status='sent',delivery_error=NULL WHERE id=?",
      ).run(job.source_id);
    if (job.source === 'fieldy') {
      const column = job.stage === 'document' ? 'document_delivery_status' : 'delivery_status';
      const error = job.stage === 'document' ? 'document_delivery_error' : 'delivery_error';
      db.prepare(`UPDATE fieldy_jobs SET ${column}='sent',${error}=NULL WHERE id=?`).run(
        job.source_id,
      );
    }
    if (job.source === 'scheduled')
      db.prepare(
        "UPDATE scheduled_task_runs SET delivery_status='sent',delivery_error=NULL WHERE id=?",
      ).run(job.source_id);
  }
  private async drain(now: Date) {
    for (let count = 0; count < 20 && !this.stopping; count++) {
      const job = this.claim(now);
      if (!job) return;
      this.abort = new AbortController();
      const deadline = setTimeout(
        () => this.abort?.abort(new Error('Delivery deadline exceeded')),
        600_000,
      );
      try {
        const parts = JSON.parse(job.payload_json) as OutboundPart[];
        for (let index = job.next_part; index < parts.length; index++) {
          this.abort.signal.throwIfAborted();
          const receipt = await this.send(job.chat_id, parts[index], this.abort.signal);
          const db = this.dbFactory();
          try {
            const updated = db
              .prepare(
                `UPDATE outbound_deliveries SET next_part=?, receipts_json=json_insert(receipts_json,'$[#]',json(?))
              WHERE id=? AND status='sending' AND claim_token=?`,
              )
              .run(
                index + 1,
                JSON.stringify({ part: index, messageId: (receipt as any)?.message_id ?? null }),
                job.id,
                job.claim_token,
              );
            if (updated.changes !== 1) throw Error('Outbound delivery claim lost');
          } finally {
            db.close();
          }
        }
        const db = this.dbFactory();
        try {
          db.transaction(() => {
            const result = db
              .prepare(
                `UPDATE outbound_deliveries SET status='sent',finished_at=?,claim_token=NULL,claim_expires_at=NULL,last_error=NULL WHERE id=? AND claim_token=?`,
              )
              .run(new Date().toISOString(), job.id, job.claim_token);
            if (result.changes === 1) {
              this.finishSource(db, job);
              db.prepare(
                "UPDATE outbound_attempts SET status='sent',finished_at=? WHERE claim_token=?",
              ).run(new Date().toISOString(), job.claim_token);
              logEvent('info', 'outbound.sent', {
                deliveryId: job.id,
                source: job.source,
                stage: job.stage,
              });
            }
          })();
        } finally {
          db.close();
        }
      } catch (error) {
        const record = error as any;
        const code = Number(record?.error_code ?? record?.error?.error_code);
        const permanent = [400, 401, 403, 404].includes(code);
        const attention = permanent || job.attempts >= 7;
        const retryAfter = Number(record?.parameters?.retry_after ?? 0) * 1000;
        const delay = Math.max(
          retryAfter,
          Math.min(3_600_000, 30_000 * 2 ** Math.min(job.attempts - 1, 7)),
        );
        const db = this.dbFactory();
        try {
          db.prepare(
            `UPDATE outbound_deliveries SET status=?,next_attempt_at=?,last_error=?,claim_token=NULL,claim_expires_at=NULL
          WHERE id=? AND claim_token=?`,
          ).run(
            attention ? 'needs_attention' : 'retry',
            new Date(now.getTime() + delay).toISOString(),
            // Error bodies can contain private request content: persist only a classification.
            this.stopping
              ? 'interrupted'
              : Number.isFinite(code)
                ? `Telegram HTTP ${code}`
                : 'transport_error',
            job.id,
            job.claim_token,
          );
          db.prepare(
            'UPDATE outbound_attempts SET status=?,finished_at=?,error_class=? WHERE claim_token=?',
          ).run(
            this.stopping ? 'interrupted' : attention ? 'needs_attention' : 'retry',
            new Date().toISOString(),
            Number.isFinite(code) ? String(code) : 'transport_error',
            job.claim_token,
          );
          logEvent('warn', 'outbound.retry_state', {
            deliveryId: job.id,
            status: attention ? 'needs_attention' : 'retry',
            attempt: job.attempts,
          });
        } finally {
          db.close();
        }
      } finally {
        clearTimeout(deadline);
        this.abort = undefined;
      }
    }
  }
}
