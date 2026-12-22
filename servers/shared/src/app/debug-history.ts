import type Database from 'better-sqlite3';
import { z } from 'zod';
import { AppError } from './errors.js';
import { DEBUG_HISTORY_LIMITS } from './debug-contracts.js';
import { debugRedactor } from './debug-redaction.js';

const cursorSchema = z
  .object({
    v: z.literal(1),
    installationId: z.uuid(),
    agentId: z.uuid().nullable(),
    through: z.array(z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)).length(3),
    last: z.tuple([z.string().max(100), z.string().max(100)]),
  })
  .strict();
interface Row {
  id: string;
  source_id: string;
  kind: 'message' | 'guidance' | 'stop';
  agent_id: string;
  agent_name: string;
  at_name: string;
  thread_id: string;
  thread_kind: string;
  task_id: string | null;
  run_id: string | null;
  request_key: string | null;
  text: string;
  at: string;
  status: string;
  requested_model: string | null;
  effective_model: string | null;
  error: string | null;
  targets_json: string;
}
/** Read canonical inputs without copying their text into process logs or granting model tools owner-wide history. */
export class DebugHistory {
  constructor(
    private readonly db: Database.Database,
    readonly root: string,
    readonly installationId: string,
  ) {}
  private table(name: string) {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  }
  private maximum(table: string) {
    return this.table(table)
      ? (this.db.prepare(`SELECT COALESCE(max(rowid),0) AS n FROM ${table}`).get() as { n: number })
          .n
      : 0;
  }
  private sources(through: number[]) {
    const tombstones = this.table('app_deleted_messages');
    const removedRuns = `SELECT x.run_id FROM app_deleted_messages dm JOIN app_messages x
      ON x.id=dm.message_id WHERE x.run_id IS NOT NULL`;
    const messages = `SELECT 'm:'||m.id AS id,m.id AS source_id,'message' AS kind,t.agent_id,a.name AS agent_name,COALESCE(json_extract(cfg.agent_json,'$.name'),a.name) AS at_name,m.thread_id,t.kind AS thread_kind,rm.task_id,m.run_id,r.request_key,m.content AS text,m.created_at AS at,COALESCE(r.status,'legacy') AS status,r.requested_model,r.effective_model,r.error,'[]' AS targets_json
      FROM app_messages m JOIN app_threads t ON t.id=m.thread_id JOIN app_agents a ON a.id=t.agent_id LEFT JOIN app_runs r ON r.id=m.run_id LEFT JOIN app_run_meta rm ON rm.run_id=r.id LEFT JOIN app_run_config cfg ON cfg.run_id=r.id
      WHERE NOT EXISTS(SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=t.agent_id) ${tombstones ? `AND m.id NOT IN (SELECT message_id FROM app_deleted_messages) AND (m.run_id IS NULL OR m.run_id NOT IN (${removedRuns}))` : ''} AND m.rowid<=${through[0]} AND m.role IN ('user','guidance') AND (rm.origin IS NULL OR rm.origin='owner')${this.table('app_browser_handoffs') ? " AND NOT (m.role='user' AND m.run_id IS NOT NULL AND EXISTS (SELECT 1 FROM app_browser_handoffs h WHERE h.resumed_run_id=m.run_id))" : ''}`;
    const guidance = `SELECT 'g:'||c.id,c.id,'guidance',r.agent_id,a.name,COALESCE(json_extract(cfg.agent_json,'$.name'),a.name),r.thread_id,t.kind,rm.task_id,r.id,c.request_key,c.text,c.created_at,c.status,r.requested_model,r.effective_model,c.error,'[]'
      FROM app_controls c JOIN app_runs r ON r.id=c.run_id JOIN app_threads t ON t.id=r.thread_id JOIN app_agents a ON a.id=r.agent_id LEFT JOIN app_run_meta rm ON rm.run_id=r.id LEFT JOIN app_run_config cfg ON cfg.run_id=r.id WHERE NOT EXISTS(SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=r.agent_id) ${tombstones ? `AND r.id NOT IN (${removedRuns})` : ''} AND c.rowid<=${through[1]}`;
    const stops = `SELECT 's:'||c.id,c.id,'stop',t.agent_id,a.name,c.agent_name,c.thread_id,t.kind,NULL,NULL,c.request_key,c.text,c.created_at,'accepted',NULL,NULL,NULL,c.target_ids_json
      FROM app_chat_stop_commands c JOIN app_threads t ON t.id=c.thread_id JOIN app_agents a ON a.id=t.agent_id WHERE NOT EXISTS(SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=t.agent_id) AND c.rowid<=${through[2]}`;
    return [
      messages,
      ...(this.table('app_controls') ? [guidance] : []),
      ...(this.table('app_chat_stop_commands') ? [stops] : []),
    ].join(' UNION ALL ');
  }
  private view(row: Row, redactor: ReturnType<typeof debugRedactor>) {
    const targets = (JSON.parse(row.targets_json) as string[]).map((id) => ({
      id,
      status:
        (
          this.db.prepare('SELECT status FROM app_runs WHERE id=?').get(id) as
            { status: string } | undefined
        )?.status ?? 'unavailable',
    }));
    const text = redactor.redact(row.text);
    const error = row.error === null ? null : redactor.redact(row.error);
    const attachments =
      row.kind === 'message' && row.run_id && this.table('app_run_attachments')
        ? (
            this.db
              .prepare(
                'SELECT version_id FROM app_run_attachments WHERE run_id=? ORDER BY position',
              )
              .all(row.run_id) as { version_id: string }[]
          ).map((item) => item.version_id)
        : [];
    const voice =
      row.kind === 'message' && row.run_id && this.table('app_run_voice_refs')
        ? ((
            this.db
              .prepare('SELECT voice_id FROM app_run_voice_refs WHERE run_id=?')
              .get(row.run_id) as { voice_id: string } | undefined
          )?.voice_id ?? null)
        : null;
    return {
      id: row.id,
      sourceId: row.source_id,
      kind: row.kind,
      agentId: row.agent_id,
      agentName: row.agent_name,
      agentNameAtSend: row.at_name,
      threadId: row.thread_id,
      threadKind: row.thread_kind,
      taskId: row.task_id,
      runId: row.run_id,
      requestKey: row.request_key,
      text,
      at: row.at,
      status:
        row.kind === 'stop'
          ? targets.length
            ? targets.some((target) =>
                ['queued', 'running', 'cancel_requested'].includes(target.status),
              )
              ? 'stopping'
              : 'settled'
            : 'no-work'
          : row.status,
      requestedModel: row.requested_model,
      effectiveModel: row.effective_model,
      error,
      attachmentVersionIds: attachments,
      voiceSourceId: voice,
      targets,
      textWithheld: redactor.withheld,
      textRedacted: text !== row.text || error !== row.error,
    };
  }
  page(input: { agentId?: string; before?: string }, environment: NodeJS.ProcessEnv = {}) {
    return this.db.transaction(() => {
      const agentId = input.agentId ?? null;
      if (agentId && !this.db.prepare('SELECT id FROM app_agents WHERE id=?').get(agentId))
        throw new AppError(404, 'Identity was not found');
      let through = [
        this.maximum('app_messages'),
        this.maximum('app_controls'),
        this.maximum('app_chat_stop_commands'),
      ];
      let last: [string, string] | undefined;
      if (input.before) {
        try {
          if (Buffer.byteLength(input.before) > DEBUG_HISTORY_LIMITS.cursorBytes) throw Error();
          const cursor = cursorSchema.parse(
            JSON.parse(Buffer.from(input.before, 'base64url').toString('utf8')),
          );
          if (
            cursor.installationId !== this.installationId ||
            cursor.agentId !== agentId ||
            cursor.through.some((n, i) => n > through[i])
          )
            throw Error();
          through = cursor.through;
          last = cursor.last;
        } catch {
          throw new AppError(
            400,
            'History page does not match this installation and identity; refresh the history',
          );
        }
      }
      const query = `SELECT * FROM (${this.sources(through)}) WHERE (? IS NULL OR agent_id=?) ${last ? 'AND (at<? OR (at=? AND id<?))' : ''} ORDER BY at DESC,id DESC LIMIT ?`;
      const rows = this.db
        .prepare(query)
        .all(
          agentId,
          agentId,
          ...(last ? [last[0], last[0], last[1]] : []),
          DEBUG_HISTORY_LIMITS.page + 1,
        ) as Row[];
      const shown = rows.slice(0, DEBUG_HISTORY_LIMITS.page);
      const end = shown.at(-1);
      const redactor = debugRedactor(this.db, this.root, this.installationId, environment);
      return {
        installationId: this.installationId,
        agentId,
        entries: shown.map((row) => this.view(row, redactor)),
        nextBefore:
          rows.length > shown.length && end
            ? Buffer.from(
                JSON.stringify({
                  v: 1,
                  installationId: this.installationId,
                  agentId,
                  through,
                  last: [end.at, end.id],
                }),
              ).toString('base64url')
            : null,
        observedAt: new Date().toISOString(),
        redaction: redactor.status,
        coverage: {
          acceptedMessages: true as const,
          guidance: true as const,
          recordedStops: this.table('app_chat_stop_commands'),
          historicalStopText: false as const,
          phoneAttempts: false as const,
        },
      };
    })();
  }
  receipt(
    requestKey: string,
    kind: 'message' | 'guidance' | 'stop',
    environment: NodeJS.ProcessEnv = {},
  ) {
    return this.db.transaction(() => {
      const through = [
        this.maximum('app_messages'),
        this.maximum('app_controls'),
        this.maximum('app_chat_stop_commands'),
      ];
      const rows = this.db
        .prepare(`SELECT * FROM (${this.sources(through)}) WHERE request_key=? AND kind=? LIMIT 1`)
        .all(requestKey, kind) as Row[];
      if (!rows[0])
        throw new AppError(
          404,
          'No accepted input was found at this check. An unconfirmed request may still arrive.',
        );
      return this.view(
        rows[0],
        debugRedactor(this.db, this.root, this.installationId, environment),
      );
    })();
  }
}
