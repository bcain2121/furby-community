import crypto from 'node:crypto';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import type { AppConnections } from './connections.js';
import type { AppRun } from './store.js';
import { mcpNameSchema, mcpServerSchema } from '../runtime/mcp-config.js';
import { rejectAuthChatInput } from './auth-input-policy.js';
import { AppError } from './errors.js';
import { canPresentChatAction } from './chat-action-scope.js';
import { importConnectionsSchema } from './connection-contracts.js';

export const prepareChatConnectionSchema = z
  .object({
    name: mcpNameSchema,
    config: mcpServerSchema,
    purpose: z.string().trim().min(1).max(500),
  })
  .strict();
type Row = {
  id: string;
  thread_id: string;
  agent_id: string;
  run_id: string;
  call_id: string;
  payload: string;
  connection_id: string | null;
  accepted_key: string | null;
  created_at: string;
};
/** A typed UI proposal only. Native transport startup and exact tool access remain separate owner decisions. */
export class ChatConnectionRequests {
  constructor(private connections: AppConnections) {
    connections.store.db.exec(
      `CREATE TABLE IF NOT EXISTS app_chat_connection_requests(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL REFERENCES app_threads(id),agent_id TEXT NOT NULL REFERENCES app_agents(id),run_id TEXT NOT NULL REFERENCES app_runs(id),call_id TEXT NOT NULL,payload TEXT NOT NULL,connection_id TEXT,accepted_key TEXT,created_at TEXT NOT NULL,UNIQUE(run_id,call_id));`,
    );
  }
  private row(id: string) {
    const r = this.connections.store.db
      .prepare('SELECT * FROM app_chat_connection_requests WHERE id=?')
      .get(id) as Row | undefined;
    if (!r) throw new AppError(404, 'Connection setup was not found');
    return r;
  }
  get(thread: string, id: string) {
    const row = this.row(id),
      store = this.connections.store;
    if (!canPresentChatAction(store, thread, row.thread_id, row.agent_id))
      throw new AppError(404, 'Connection setup is outside this conversation');
    return {
      id,
      agentId: row.agent_id,
      threadId: row.thread_id,
      ...prepareChatConnectionSchema.parse(JSON.parse(row.payload)),
      connectionId: row.connection_id,
      createdAt: row.created_at,
    };
  }
  prepare(run: AppRun, callId: string, raw: unknown) {
    this.connections.assertOwnerRun(run);
    const input = prepareChatConnectionSchema.parse(raw);
    rejectAuthChatInput(JSON.stringify(input));
    const payload = JSON.stringify(input),
      store = this.connections.store;
    return store.db.transaction(() => {
      this.connections.assertOwnerRun(run);
      const old = store.db
        .prepare('SELECT * FROM app_chat_connection_requests WHERE run_id=? AND call_id=?')
        .get(run.id, callId) as Row | undefined;
      if (old) {
        if (old.payload !== payload)
          throw new AppError(409, 'This setup call already has different content');
        return this.get(run.threadId, old.id);
      }
      if (
        (
          store.db.prepare('SELECT count(*) AS n FROM app_chat_connection_requests').get() as {
            n: number;
          }
        ).n >= 1024
      )
        throw new AppError(429, 'Connection setup history needs review');
      const id = crypto.randomUUID();
      store.db
        .prepare('INSERT INTO app_chat_connection_requests VALUES(?,?,?,?,?,?,NULL,NULL,?)')
        .run(id, run.threadId, run.agentId, run.id, callId, payload, new Date().toISOString());
      store.event('chat.updated', { cardId: id }, run.agentId, run.threadId);
      return this.get(run.threadId, id);
    })();
  }
  save(id: string, raw: z.input<typeof importConnectionsSchema>) {
    const input = importConnectionsSchema.parse(raw);
    if (input.entries.length !== 1)
      throw new AppError(400, 'Review one connection on this chat card');
    const store = this.connections.store;
    return store.db.transaction(() => {
      const row = this.row(id);
      if (row.accepted_key && row.accepted_key !== input.requestKey)
        throw new AppError(
          409,
          'This setup was already saved. Review the current connection to make further changes',
        );
      const result = this.connections.import(input);
      store.db
        .prepare(
          'UPDATE app_chat_connection_requests SET connection_id=?,accepted_key=? WHERE id=?',
        )
        .run(result.connections[0].id, input.requestKey, id);
      store.event('chat.updated', { cardId: id }, row.agent_id, row.thread_id);
      return result;
    })();
  }
  tool(current: () => AppRun) {
    return defineTool({
      name: 'furby_prepare_connection',
      label: 'Prepare an inline connection card',
      description:
        'Prepare a native MCP connection setup card in the owner Companion chat. Does not save, connect, run code or grant access. Use literal non-secret server configuration and environment references for credentials; request keys through protected service-key entry. The owner edits, reviews, signs in, discovers tools and approves exact access in chat. Only owner interactive coding sessions can use approved MCP; Minions/background work do not gain MCP access.',
      parameters: z.toJSONSchema(prepareChatConnectionSchema, { io: 'input' }),
      execute: async (callId: string, args: unknown) => ({
        content: [
          { type: 'text' as const, text: JSON.stringify(this.prepare(current(), callId, args)) },
        ],
        details: {},
      }),
    });
  }
}
