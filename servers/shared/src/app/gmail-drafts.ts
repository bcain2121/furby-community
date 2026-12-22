import { projectReceipt } from './sent-evidence.js';
import crypto from 'node:crypto';
import type { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { canPresentChatAction } from './chat-action-scope.js';
import { rejectAuthChatInput } from './auth-input-policy.js';
import {
  gmailContentSchema,
  gmailPacket,
  normalizeMessageContent,
  GMAIL_LIMITS,
  type GmailContent,
  type GmailPacket,
} from './gmail-message.js';
import {
  GMAIL_ACTION_LIMITS,
  type createGmailDraftSchema,
  type editGmailDraftSchema,
  type gmailRevisionRequestSchema,
} from './gmail-draft-contracts.js';
const hash = (value: unknown) =>
  crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const now = () => new Date().toISOString();
interface Row {
  id: string;
  agent_id: string;
  thread_id: string;
  run_id: string | null;
  source_kind: 'owner' | 'agent';
  revision: number;
  status: 'pending' | 'dismissed' | 'locked';
  action_id: string | null;
  created_at: string;
  updated_at: string;
}
interface Revision {
  content_json: string;
  content_hash: string;
}
/** Local structured data only. No Google client, credentials, network or execution capability. */
export class GmailDrafts {
  constructor(readonly store: AppStore) {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS app_gmail_drafts(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES app_agents(id),thread_id TEXT NOT NULL REFERENCES app_threads(id),run_id TEXT REFERENCES app_runs(id),source_kind TEXT NOT NULL,
      revision INTEGER NOT NULL,status TEXT NOT NULL,action_id TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_gmail_draft_revisions(draft_id TEXT NOT NULL REFERENCES app_gmail_drafts(id),revision INTEGER NOT NULL,content_json TEXT NOT NULL,content_hash TEXT NOT NULL,created_at TEXT NOT NULL,PRIMARY KEY(draft_id,revision));
    CREATE TABLE IF NOT EXISTS app_gmail_draft_requests(request_key TEXT PRIMARY KEY,payload_hash TEXT NOT NULL,draft_id TEXT NOT NULL REFERENCES app_gmail_drafts(id),revision INTEGER NOT NULL);`);
  }
  row(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_gmail_drafts WHERE id=?').get(id) as
      Row | undefined;
    if (!row) throw new AppError(404, 'Gmail draft was not found');
    if (this.store.minionDeletions.isDeleted(row.agent_id))
      throw new AppError(410, 'This Minion draft was deleted and is no longer available');
    return row;
  }
  get(id: string, revision?: number) {
    const row = this.row(id);
    const version = this.store.db
      .prepare('SELECT * FROM app_gmail_draft_revisions WHERE draft_id=? AND revision=?')
      .get(id, revision ?? row.revision) as Revision | undefined;
    if (!version) throw new AppError(404, 'Gmail draft revision was not found');
    const content = normalizeMessageContent(JSON.parse(version.content_json));
    return {
      id,
      revision: revision ?? row.revision,
      status: row.status,
      source: {
        kind: row.source_kind,
        agentId: row.agent_id,
        threadId: row.thread_id,
        runId: row.run_id,
        taskId: this.store.thread(row.thread_id).taskId ?? null,
      },
      content,
      contentHash: version.content_hash,
      attachments: content.attachmentVersionIds.map((id) => this.store.artifacts.version(id)),
      actionId: row.action_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }
  private summary(id: string) {
    const value = this.get(id);
    const { content, attachments, ...rest } = value;
    return {
      ...rest,
      subject: content.subject,
      account: content.account,
      to: content.to,
      excerpt: content.body.slice(0, 160),
    };
  }
  page(agentId?: string, before?: string) {
    if (agentId) this.store.agent(agentId);
    let cursor: number | undefined;
    if (before) {
      const row = this.store.db
        .prepare('SELECT rowid AS n,agent_id FROM app_gmail_drafts WHERE id=?')
        .get(before) as { n: number; agent_id: string } | undefined;
      if (!row || (agentId && row.agent_id !== agentId))
        throw new AppError(400, 'Draft cursor belongs to a different scope');
      cursor = row.n;
    }
    const rows = this.store.db
      .prepare(
        `SELECT id FROM app_gmail_drafts WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_gmail_drafts.agent_id) AND (? IS NULL OR agent_id=?) AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?`,
      )
      .all(
        agentId ?? null,
        agentId ?? null,
        cursor ?? null,
        cursor ?? null,
        GMAIL_ACTION_LIMITS.page + 1,
      ) as { id: string }[];
    return {
      drafts: rows.slice(0, GMAIL_ACTION_LIMITS.page).map((row) => this.summary(row.id)),
      nextBefore:
        rows.length > GMAIL_ACTION_LIMITS.page ? rows[GMAIL_ACTION_LIMITS.page - 1].id : null,
    };
  }
  byRun(runId: string) {
    const rows = this.store.db
      .prepare('SELECT id FROM app_gmail_drafts WHERE run_id=? ORDER BY rowid LIMIT 21')
      .all(runId) as { id: string }[];
    return {
      drafts: rows.slice(0, 20).map((row) => this.summary(row.id)),
      truncated: rows.length > 20,
    };
  }
  private actor(runId: string) {
    this.store.claims.assertWorker(runId);
    const run = this.store.run(runId);
    if (
      run.status !== 'running' ||
      run.origin === 'return' ||
      this.store.peers.workForRun(runId) ||
      this.store.agent(run.agentId).status !== 'active'
    )
      throw new AppError(403, 'This run cannot prepare Gmail drafts');
    return run;
  }
  forRun(runId: string, id: string) {
    const run = this.actor(runId);
    const row = this.row(id);
    const actor = this.store.agent(run.agentId);
    const source = this.store.agent(row.agent_id);
    if (row.agent_id !== actor.id && !(actor.role === 'companion' && source.parentId === actor.id))
      throw new AppError(404, 'Gmail draft was not found');
    const actionReceipt = row.action_id
      ? this.store.db
          .prepare(
            'SELECT id,revision,status,message_id AS messageId,reason,confirmed_at AS confirmedAt,checked_at AS checkedAt,check_reason AS checkReason FROM app_gmail_actions WHERE id=?',
          )
          .get(row.action_id)
      : null;
    return {
      ...this.get(id),
      actionReceipt: actionReceipt ? projectReceipt(this.store, actionReceipt as {
        id: string;
        revision: number;
        status: string;
        messageId: string | null;
        confirmedAt: string | null;
        checkedAt: string | null;
        reason: string | null;
        checkReason: string | null;
      }) : null,
    };
  }
  createFromRun(runId: string, callId: string, input: z.input<typeof gmailContentSchema>) {
    const run = this.actor(runId);
    const fields = this.validate(input, false);
    return this.create(
      run.threadId,
      fields,
      'agent',
      run.id,
      'run:' + run.id + ':' + callId,
      () => {
        this.actor(runId);
        for (const versionId of fields.attachmentVersionIds) {
          const version = this.store.artifacts.version(versionId);
          if (version.agentId !== run.agentId) {
            const ref = this.store.db
              .prepare(
                "SELECT 1 FROM app_thread_artifact_refs WHERE thread_id=? AND version_id=? AND status='active'",
              )
              .get(run.threadId, versionId);
            if (!ref) throw new AppError(404, 'This conversation cannot attach that file version');
          }
        }
      },
    );
  }
  createForOwner(input: z.input<typeof createGmailDraftSchema>) {
    return this.create(
      input.threadId,
      this.validate(input.content, false),
      'owner',
      null,
      input.requestKey,
      () => {
        if (this.store.agent(this.store.thread(input.threadId).agentId).status === 'archived')
          throw new AppError(409, 'Restore the source identity before preparing a new draft');
      },
    );
  }
  private validate(input: z.input<typeof gmailContentSchema>, checkFiles = true) {
    const fields = normalizeMessageContent(input);
    rejectAuthChatInput(
      [fields.subject, fields.contextSummary, fields.body].filter(Boolean).join('\n'),
    );
    if (checkFiles) {
      const files = fields.attachmentVersionIds.map((id) => this.store.artifacts.version(id));
      if (
        files.some((file) => file.availability !== 'available') ||
        files.reduce((sum, file) => sum + file.bytes, 0) > GMAIL_LIMITS.attachmentBytes
      )
        throw new AppError(
          422,
          'Select available exact attachment versions totaling at most 6 MiB',
        );
    }
    return fields;
  }
  private replay(key: string, payloadHash: string) {
    const row = this.store.db
      .prepare('SELECT * FROM app_gmail_draft_requests WHERE request_key=?')
      .get(key) as { payload_hash: string; draft_id: string; revision: number } | undefined;
    if (row && row.payload_hash !== payloadHash)
      throw new AppError(409, 'This draft request key was used with different content');
    return row
      ? { draft: this.get(row.draft_id), acceptedRevision: row.revision, replayed: true }
      : null;
  }
  private count(table: 'app_gmail_drafts' | 'app_gmail_draft_revisions', limit: number) {
    if (
      (this.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n >=
      limit
    )
      throw new AppError(429, 'Gmail draft history limit reached; existing drafts are retained');
  }
  private create(
    threadId: string,
    content: GmailContent,
    kind: 'owner' | 'agent',
    runId: string | null,
    key: string,
    authorize: () => unknown,
  ) {
    const thread = this.store.thread(threadId);
    const payloadHash = hash({ kind, threadId, runId, content });
    return this.store.db
      .transaction(() => {
        const replay = this.replay(key, payloadHash);
        if (replay) return replay;
        authorize();
        this.validate(content);
        this.count('app_gmail_drafts', GMAIL_ACTION_LIMITS.drafts);
        this.count('app_gmail_draft_revisions', GMAIL_ACTION_LIMITS.revisions);
        const id = crypto.randomUUID();
        const at = now();
        this.store.db
          .prepare('INSERT INTO app_gmail_drafts VALUES(?,?,?,?,?,?,?,NULL,?,?)')
          .run(id, thread.agentId, thread.id, runId, kind, 1, 'pending', at, at);
        this.version(id, 1, content);
        this.store.db
          .prepare('INSERT INTO app_gmail_draft_requests VALUES(?,?,?,?)')
          .run(key, payloadHash, id, 1);
        this.store.event(
          'gmail.draft',
          { id, revision: 1, status: 'pending' },
          thread.agentId,
          thread.id,
          runId ?? undefined,
        );
        return { draft: this.get(id), acceptedRevision: 1, replayed: false };
      })
      .immediate();
  }
  private version(id: string, revision: number, content: GmailContent) {
    this.store.db
      .prepare('INSERT INTO app_gmail_draft_revisions VALUES(?,?,?,?,?)')
      .run(id, revision, JSON.stringify(content), hash(content), now());
  }
  reviseTextFromRun(
    runId: string, callId: string, id: string, revision: number,
    body: string | undefined, subject: string | undefined,
  ) {
    const run = this.actor(runId);
    const thread = this.store.thread(run.threadId);
    if (run.origin !== 'owner' || thread.kind !== 'main' || this.store.watchAnalysis.forRun(runId))
      throw new AppError(403, 'Revise a saved draft in the active owner chat');
    const draft = this.forRun(runId, id);
    if (!canPresentChatAction(this.store, run.threadId, draft.source.threadId, draft.source.agentId))
      throw new AppError(404, 'Gmail draft was not found in this conversation');
    // Rebuild from the exact accepted revision, not a newer owner edit, on replay.
    const previous = this.get(id, revision);
    if (subject !== undefined && previous.content.format !== 'email')
      throw new AppError(422, 'Only email drafts have editable subject lines');
    return this.store.db.transaction(() => {
      const saved = this.edit(id, {
        revision,
        requestKey: 'draft-edit:' + runId + ':' + callId,
        content: {
          ...previous.content,
          body: body ?? previous.content.body,
          subject: subject ?? previous.content.subject,
        },
      });
      this.store.chatInteractions.repostFromRun(runId, 'draft-edit:' + callId, {
        kind: 'message-draft', id: draft.id,
      });
      return saved;
    }).immediate();
  }
  edit(id: string, input: z.input<typeof editGmailDraftSchema>) {
    const content = this.validate(input.content, false);
    const payloadHash = hash({ operation: 'edit', id, revision: input.revision, content });
    return this.store.db
      .transaction(() => {
        const replay = this.replay(input.requestKey, payloadHash);
        if (replay) return replay;
        const row = this.row(id);
        if (row.status !== 'pending' || row.revision !== input.revision)
          throw new AppError(
            409,
            'Draft changed or is no longer editable. Compare its current saved revision',
          );
        this.validate(content);
        this.count('app_gmail_draft_revisions', GMAIL_ACTION_LIMITS.revisions);
        const revision = row.revision + 1;
        this.version(id, revision, content);
        this.store.db
          .prepare('UPDATE app_gmail_drafts SET revision=?,updated_at=? WHERE id=?')
          .run(revision, now(), id);
        this.store.db
          .prepare('INSERT INTO app_gmail_draft_requests VALUES(?,?,?,?)')
          .run(input.requestKey, payloadHash, id, revision);
        this.store.event(
          'gmail.draft',
          { id, revision, status: 'pending' },
          row.agent_id,
          row.thread_id,
        );
        return { draft: this.get(id), acceptedRevision: revision, replayed: false };
      })
      .immediate();
  }
  dismiss(id: string, input: z.infer<typeof gmailRevisionRequestSchema>) {
    const payloadHash = hash({ operation: 'dismiss', id, revision: input.revision });
    return this.store.db
      .transaction(() => {
        const replay = this.replay(input.requestKey, payloadHash);
        if (replay) return replay;
        const row = this.row(id);
        if (row.status !== 'pending' || row.revision !== input.revision)
          throw new AppError(
            409,
            'Draft changed or has an action receipt. Refresh before dismissing',
          );
        this.store.db
          .prepare("UPDATE app_gmail_drafts SET status='dismissed',updated_at=? WHERE id=?")
          .run(now(), id);
        this.store.db
          .prepare('INSERT INTO app_gmail_draft_requests VALUES(?,?,?,?)')
          .run(input.requestKey, payloadHash, id, row.revision);
        this.store.event(
          'gmail.draft',
          { id, revision: row.revision, status: 'dismissed' },
          row.agent_id,
          row.thread_id,
        );
        return { draft: this.get(id), acceptedRevision: row.revision, replayed: false };
      })
      .immediate();
  }
  async packet(
    id: string,
    revision: number,
    operationId: string,
    at: string,
    authorize: () => void,
  ): Promise<GmailPacket> {
    const value = this.get(id, revision);
    const files = [];
    for (const version of value.attachments) {
      authorize();
      const bytes = await this.store.artifacts.read(version.id);
      authorize();
      files.push({
        versionId: version.id,
        name: version.name,
        mime: version.mime,
        bytes,
        sha256: version.sha256,
      });
    }
    authorize();
    return gmailPacket(value.content, files, operationId, at);
  }
}
