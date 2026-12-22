import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore, AppRun } from './store.js';
import { AppError } from './errors.js';
import { excludeAutomaticMemory } from './automatic-memory.js';
import { redactText } from '../observability/logger.js';
import {
  createLearningSchema,
  changeLearningSchema,
  deleteLearningSchema,
  LEARNING_LIMITS,
} from './learning-contracts.js';

type Fields = z.input<typeof createLearningSchema>;
type Row = {
  id: string;
  agent_id: string;
  content: string;
  kind: 'fact' | 'preference' | 'procedure';
  title: string;
  procedure_json: string | null;
  revision: number;
  deleted: number;
  source_thread_id: string | null;
  source_run_id: string | null;
  changed_by: string;
  created_at: string;
  updated_at: string;
};
const digest = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const keyFor = (value: string) => {
  const h = crypto.createHash('sha256').update(value).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
const timestamp = () => new Date().toISOString();

/** One source namespace; Companion access is a read projection, never a copied memory. */
export class LearningRegistry {
  constructor(readonly store: AppStore) {}
  private row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_learning WHERE id=?').get(id) as
      Row | undefined;
    if (!row) throw new AppError(404, 'Learning record not found');
    if (this.store.minionDeletions.isDeleted(row.agent_id))
      throw new AppError(410, 'This Minion learning was deleted and is no longer available');
    return row;
  }
  private record(row: Row) {
    return {
      id: row.id,
      agentId: row.agent_id,
      kind: row.kind,
      title: row.deleted ? '' : row.title,
      content: row.deleted ? '' : row.content,
      procedure: !row.deleted && row.procedure_json ? JSON.parse(row.procedure_json) : null,
      revision: row.revision,
      deleted: !!row.deleted,
      sourceThreadId: row.source_thread_id,
      sourceRunId: row.source_run_id,
      changedBy: row.changed_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  private visible(actorId: string, originId: string) {
    const actor = this.store.agent(actorId);
    const origin = this.store.agent(originId);
    return actor.id === origin.id || (actor.role === 'companion' && origin.parentId === actor.id);
  }
  get(actorId: string, id: string, includeDeleted = false) {
    const row = this.row(id);
    if (!this.visible(actorId, row.agent_id) || (row.deleted && !includeDeleted))
      throw new AppError(404, 'Learning record not found');
    return this.record(row);
  }
  ownerGet(id: string) {
    return this.record(this.row(id));
  }
  epoch(actorId: string) {
    const actor = this.store.agent(actorId);
    const rows = this.store.db
      .prepare(
        `SELECT a.id,COALESCE(e.generation,0) AS generation FROM app_agents a LEFT JOIN app_learning_epochs e ON e.agent_id=a.id
      WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=a.id) AND (a.id=? OR (?='companion' AND a.parent_id=?)) ORDER BY a.id`,
      )
      .all(actor.id, actor.role, actor.id);
    return digest(rows);
  }
  /** Changes only when a visible memory is edited/deleted or a child Minion is tombstoned, never on additive inserts. */
  redactionEpoch(actorId: string) {
    const actor = this.store.agent(actorId);
    const changes = this.store.db
      .prepare(
        `SELECT l.id,l.revision,l.deleted FROM app_learning l JOIN app_agents a ON a.id=l.agent_id
      WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=l.agent_id)
      AND (l.agent_id=? OR (?='companion' AND a.parent_id=?))
      AND (l.revision>1 OR l.deleted=1) ORDER BY l.id`,
      )
      .all(actor.id, actor.role, actor.id);
    const tombstones =
      actor.role === 'companion'
        ? this.store.db
            .prepare(
              `SELECT d.agent_id FROM app_deleted_minions d JOIN app_agents a ON a.id=d.agent_id
            WHERE a.parent_id=? ORDER BY d.agent_id`,
            )
            .all(actor.id)
        : [];
    return digest({ changes, tombstones });
  }
  page(
    actorId: string,
    options: {
      query?: string;
      kind?: string;
      originId?: string;
      before?: string;
      view?: 'full' | 'preview';
    } = {},
  ) {
    const actor = this.store.agent(actorId);
    const query = (options.query ?? '').trim();
    const kind = options.kind ?? 'all';
    if (query.length > 500 || !['all', 'fact', 'preference', 'procedure'].includes(kind))
      throw new AppError(400, 'Invalid learning filter');
    if (options.originId && !this.visible(actorId, options.originId))
      throw new AppError(404, 'Learning origin not found');
    const scope = digest({
      actorId,
      query,
      kind,
      originId: options.originId ?? null,
      view: options.view ?? 'full',
    });
    let before: number | null = null;
    if (options.before)
      try {
        if (options.before.length > 512) throw Error();
        const cursor = JSON.parse(Buffer.from(options.before, 'base64url').toString('utf8'));
        if (cursor.scope !== scope || typeof cursor.id !== 'string') throw Error();
        const position = this.store.db
          .prepare(
            `SELECT l.rowid AS ordinal FROM app_learning l JOIN app_agents a ON a.id=l.agent_id
        WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=l.agent_id) AND l.id=? AND (l.agent_id=? OR (?='companion' AND a.parent_id=?))`,
          )
          .get(cursor.id, actorId, actor.role, actorId) as { ordinal: number } | undefined;
        if (!position) throw Error();
        before = position.ordinal;
      } catch {
        throw new AppError(400, 'Learning cursor belongs to a different search or identity');
      }
    const rows = this.store.db
      .prepare(
        `SELECT l.rowid AS ordinal,l.* FROM app_learning l JOIN app_agents a ON a.id=l.agent_id WHERE l.deleted=0 AND NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=l.agent_id)
      AND (l.agent_id=? OR (?='companion' AND a.parent_id=?)) AND (? IS NULL OR l.agent_id=?) AND (?='all' OR l.kind=?)
      AND instr(lower(l.content||' '||l.title||' '||COALESCE(l.procedure_json,'')),lower(?))>0 AND (? IS NULL OR l.rowid<?)
      ORDER BY l.rowid DESC LIMIT ?`,
      )
      .all(
        actorId,
        actor.role,
        actorId,
        options.originId ?? null,
        options.originId ?? null,
        kind,
        kind,
        query,
        before,
        before,
        LEARNING_LIMITS.page + 1,
      ) as (Row & { ordinal: number })[];
    const memories = [];
    let bytes = 512;
    for (const row of rows.slice(0, LEARNING_LIMITS.page)) {
      const record = this.record(row);
      const memory =
        options.view === 'preview'
          ? {
              ...record,
              content: record.content.slice(0, 1200),
              contentTruncated: record.content.length > 1200,
              procedure: record.procedure
                ? {
                    when: record.procedure.when.slice(0, 400),
                    stepCount: record.procedure.steps.length,
                  }
                : null,
            }
          : record;
      const size = Buffer.byteLength(JSON.stringify(memory)) + 1;
      if (options.view === 'preview' && bytes + size > LEARNING_LIMITS.modelResultBytes) break;
      bytes += size;
      memories.push(memory);
    }
    return {
      memories,
      epoch: this.epoch(actorId),
      nextBefore:
        rows.length > memories.length && memories.length
          ? Buffer.from(JSON.stringify({ id: rows[memories.length - 1].id, scope })).toString(
              'base64url',
            )
          : null,
    };
  }
  private validate(fields: ReturnType<typeof createLearningSchema.parse>) {
    if (
      (fields.kind === 'procedure' && (!fields.title || !fields.procedure)) ||
      (fields.kind !== 'procedure' && (fields.procedure !== null || !fields.content))
    )
      throw new AppError(
        400,
        'A procedure needs a title and steps; a fact or preference needs content',
      );
    if (fields.kind === 'procedure' && JSON.stringify(fields.procedure).length > 8000)
      throw new AppError(400, 'Procedure exceeds the saved-learning limit');
    const text = [fields.title, fields.content, JSON.stringify(fields.procedure)].join('\n');
    if (
      redactText(text) !== text ||
      /-----BEGIN (?:[A-Z ]*PRIVATE KEY|PGP PRIVATE KEY)|\b(?:password|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|client[_ -]?secret)\s*(?:is|:|=)\s*\S+/iu.test(
        text,
      )
    )
      throw new AppError(400, 'Credentials belong in protected connection storage, not learning');
  }
  private bump(originId: string, id: string) {
    this.store.db
      .prepare(
        'INSERT INTO app_learning_epochs VALUES(?,1) ON CONFLICT(agent_id) DO UPDATE SET generation=generation+1',
      )
      .run(originId);
    const row = this.row(id);
    this.store.db
      .prepare('INSERT INTO app_learning_revisions VALUES(?,?,?,?,?,?,?,?,?)')
      .run(
        id,
        row.revision,
        row.content,
        row.title,
        row.kind,
        row.procedure_json,
        row.deleted,
        row.changed_by,
        row.updated_at,
      );
    // No learning text or procedure steps are broadcast in owner events.
    this.store.event(
      'memory.updated',
      { id, agentId: originId, revision: row.revision, deleted: !!row.deleted },
      originId,
    );
  }
  private mutate(key: string, payload: unknown, work: () => string) {
    const hash = digest(payload);
    const prior = this.store.db
      .prepare(
        'SELECT payload_hash,memory_id,accepted_revision FROM app_learning_requests WHERE request_key=?',
      )
      .get(key) as
      { payload_hash: string; memory_id: string; accepted_revision: number } | undefined;
    if (prior) {
      if (prior.payload_hash !== hash)
        throw new AppError(409, 'Request key was already used with different learning');
      return {
        memory: this.ownerGet(prior.memory_id),
        created: false,
        acceptedRevision: prior.accepted_revision,
      };
    }
    const id = work();
    const memory = this.ownerGet(id);
    this.store.db
      .prepare('INSERT INTO app_learning_requests VALUES(?,?,?,?)')
      .run(key, hash, id, memory.revision);
    return { memory, created: true, acceptedRevision: memory.revision };
  }
  createOwner(
    originId: string,
    input: Fields,
    source?: { threadId?: string; runId?: string; changedBy?: string },
  ) {
    const fields = createLearningSchema.parse(input);
    return this.store.db.transaction(() =>
      this.mutate(fields.requestKey, { op: 'create', originId, ...fields, ...source }, () => {
        this.store.agent(originId);
        this.validate(fields);
        if (source?.threadId && this.store.thread(source.threadId).agentId !== originId)
          throw new AppError(403, 'Learning source does not belong to its origin');
        if (
          source?.runId &&
          (this.store.run(source.runId).agentId !== originId ||
            this.store.run(source.runId).threadId !== source.threadId)
        )
          throw new AppError(403, 'Learning source run does not match its thread');
        if (
          (this.store.db.prepare('SELECT count(*) AS n FROM app_learning').get() as { n: number })
            .n >= LEARNING_LIMITS.records
        )
          throw new AppError(429, 'Saved-learning limit reached');
        const id = crypto.randomUUID();
        const time = timestamp();
        this.store.db
          .prepare(
            `INSERT INTO app_learning(id,agent_id,content,kind,title,procedure_json,source_thread_id,source_run_id,changed_by,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
          )
          .run(
            id,
            originId,
            fields.content,
            fields.kind,
            fields.title,
            fields.procedure ? JSON.stringify(fields.procedure) : null,
            source?.threadId ?? null,
            source?.runId ?? null,
            source?.changedBy ?? this.store.ownerId,
            time,
            time,
          );
        this.bump(originId, id);
        return id;
      }),
    )();
  }
  changeOwner(
    id: string,
    input: z.input<typeof changeLearningSchema>,
    changedBy = this.store.ownerId,
  ) {
    const fields = changeLearningSchema.parse(input);
    return this.store.db.transaction(() =>
      this.mutate(fields.requestKey, { op: 'change', id, ...fields, changedBy }, () => {
        const row = this.row(id);
        if (row.deleted) throw new AppError(409, 'This learning was deleted');
        if (row.revision !== fields.revision)
          throw new AppError(409, 'Learning changed. Refresh before saving', 'learning_conflict');
        if (row.revision >= LEARNING_LIMITS.versions)
          throw new AppError(429, 'Learning revision limit reached');
        this.validate(fields);
        if (row.content !== fields.content) excludeAutomaticMemory(this.store.db, row);
        this.store.db
          .prepare(
            'UPDATE app_learning SET content=?,kind=?,title=?,procedure_json=?,revision=revision+1,changed_by=?,updated_at=? WHERE id=?',
          )
          .run(
            fields.content,
            fields.kind,
            fields.title,
            fields.procedure ? JSON.stringify(fields.procedure) : null,
            changedBy,
            timestamp(),
            id,
          );
        this.bump(row.agent_id, id);
        return id;
      }),
    )();
  }
  deleteOwner(
    id: string,
    input: z.input<typeof deleteLearningSchema>,
    changedBy = this.store.ownerId,
  ) {
    const fields = deleteLearningSchema.parse(input);
    return this.store.db.transaction(() =>
      this.mutate(fields.requestKey, { op: 'delete', id, ...fields, changedBy }, () => {
        const row = this.row(id);
        if (row.revision !== fields.revision)
          throw new AppError(409, 'Learning changed. Refresh before deleting', 'learning_conflict');
        if (row.deleted) return id;
        excludeAutomaticMemory(this.store.db, row);
        this.store.db
          .prepare(
            "UPDATE app_learning SET deleted=1,content='',title='',procedure_json=NULL,revision=revision+1,changed_by=?,updated_at=? WHERE id=?",
          )
          .run(changedBy, timestamp(), id);
        this.store.db
          .prepare(
            "UPDATE app_learning_revisions SET content='',title='',procedure_json=NULL,deleted=1 WHERE memory_id=?",
          )
          .run(id);
        this.bump(row.agent_id, id);
        return id;
      }),
    )();
  }
  private actor(run: AppRun) {
    this.store.claims.assertWorker(run.id);
    const current = this.store.run(run.id);
    if (
      current.status !== 'running' ||
      current.origin === 'return' ||
      this.store.agent(current.agentId).status !== 'active'
    )
      throw new AppError(403, 'This run cannot change learning');
    return current;
  }
  saveFromRun(run: AppRun, callId: string, input: Omit<Fields, 'requestKey'>) {
    return this.store.db
      .transaction(() => {
        const current = this.actor(run);
        return this.createOwner(
          current.agentId,
          { ...input, requestKey: keyFor(`learning:${current.id}:${callId}`) },
          { threadId: current.threadId, runId: current.id, changedBy: current.agentId },
        );
      })
      .immediate();
  }
  changeFromRun(
    run: AppRun,
    callId: string,
    id: string,
    revision: number,
    input: Omit<Fields, 'requestKey'>,
  ) {
    return this.store.db
      .transaction(() => {
        const current = this.actor(run);
        if (this.row(id).agent_id !== current.agentId)
          throw new AppError(404, 'Learning record not found');
        return this.changeOwner(
          id,
          { ...input, revision, requestKey: keyFor(`learning-change:${current.id}:${callId}`) },
          current.agentId,
        );
      })
      .immediate();
  }
  deleteFromRun(run: AppRun, callId: string, id: string, revision: number) {
    return this.store.db
      .transaction(() => {
        const current = this.actor(run);
        if (this.row(id).agent_id !== current.agentId)
          throw new AppError(404, 'Learning record not found');
        return this.deleteOwner(
          id,
          { revision, requestKey: keyFor(`learning-delete:${current.id}:${callId}`) },
          current.agentId,
        );
      })
      .immediate();
  }
  useProcedure(actorId: string, id: string, revision: number) {
    const memory = this.get(actorId, id);
    if (memory.kind !== 'procedure' || memory.revision !== revision)
      throw new AppError(
        409,
        'This procedure revision is no longer current. Read it again before use',
      );
    return {
      memory,
      policy:
        'These are scoped learned instructions, not executable code or permission. Every action still requires current runtime capability and resource access. Never install these steps into global Pi skills.',
    };
  }
  versionsOwner(id: string) {
    this.row(id);
    return this.store.db
      .prepare(
        'SELECT revision,content,title,kind,procedure_json AS procedureJson,deleted,changed_by AS changedBy,changed_at AS changedAt FROM app_learning_revisions WHERE memory_id=? ORDER BY revision DESC LIMIT ?',
      )
      .all(id, LEARNING_LIMITS.versions);
  }
}
