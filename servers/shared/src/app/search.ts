import crypto from 'node:crypto';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { SEARCH_LIMITS, searchRequestSchema, searchFieldsSchema } from './search-contracts.js';
import type { z } from 'zod';

type Fields = z.input<typeof searchRequestSchema>;
type Row = {
  ordinal: number;
  id: string;
  agent_id: string;
  agent_name: string;
  thread_id: string;
  task_id: string | null;
  run_id: string | null;
  message_id: string | null;
  version_id: string | null;
  role: string | null;
  title: string;
  body: string;
  created_at: string;
};
const folded = (text: string) => text.replace(/\s+/gu, ' ').trim().toLowerCase();
const digest = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
function bounded(text: string, limit: number) {
  const value = text.slice(0, limit);
  return /[\uD800-\uDBFF]$/u.test(value) ? value.slice(0, -1) : value;
}
function snippet(text: string, query: string) {
  const display = text.replace(/\s+/gu, ' ').trim();
  const position = folded(display).indexOf(folded(query));
  let original = 0;
  let lowered = 0;
  // Case conversion can change UTF-16 length (for example capital dotted I). Map the match back to original text.
  if (position > 0)
    for (const point of display) {
      if (lowered >= position) break;
      lowered += point.toLowerCase().length;
      original += point.length;
    }
  let start = Math.max(0, original - 80);
  if (start && /[\uDC00-\uDFFF]/u.test(display[start])) start++;
  const available = SEARCH_LIMITS.snippetCharacters - (start ? 1 : 0);
  let body = bounded(display.slice(start), available);
  const more = start + body.length < display.length;
  if (more) body = bounded(body, available - 1) + '…';
  return { snippet: (start ? '…' : '') + body, snippetTruncated: start > 0 || more };
}

/** Saved app sources only. Owner union is a UI privilege, never a caller-selected executor grant. */
export class SavedSearch {
  constructor(private readonly store: AppStore) {
    store.db.function('app_search_fold', { deterministic: true }, (value: unknown) =>
      folded(typeof value === 'string' ? value : ''),
    );
    store.db.exec('CREATE INDEX IF NOT EXISTS app_threads_agent ON app_threads(agent_id)');
  }
  private actor(runId: string) {
    this.store.claims.assertWorker(runId);
    const run = this.store.run(runId);
    if (
      run.status !== 'running' ||
      run.origin === 'return' ||
      this.store.agent(run.agentId).status !== 'active'
    )
      throw new AppError(403, 'This run cannot search saved sources');
    return run;
  }
  pageForRun(runId: string, input: unknown) {
    const run = this.actor(runId);
    return this.page(searchFieldsSchema.parse(input), run.agentId);
  }
  page(input: Fields, actorId?: string) {
    const fields = searchRequestSchema.parse(input);
    const agentId = actorId ?? fields.agentId;
    if (agentId) this.store.agent(agentId);
    const limit = actorId ? SEARCH_LIMITS.modelPage : SEARCH_LIMITS.ownerPage;
    const query = folded(fields.query);
    if (!query) throw new AppError(400, 'Enter a search query');
    const table =
      fields.type === 'messages'
        ? 'app_messages'
        : fields.type === 'threads'
          ? 'app_threads'
          : 'app_artifacts';
    const namespace = digest({
      installation: this.store.installationId,
      actor: actorId ?? 'owner',
      agentId: agentId ?? null,
      type: fields.type,
      query,
    });
    let before: number | null = null;
    if (fields.before)
      try {
        const cursor = JSON.parse(Buffer.from(fields.before, 'base64url').toString('utf8'));
        if (
          cursor.scope !== namespace ||
          typeof cursor.id !== 'string' ||
          !/^[a-f0-9-]{36}$/u.test(cursor.id)
        )
          throw Error();
        const source = this.store.db
          .prepare(
            fields.type === 'messages'
              ? `SELECT s.rowid AS ordinal,t.agent_id FROM app_messages s JOIN app_threads t ON t.id=s.thread_id WHERE s.id=?`
              : `SELECT rowid AS ordinal,agent_id FROM ${table} WHERE id=?`,
          )
          .get(cursor.id) as { ordinal: number; agent_id: string } | undefined;
        if (!source || (agentId && source.agent_id !== agentId)) throw Error();
        before = source.ordinal;
      } catch {
        throw new AppError(400, 'Search cursor belongs to a different query, source or identity');
      }
    const select =
      fields.type === 'messages'
        ? `SELECT s.rowid AS ordinal,s.id,t.agent_id,a.name AS agent_name,t.id AS thread_id,k.id AS task_id,s.run_id,s.id AS message_id,NULL AS version_id,s.role,t.title,s.content AS body,s.created_at
      FROM app_messages s JOIN app_threads t ON t.id=s.thread_id JOIN app_agents a ON a.id=t.agent_id LEFT JOIN app_tasks k ON k.thread_id=t.id
      WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=t.agent_id) AND NOT EXISTS (SELECT 1 FROM app_deleted_messages dm WHERE dm.message_id=s.id) AND s.role IN ('user','assistant','assignment','guidance','coordination')${this.store.hasBrowserHandoffsTable() ? " AND NOT (s.role='user' AND s.run_id IS NOT NULL AND EXISTS (SELECT 1 FROM app_browser_handoffs h WHERE h.resumed_run_id=s.run_id))" : ''} AND (? IS NULL OR t.agent_id=?) AND instr(app_search_fold(s.content),?)>0 AND (? IS NULL OR s.rowid<?) ORDER BY s.rowid DESC LIMIT ?`
        : fields.type === 'threads'
          ? `SELECT s.rowid AS ordinal,s.id,s.agent_id,a.name AS agent_name,s.id AS thread_id,k.id AS task_id,NULL AS run_id,NULL AS message_id,NULL AS version_id,NULL AS role,s.title,COALESCE(k.brief,'') AS body,s.created_at
      FROM app_threads s JOIN app_agents a ON a.id=s.agent_id LEFT JOIN app_tasks k ON k.thread_id=s.id
      WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=s.agent_id) AND (? IS NULL OR s.agent_id=?) AND instr(app_search_fold(s.title||' '||COALESCE(k.brief,'')),?)>0 AND (? IS NULL OR s.rowid<?) ORDER BY s.rowid DESC LIMIT ?`
          : `SELECT s.rowid AS ordinal,s.id,s.agent_id,a.name AS agent_name,v.thread_id,k.id AS task_id,v.run_id,NULL AS message_id,v.id AS version_id,NULL AS role,v.name AS title,v.name AS body,v.created_at
      FROM app_artifacts s JOIN app_artifact_versions v ON v.id=s.latest_version_id JOIN app_agents a ON a.id=s.agent_id LEFT JOIN app_tasks k ON k.thread_id=v.thread_id
      WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=s.agent_id) AND (? IS NULL OR s.agent_id=?) AND instr(app_search_fold(v.name),?)>0 AND (? IS NULL OR s.rowid<?) ORDER BY s.rowid DESC LIMIT ?`;
    const rows = this.store.db
      .prepare(select)
      .all(agentId ?? null, agentId ?? null, query, before, before, limit + 1) as Row[];
    const results = [];
    let bytes = 2048;
    for (const row of rows.slice(0, limit)) {
      const hit = {
        id: row.id,
        kind:
          fields.type === 'messages'
            ? ('message' as const)
            : fields.type === 'threads'
              ? ('thread' as const)
              : ('file' as const),
        agentId: row.agent_id,
        agentName: row.agent_name,
        threadId: row.thread_id,
        taskId: row.task_id,
        runId: row.run_id,
        messageId: row.message_id,
        artifactVersionId: row.version_id,
        role: row.role,
        title: bounded(row.title, SEARCH_LIMITS.titleCharacters),
        ...snippet(row.body || row.title, fields.query),
        createdAt: row.created_at,
        availability: row.version_id
          ? (this.store.artifacts.version(row.version_id).availability as
              'available' | 'unavailable')
          : null,
      };
      const size = Buffer.byteLength(JSON.stringify(hit));
      if (
        bytes + size >
        (actorId ? SEARCH_LIMITS.modelResultBytes : SEARCH_LIMITS.ownerResultBytes)
      )
        break;
      results.push(hit);
      bytes += size;
    }
    if (rows.length && !results.length)
      throw new AppError(500, 'One saved-source record exceeds the supported search page size');
    const last = results.length ? rows[results.length - 1] : null;
    return {
      scope: {
        mode: agentId ? ('identity' as const) : ('owner' as const),
        agentId: agentId ?? null,
      },
      query: fields.query,
      type: fields.type,
      results,
      nextBefore:
        last && rows.length > results.length
          ? Buffer.from(JSON.stringify({ scope: namespace, id: last.id })).toString('base64url')
          : null,
    };
  }
}
