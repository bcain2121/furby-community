import crypto from 'node:crypto';
import { z } from 'zod';
import type { AppStore } from './store.js';
import type { AppTasks } from './tasks.js';
import { redactText } from '../observability/logger.js';
import { AppError } from './errors.js';
import { stableOperationId } from './access.js';
import { canPresentChatAction } from './chat-action-scope.js';
import {
  presentCustomCardSchema,
  respondCustomCardSchema,
  type customCardActionSchema,
  type customCardBlockSchema,
} from './custom-card-contracts.js';

const fileShareTaskSchema = z.object({
  title: z.string().trim().min(1).max(160),
  brief: z.string().trim().min(1).max(4000),
}).strict();
export const prepareFileShareSchema = z.object({
  versionId: z.uuid(),
  recipientId: z.uuid(),
  task: fileShareTaskSchema.optional(),
}).strict();

export const prepareMinionChatReviewSchema = z.object({
  recipientId: z.uuid(),
  question: z.string().trim().min(1).max(1000),
}).strict();

type MinionChatReview = {
  recipient_id: string;
  thread_id: string;
  question: string;
  expires_at: number;
  cutoff: number | null;
};

type FileShare = {
  version_id: string;
  recipient_id: string;
  thread_id: string;
  reference_revision: number | null;
  expires_at: number;
  task_json: string | null;
};

type CustomCardRow = {
  id: string;
  thread_id: string;
  agent_id: string;
  run_id: string;
  call_id: string;
  payload_json: string;
  status: 'pending' | 'submitted' | 'presented' | 'cancelled';
  result_json: string | null;
  response_request_key: string | null;
  answer_run_id: string | null;
  created_at: string;
  updated_at: string;
};

type CustomCardBlock = z.infer<typeof customCardBlockSchema>;
type CustomCardAction = z.infer<typeof customCardActionSchema>;

function normalizeCardSpec(raw: unknown) {
  const parsed = presentCustomCardSchema.parse(raw);
  const seenIds = new Set<string>();
  let interactiveFields = 0;
  for (const block of parsed.blocks) {
    if (block.type === 'input' || block.type === 'toggle' || block.type === 'select') {
      interactiveFields++;
      if (seenIds.has(block.id)) throw new AppError(400, `Duplicate card field id: ${block.id}`);
      seenIds.add(block.id);
      if (block.type === 'select') {
        const optionIds = new Set(block.options.map((o) => o.id));
        if (optionIds.size !== block.options.length)
          throw new AppError(400, `Duplicate option id in card field ${block.id}`);
        if (typeof block.defaultValue === 'string' && !optionIds.has(block.defaultValue))
          throw new AppError(400, `Default option for ${block.id} is not in options`);
        if (Array.isArray(block.defaultValue)) {
          if (!block.multiple && block.defaultValue.length > 1)
            throw new AppError(400, `Single-select field ${block.id} accepts one default`);
          for (const item of block.defaultValue)
            if (!optionIds.has(item))
              throw new AppError(400, `Default option ${item} is not in options`);
        }
      }
    }
  }
  const actions: CustomCardAction[] =
    parsed.actions !== undefined
      ? parsed.actions
      : interactiveFields > 0
        ? [{ id: 'submit', label: 'Submit', style: 'primary' }]
        : [];
  const actionIds = new Set<string>();
  for (const action of actions) {
    if (actionIds.has(action.id)) throw new AppError(400, `Duplicate card action id: ${action.id}`);
    actionIds.add(action.id);
  }
  return {
    title: parsed.title,
    ...(parsed.subtitle ? { subtitle: parsed.subtitle } : {}),
    badge: parsed.badge ?? 'Card',
    blocks: parsed.blocks,
    actions,
    ...(parsed.onlyReply ? { onlyReply: true } : {}),
  };
}

/** Native declarative Furby Cards with idempotent submission and compact receipts. */
export class AppCustomCards {
  constructor(private readonly store: AppStore) {
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS app_custom_cards(
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL REFERENCES app_threads(id),
        agent_id TEXT NOT NULL REFERENCES app_agents(id),
        run_id TEXT NOT NULL REFERENCES app_runs(id),
        call_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        result_json TEXT,
        response_request_key TEXT,
        answer_run_id TEXT REFERENCES app_runs(id),
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(run_id, call_id)
      );
      CREATE INDEX IF NOT EXISTS custom_card_thread ON app_custom_cards(thread_id, created_at);
      CREATE TABLE IF NOT EXISTS app_custom_card_file_shares(
        card_id TEXT PRIMARY KEY REFERENCES app_custom_cards(id) ON DELETE CASCADE,
        version_id TEXT NOT NULL,recipient_id TEXT NOT NULL,thread_id TEXT NOT NULL,
        reference_revision INTEGER,expires_at INTEGER NOT NULL,task_json TEXT);
      CREATE TABLE IF NOT EXISTS app_minion_chat_reviews(
        card_id TEXT PRIMARY KEY REFERENCES app_custom_cards(id) ON DELETE CASCADE,
        recipient_id TEXT NOT NULL,thread_id TEXT NOT NULL,question TEXT NOT NULL,expires_at INTEGER NOT NULL,
        cutoff INTEGER,approval_run_id TEXT UNIQUE REFERENCES app_runs(id));
    `);
  }

  private actor(runId: string) {
    this.store.claims.assertWorker(runId);
    const run = this.store.run(runId),
      thread = this.store.thread(run.threadId);
    const task =
      thread.kind === 'task' && run.taskId && ['owner', 'task'].includes(run.origin ?? 'owner');
    if (
      run.status !== 'running' ||
      !((run.origin === 'owner' && thread.kind === 'main') || task) ||
      this.store.agent(run.agentId).status !== 'active' ||
      this.store.peers.workForRun(runId) ||
      this.store.watchAnalysis.forRun(runId)
    )
      throw new AppError(403, 'Present cards only in your active owner or task conversation');
    return run;
  }

  private row(id: string): CustomCardRow {
    const row = this.store.db.prepare('SELECT * FROM app_custom_cards WHERE id=?').get(id) as
      CustomCardRow | undefined;
    if (!row) throw new AppError(404, 'Card not found');
    if (this.store.minionDeletions.isDeleted(row.agent_id))
      throw new AppError(410, 'This Minion card was deleted and is no longer available');
    return row;
  }

  private assertMediaAccess(threadId: string, agentId: string, blocks: CustomCardBlock[]) {
    for (const block of blocks) {
      if (block.type !== 'media') continue;
      const version = this.store.db
        .prepare(
          'SELECT v.id,v.thread_id,a.agent_id FROM app_artifact_versions v JOIN app_artifacts a ON a.id=v.artifact_id WHERE v.id=?',
        )
        .get(block.artifactVersionId) as
        { id: string; thread_id: string | null; agent_id: string } | undefined;
      if (!version) throw new AppError(404, 'Referenced media artifact version was not found');
      const owner = this.store.agent(agentId);
      const allowed =
        version.agent_id === agentId ||
        version.thread_id === threadId ||
        (owner.role === 'companion' && this.store.agent(version.agent_id).parentId === owner.id);
      if (!allowed)
        throw new AppError(403, 'Referenced media artifact belongs to another identity');
    }
  }

  private assertTaskWaiting(row: CustomCardRow) {
    if (this.store.thread(row.thread_id).kind !== 'task') return;
    const task = this.store.thread(row.thread_id);
    const source = this.store.run(row.run_id);
    if (
      !task.taskId ||
      !['running', 'completed'].includes(source.status) ||
      (
        this.store.db
          .prepare('SELECT latest_run_id FROM app_tasks WHERE id=?')
          .get(task.taskId) as { latest_run_id: string }
      ).latest_run_id !== row.run_id ||
      this.store.peers.isPeerThread(row.thread_id) ||
      this.store.watchAnalysis.forThread(row.thread_id)
    )
      throw new AppError(
        409,
        'This task card is no longer waiting. Inspect its current work before continuing',
      );
  }

  private canCancelTask(row: CustomCardRow) {
    if (
      row.status !== 'pending' ||
      this.store.thread(row.thread_id).kind !== 'task' ||
      this.store.agent(row.agent_id).status !== 'active'
    )
      return false;
    try {
      this.assertTaskWaiting(row);
      return true;
    } catch (error) {
      if (error instanceof AppError && error.status === 409) return false;
      throw error;
    }
  }

  private view(row: CustomCardRow) {
    const spec = JSON.parse(row.payload_json) as ReturnType<typeof normalizeCardSpec>;
    const savedResult = row.result_json ? JSON.parse(row.result_json) : null;
    const answerRun = row.answer_run_id ? this.store.run(row.answer_run_id) : null;
    const blocks = spec.blocks.map((block) => {
      if (block.type !== 'media') return block;
      try {
        const artifact = this.store.artifacts.version(block.artifactVersionId);
        return { ...block, artifact };
      } catch {
        return block;
      }
    });
    return {
      id: row.id,
      threadId: row.thread_id,
      agentId: row.agent_id,
      runId: row.run_id,
      title: spec.title,
      subtitle: spec.subtitle ?? null,
      badge: spec.badge,
      blocks,
      actions: spec.actions,
      status: row.status,
      response: savedResult,
      canCancelTask: this.canCancelTask(row),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      answer: answerRun
        ? {
            ...answerRun,
            outputs: this.store.artifacts.forMessage(
              answerRun.id,
              answerRun.threadId,
              answerRun.taskId,
            ),
          }
        : null,
    };
  }

  isCardAcknowledgement(runId: string, content: string): boolean {
    const row = this.store.db
      .prepare('SELECT result_json FROM app_custom_cards WHERE answer_run_id=? LIMIT 1')
      .get(runId) as { result_json: string | null } | undefined;
    if (!row?.result_json) return false;
    try {
      const parsed = JSON.parse(row.result_json) as { admissionText?: string };
      return typeof parsed.admissionText === 'string' && parsed.admissionText === content;
    } catch {
      return false;
    }
  }

  forChat(threadId: string, id: string) {
    const row = this.row(id);
    if (!canPresentChatAction(this.store, threadId, row.thread_id, row.agent_id))
      throw new AppError(404, 'Card is in another conversation');
    return this.view(row);
  }

  private minionTarget(agentId: string, recipientId: string) {
    if (this.store.minionDeletions.isDeleted(recipientId)) throw new AppError(404, 'Minion not available');
    const recipient = this.store.agent(recipientId);
    if (recipient.role !== 'minion' || recipient.parentId !== agentId)
      throw new AppError(404, 'Choose one of your Minions');
    return recipient;
  }

  prepareMinionChatReview(runId: string, callId: string, raw: unknown) {
    const input = prepareMinionChatReviewSchema.parse(raw);
    return this.store.db.transaction(() => {
      const run = this.actor(runId);
      const companion = this.store.agent(run.agentId);
      if (run.origin !== 'owner' || companion.role !== 'companion' || run.threadId !== companion.mainThreadId)
        throw new AppError(403, 'Request this review in the Companion main chat');
      const key = 'minion-chat-review:' + callId;
      const prior = this.store.db.prepare(`SELECT c.id,r.* FROM app_custom_cards c
        LEFT JOIN app_minion_chat_reviews r ON r.card_id=c.id WHERE c.run_id=? AND c.call_id=?`)
        .get(runId, key) as (MinionChatReview & { id: string }) | undefined;
      if (prior) {
        if (prior.recipient_id !== input.recipientId || prior.question !== input.question)
          throw new AppError(409, 'This review call has different content');
        return this.view(this.row(prior.id));
      }
      const target = this.minionTarget(run.agentId, input.recipientId);
      const card = this.present(runId, key, {
        title: 'Review a Minion chat', badge: 'Read only',
        blocks: [
          { type: 'metrics', items: [{ label: 'Conversation', value: target.name, detail: 'Direct chat only' }] },
          { type: 'markdown', text: input.question },
          { type: 'markdown', text: 'Allow Furby’s configured model to review up to 12 recent text messages once. No files, task threads, tools or actions.' },
        ],
        actions: [{ id: 'review', label: 'Review chat', style: 'primary' }, { id: 'dismiss', label: 'Do not review', style: 'secondary' }],
      });
      this.store.db.prepare(`INSERT INTO app_minion_chat_reviews(card_id,recipient_id,thread_id,question,expires_at)
        VALUES(?,?,?,?,?)`).run(card.id, target.id, target.mainThreadId, input.question, Date.now() + 15 * 60 * 1000);
      return card;
    }).immediate();
  }

  hasApprovedMinionChatReview(runId: string) {
    return !!this.store.db.prepare('SELECT 1 FROM app_minion_chat_reviews WHERE approval_run_id=?').get(runId);
  }

  /** Recheck ownership and source scope before dispatch and again before accepting the answer. */
  assertApprovedMinionChatReview(runId: string) {
    const run = this.actor(runId);
    const row = this.store.db.prepare(`SELECT r.* FROM app_minion_chat_reviews r JOIN app_custom_cards c ON c.id=r.card_id
      WHERE r.approval_run_id=? AND c.status='submitted' AND c.answer_run_id=? AND c.thread_id=? AND c.agent_id=?`)
      .get(runId, runId, run.threadId, run.agentId) as MinionChatReview | undefined;
    if (!row || row.cutoff === null || row.expires_at <= Date.now() || run.origin !== 'owner')
      throw new AppError(409, 'That limited chat review is no longer available');
    const target = this.minionTarget(run.agentId, row.recipient_id);
    if (row.thread_id !== target.mainThreadId) throw new AppError(409, 'The selected chat changed');
    return { ...row, cutoff: row.cutoff };
  }

  approvedMinionChatReview(runId: string) {
    const row = this.assertApprovedMinionChatReview(runId);
    const rows = this.store.db.prepare(`SELECT role,substr(content,1,1500) AS text,length(content)>1500 AS truncated
      FROM app_messages WHERE thread_id=? AND rowid<=? AND role IN ('user','assistant')
      AND NOT EXISTS (SELECT 1 FROM app_deleted_messages dm WHERE dm.message_id=app_messages.id)
      ORDER BY rowid DESC LIMIT 12`).all(row.thread_id, row.cutoff) as { role: string; text: string; truncated: number }[];
    return { question: row.question, messages: rows.reverse().map(m => ({ ...m, text: redactText(m.text) })) };
  }

  private shareTarget(agentId: string, recipientId: string, versionId: string) {
    const recipient = this.minionTarget(agentId, recipientId);
    if (recipient.status !== 'active') throw new AppError(409, 'The selected Minion is not active');
    const version = this.store.artifacts.version(versionId);
    if (version.agentId !== agentId) throw new AppError(404, 'Choose a version from your own files');
    if (version.availability !== 'available') throw new AppError(409, 'The reviewed file is unavailable');
    return { version, recipient };
  }

  prepareFileShare(runId: string, callId: string, raw: unknown) {
    const input = prepareFileShareSchema.parse(raw);
    return this.store.db.transaction(() => {
      const run = this.actor(runId);
      const actor = this.store.agent(run.agentId);
      if (run.origin !== 'owner' || actor.role !== 'companion' || run.threadId !== actor.mainThreadId)
        throw new AppError(403, 'Ask to share files in the Companion main chat');
      const previous = this.store.db.prepare(
        `SELECT c.id, s.* FROM app_custom_cards c JOIN app_custom_card_file_shares s ON s.card_id=c.id
         WHERE c.run_id=? AND c.call_id=?`,
      ).get(runId, 'file-share:' + callId) as (FileShare & { id: string }) | undefined;
      const taskJson = input.task ? JSON.stringify(input.task) : null;
      if (previous) {
        if (previous.version_id !== input.versionId || previous.recipient_id !== input.recipientId || previous.task_json !== taskJson)
          throw new AppError(409, 'This share call has different content');
        return this.view(this.row(previous.id));
      }
      const { version, recipient } = this.shareTarget(run.agentId, input.recipientId, input.versionId);
      const reference = this.store.attachments.referenceState(recipient.mainThreadId, version.id);
      const cardCall = 'file-share:' + callId;
      if (this.store.db.prepare('SELECT 1 FROM app_custom_cards WHERE run_id=? AND call_id=?').get(runId, cardCall))
        throw new AppError(409, 'This card call has already been used');
      const card = this.present(runId, cardCall, {
        title: input.task ? 'Share a file and start a task' : 'Share one file with a Minion', badge: 'File share',
        blocks: [{ type: 'metrics', items: [
          { label: 'File', value: version.name.slice(0, 160), detail: `Version ${version.revision} · ${version.bytes} bytes` },
          { label: 'Recipient', value: recipient.name, detail: input.task ? 'New work thread only' : 'Main chat' },
          ...(input.task ? [{ label: 'Task', value: input.task.title }] : []),
        ] }, ...(input.task ? [{ type: 'markdown', text: input.task.brief }] : []), {
          type: 'markdown', text: input.task
            ? 'Approval starts one task and attaches this version read-only to the work thread. It does not grant workspace access.'
            : 'This shares only the selected version, read-only. It does not start work or grant workspace access.',
        }],
        actions: [{ id: 'share', label: input.task ? 'Share and start' : 'Share file', style: 'primary' }, { id: 'dismiss', label: 'Do not share', style: 'secondary' }],
      });
      this.store.db.prepare('INSERT INTO app_custom_card_file_shares VALUES(?,?,?,?,?,?,?)').run(
        card.id, version.id, recipient.id, recipient.mainThreadId, reference?.revision ?? null, Date.now() + 15 * 60 * 1000, taskJson,
      );
      return card;
    }).immediate();
  }

  present(runId: string, callId: string, raw: unknown) {
    const spec = normalizeCardSpec(raw),
      payload = JSON.stringify(spec);
    return this.store.db
      .transaction(() => {
        const run = this.actor(runId);
        const prior = this.store.db
          .prepare('SELECT * FROM app_custom_cards WHERE run_id=? AND call_id=?')
          .get(run.id, callId) as CustomCardRow | undefined;
        if (prior) {
          if (prior.payload_json !== payload)
            throw new AppError(409, 'This card call has different content');
          return this.view(prior);
        }
        this.assertMediaAccess(run.threadId, run.agentId, spec.blocks);
        const interactive = spec.actions.length > 0;
        if (interactive && this.store.thread(run.threadId).kind === 'task') {
          if (
            this.store.chatInteractions.pendingTaskQuestion(run.threadId) ||
            this.pendingTaskCard(run.threadId)
          )
            throw new AppError(
              409,
              'This task is already waiting for an owner response on an active card',
            );
          if (
            run.taskId &&
            (
              this.store.db
                .prepare('SELECT latest_run_id FROM app_tasks WHERE id=?')
                .get(run.taskId) as { latest_run_id: string }
            ).latest_run_id !== run.id
          )
            throw new AppError(
              409,
              'New guidance is already queued for this task. Finish this turn before posting another interactive card',
            );
        }
        const id = crypto.randomUUID(),
          now = new Date().toISOString(),
          status: CustomCardRow['status'] = interactive ? 'pending' : 'presented';
        this.store.db
          .prepare('INSERT INTO app_custom_cards VALUES(?,?,?,?,?,?,?,NULL,NULL,NULL,?,?)')
          .run(id, run.threadId, run.agentId, run.id, callId, payload, status, now, now);
        if (spec.onlyReply)
          this.store.db
            .prepare('INSERT OR IGNORE INTO app_chat_reaction_replies VALUES(?)')
            .run(run.id);
        let taskTarget: { delegator_id: string; return_thread_id: string } | undefined;
        if (interactive && run.taskId && this.store.thread(run.threadId).kind === 'task') {
          taskTarget = this.store.db
            .prepare('SELECT delegator_id, return_thread_id FROM app_tasks WHERE id=?')
            .get(run.taskId) as { delegator_id: string; return_thread_id: string };
          this.store.db
            .prepare(
              `INSERT INTO app_coordination(id,task_id,kind,sender_id,recipient_id,source_run_id,request_key,status,content,created_at)
               VALUES(?,?,'question',?,?,?,?,'asked',?,?)`,
            )
            .run(
              crypto.randomUUID(),
              run.taskId,
              run.agentId,
              taskTarget.delegator_id,
              run.id,
              stableOperationId(`task-custom-card:${id}`),
              JSON.stringify({ customCardId: id }),
              now,
            );
        }
        this.store.event('chat.updated', { cardId: id }, run.agentId, run.threadId);
        if (taskTarget && taskTarget.return_thread_id !== run.threadId)
          this.store.event(
            'chat.updated',
            { cardId: id },
            taskTarget.delegator_id,
            taskTarget.return_thread_id,
          );
        return this.view(this.row(id));
      })
      .immediate();
  }

  respond(threadId: string, id: string, raw: unknown, tasks?: AppTasks) {
    const input = respondCustomCardSchema.parse(raw);
    return this.store.db
      .transaction(() => {
        const row = this.row(id);
        if (!canPresentChatAction(this.store, threadId, row.thread_id, row.agent_id))
          throw new AppError(404, 'Card is in another conversation');
        const spec = JSON.parse(row.payload_json) as ReturnType<typeof normalizeCardSpec>;
        const action = spec.actions.find((a) => a.id === input.actionId);
        if (!action) throw new AppError(400, 'Choose an action on this card');
        if (row.status === 'submitted') {
          if (row.response_request_key === input.requestKey)
            return {
              card: this.view(row),
              run: this.store.run(row.answer_run_id!),
              created: false,
            };
          throw new AppError(409, 'This card was already submitted');
        }
        if (row.status !== 'pending')
          throw new AppError(409, 'This card is not awaiting a response');
        if (
          this.store.agent(row.agent_id).status !== 'active' ||
          this.store.agent(this.store.thread(threadId).agentId).status !== 'active'
        )
          throw new AppError(409, 'This identity is paused or archived');
        this.assertTaskWaiting(row);

        const normalizedValues: Record<string, string | boolean | string[]> = {};
        const summaryParts: string[] = [];
        const detailLines: string[] = [];
        const isCancelLike =
          action.style === 'danger' || action.id === 'cancel' || action.id === 'dismiss';

        for (const block of spec.blocks) {
          if (block.type === 'input') {
            const rawVal = input.values[block.id] ?? block.defaultValue ?? '';
            if (typeof rawVal !== 'string')
              throw new AppError(400, `Field ${block.label} requires text`);
            const trimmed = rawVal.trim();
            if (block.required && !isCancelLike && !trimmed)
              throw new AppError(400, `Fill in ${block.label} before submitting`);
            normalizedValues[block.id] = trimmed;
            if (trimmed) {
              summaryParts.push(`${block.label}: ${trimmed.slice(0, 40)}`);
              detailLines.push(`- ${block.label}: ${trimmed}`);
            }
          } else if (block.type === 'toggle') {
            const rawVal = input.values[block.id] ?? block.defaultValue ?? false;
            if (typeof rawVal !== 'boolean')
              throw new AppError(400, `Field ${block.label} requires true or false`);
            normalizedValues[block.id] = rawVal;
            summaryParts.push(`${block.label}: ${rawVal ? 'On' : 'Off'}`);
            detailLines.push(`- ${block.label}: ${rawVal ? 'On' : 'Off'}`);
          } else if (block.type === 'select') {
            const rawVal =
              input.values[block.id] ?? block.defaultValue ?? (block.multiple ? [] : '');
            const optionMap = new Map(block.options.map((o) => [o.id, o.label]));
            if (block.multiple) {
              const list = Array.isArray(rawVal)
                ? rawVal
                : typeof rawVal === 'string' && rawVal
                  ? [rawVal]
                  : [];
              for (const item of list)
                if (!optionMap.has(item))
                  throw new AppError(400, `Invalid selection for ${block.label}`);
              normalizedValues[block.id] = list;
              const labels = list.map((k) => optionMap.get(k)!);
              if (labels.length) {
                summaryParts.push(`${block.label}: ${labels.join(', ')}`);
                detailLines.push(`- ${block.label}: ${labels.join(', ')}`);
              }
            } else {
              const chosen = typeof rawVal === 'string' ? rawVal : '';
              if (chosen && !optionMap.has(chosen))
                throw new AppError(400, `Invalid selection for ${block.label}`);
              normalizedValues[block.id] = chosen;
              if (chosen) {
                const label = optionMap.get(chosen)!;
                summaryParts.push(`${block.label}: ${label}`);
                detailLines.push(`- ${block.label}: ${label}`);
              }
            }
          }
        }

        const share = this.store.db.prepare('SELECT * FROM app_custom_card_file_shares WHERE card_id=?')
          .get(id) as FileShare | undefined;
        if (share && (threadId !== row.thread_id || Object.keys(input.values).length))
          throw new AppError(400, 'Use the file review in its original chat without changing its fields.');
        const chatReview = this.store.db.prepare('SELECT * FROM app_minion_chat_reviews WHERE card_id=?')
          .get(id) as MinionChatReview | undefined;
        if (chatReview && (threadId !== row.thread_id || Object.keys(input.values).length))
          throw new AppError(400, 'Use the chat review in its original conversation without changing its fields.');
        const chatApproved = chatReview && action.id === 'review';
        const shareApproved = share && action.id === 'share';
        const fileTask = shareApproved && share.task_json
          ? fileShareTaskSchema.parse(JSON.parse(share.task_json)) : null;
        const headerLine = chatApproved ? 'I approved the limited, read-only review of the selected Minion chat.' : shareApproved
          ? fileTask
            ? 'File share approved. Furby started the reviewed task with the exact file attached. Do not start it again.'
            : 'File share approved. Furby shared the reviewed file version. This approval did not start Minion work.'
          : `For card “${spec.title}”, I selected “${action.label}”.`;
        const admissionText =
          detailLines.length > 0 ? `${headerLine}\n${detailLines.join('\n')}` : headerLine;
        const summary = shareApproved
          ? (fileTask ? 'File attached · task started' : 'File shared · no work started')
          : summaryParts.length > 0
            ? `${action.label} · ${summaryParts.slice(0, 2).join(' · ')}`
            : action.label;

        const sourceThread = this.store.thread(row.thread_id);
        const admission =
          sourceThread.kind === 'task'
            ? this.store.admit(row.thread_id, admissionText, input.requestKey, {
                origin: 'task',
                taskId: sourceThread.taskId!,
                senderAgentId: this.store.thread(threadId).agentId,
              })
            : this.store.admit(
                row.thread_id,
                admissionText,
                stableOperationId('custom-card:' + id + ':' + input.requestKey),
              );

        if (chatApproved) {
          if (chatReview.expires_at <= Date.now()) throw new AppError(409, 'This chat review expired. Request a fresh card.');
          const target = this.minionTarget(row.agent_id, chatReview.recipient_id);
          if (target.mainThreadId !== chatReview.thread_id) throw new AppError(409, 'The selected chat changed');
          const { last } = this.store.db.prepare('SELECT COALESCE(MAX(rowid),0) AS last FROM app_messages WHERE thread_id=?')
            .get(chatReview.thread_id) as { last: number };
          this.store.db.prepare('UPDATE app_minion_chat_reviews SET approval_run_id=?,cutoff=? WHERE card_id=?')
            .run(admission.run.id, last, id);
        }
        if (shareApproved) {
          if (share.expires_at <= Date.now())
            throw new AppError(409, 'This share review expired. Request a fresh card.');
          const { recipient, version } = this.shareTarget(row.agent_id, share.recipient_id, share.version_id);
          if (recipient.mainThreadId !== share.thread_id)
            throw new AppError(409, 'The selected conversation changed. Request a fresh share card.');
          if (fileTask) {
            if (!tasks) throw new AppError(409, 'Task admission is unavailable. The file was not shared.');
            tasks.createForReviewedFile(admission.run, id, recipient.id, version.id, fileTask);
          } else {
            this.store.attachments.recordReviewedShare(share.thread_id, version.id, admission.run.id, share.reference_revision);
          }
        }
        const now = new Date().toISOString();
        const savedResult = {
          actionId: action.id,
          actionLabel: action.label,
          values: normalizedValues,
          summary: summary.slice(0, 200),
          admissionText,
          submittedAt: now,
        };
        this.store.db
          .prepare(
            "UPDATE app_custom_cards SET status='submitted',result_json=?,response_request_key=?,answer_run_id=?,updated_at=? WHERE id=? AND status='pending'",
          )
          .run(JSON.stringify(savedResult), input.requestKey, admission.run.id, now, id);
        this.store.event('custom_card.updated', { id }, row.agent_id, row.thread_id);
        this.store.event('chat.updated', { cardId: id }, row.agent_id, row.thread_id);
        if (threadId !== row.thread_id)
          this.store.event(
            'chat.updated',
            { cardId: id },
            this.store.thread(threadId).agentId,
            threadId,
          );
        return { ...admission, card: this.view(this.row(id)) };
      })
      .immediate();
  }

  cancelTaskCard(threadId: string, id: string, stop: (taskId: string) => unknown) {
    return this.store.db
      .transaction(() => {
        const row = this.row(id);
        if (!canPresentChatAction(this.store, threadId, row.thread_id, row.agent_id))
          throw new AppError(404, 'Card is in another conversation');
        if (this.store.thread(row.thread_id).kind !== 'task')
          throw new AppError(409, 'This card is not part of a task');
        if (row.status === 'cancelled') return { card: this.view(row), created: false };
        if (row.status !== 'pending')
          throw new AppError(409, 'This task card was already submitted');
        if (
          this.store.agent(row.agent_id).status !== 'active' ||
          this.store.agent(this.store.thread(threadId).agentId).status !== 'active'
        )
          throw new AppError(409, 'This identity is paused or archived');
        this.assertTaskWaiting(row);
        const taskId = this.store.thread(row.thread_id).taskId!;
        stop(taskId);
        if (threadId !== row.thread_id)
          this.store.event(
            'chat.updated',
            { cardId: row.id },
            this.store.thread(threadId).agentId,
            threadId,
          );
        return { card: this.view(this.row(id)), created: true };
      })
      .immediate();
  }

  taskCardState(threadId: string): 'waiting' | 'cancelled' | null {
    const row = this.store.db
      .prepare(
        `SELECT c.status AS card_status, r.status AS run_status FROM app_custom_cards c
         JOIN app_tasks t ON t.thread_id=c.thread_id AND t.latest_run_id=c.run_id
         JOIN app_runs r ON r.id=c.run_id
         WHERE c.thread_id=? AND c.status IN ('pending','cancelled')
         ORDER BY c.rowid DESC LIMIT 1`,
      )
      .get(threadId) as { card_status: string; run_status: string } | undefined;
    return row?.run_status === 'completed'
      ? row.card_status === 'pending'
        ? 'waiting'
        : row.card_status === 'cancelled'
          ? 'cancelled'
          : null
      : null;
  }

  pendingTaskCard(threadId: string) {
    const row = this.store.db
      .prepare(
        `SELECT c.* FROM app_custom_cards c
         JOIN app_tasks t ON t.thread_id=c.thread_id AND t.latest_run_id=c.run_id
         JOIN app_runs r ON r.id=c.run_id
         WHERE c.thread_id=? AND c.status='pending' AND r.status IN ('running','completed')
         ORDER BY c.rowid DESC LIMIT 1`,
      )
      .get(threadId) as CustomCardRow | undefined;
    return row ? this.view(row) : null;
  }

  cancelTaskCards(threadId: string) {
    const rows = this.store.db
      .prepare(
        `SELECT c.id FROM app_custom_cards c JOIN app_tasks t
         ON t.thread_id=c.thread_id AND t.latest_run_id=c.run_id
         WHERE c.thread_id=? AND c.status='pending'`,
      )
      .all(threadId) as { id: string }[];
    const now = new Date().toISOString();
    for (const row of rows) {
      this.store.db
        .prepare("UPDATE app_custom_cards SET status='cancelled',updated_at=? WHERE id=?")
        .run(now, row.id);
      this.store.event(
        'chat.updated',
        { cardId: row.id },
        this.store.thread(threadId).agentId,
        threadId,
      );
    }
  }
}
