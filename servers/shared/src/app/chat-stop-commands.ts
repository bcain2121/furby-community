import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { DEBUG_HISTORY_LIMITS, chatStopRequestSchema } from './debug-contracts.js';

interface StopRow {
  id: string;
  thread_id: string;
  device_id: string;
  agent_name: string;
  request_key: string;
  payload_hash: string;
  text: string;
  target_ids_json: string;
  created_at: string;
}
/** Accepted owner Stop inputs, separate from model messages and exact-run cancellation outcomes. */
export class ChatStopCommands {
  constructor(private readonly store: AppStore) {
    store.db
      .exec(`CREATE TABLE IF NOT EXISTS app_chat_stop_commands(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL REFERENCES app_threads(id),device_id TEXT NOT NULL REFERENCES app_devices(id),agent_name TEXT NOT NULL,
    request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,text TEXT NOT NULL,target_ids_json TEXT NOT NULL,created_at TEXT NOT NULL);`);
  }
  admit(threadId: string, deviceId: string, raw: z.input<typeof chatStopRequestSchema>) {
    const input = chatStopRequestSchema.parse(raw);
    const thread = this.store.thread(threadId);
    const agent = this.store.agent(thread.agentId);
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ threadId, text: input.text, targets: input.targets }))
      .digest('hex');
    const prior = this.store.db
      .prepare('SELECT * FROM app_chat_stop_commands WHERE request_key=?')
      .get(input.requestKey) as StopRow | undefined;
    if (prior) {
      if (prior.payload_hash !== hash)
        throw new AppError(409, 'This Stop request key was already used with different work');
      return { receipt: this.get(prior.id), created: false };
    }
    for (const id of input.targets)
      if (this.store.run(id).threadId !== threadId)
        throw new AppError(403, 'Stop targets must belong to this exact conversation');
    if (
      (
        this.store.db.prepare('SELECT count(*) AS n FROM app_chat_stop_commands').get() as {
          n: number;
        }
      ).n >= DEBUG_HISTORY_LIMITS.stopCommands
    )
      throw new AppError(429, 'Stop command history is full. Exact run controls remain available.');
    const id = crypto.randomUUID();
    this.store.db
      .prepare('INSERT INTO app_chat_stop_commands VALUES(?,?,?,?,?,?,?,?,?)')
      .run(
        id,
        threadId,
        deviceId,
        agent.name,
        input.requestKey,
        hash,
        input.text,
        JSON.stringify(input.targets),
        new Date().toISOString(),
      );
    this.store.event('debug.input', { id, kind: 'stop' }, agent.id, threadId);
    return { receipt: this.get(id), created: true };
  }
  get(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_chat_stop_commands WHERE id=?').get(id) as
      StopRow | undefined;
    if (!row) throw new AppError(404, 'Stop command was not found');
    return {
      id: row.id,
      threadId: row.thread_id,
      requestKey: row.request_key,
      text: row.text,
      createdAt: row.created_at,
      runs: (JSON.parse(row.target_ids_json) as string[]).map((id) => {
        const run = this.store.run(id);
        return { id: run.id, threadId: run.threadId, status: run.status };
      }),
    };
  }
}
