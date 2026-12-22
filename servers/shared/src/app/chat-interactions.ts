import { invalidateConversation } from './deleted-context.js';
import crypto from 'node:crypto';
import { z } from 'zod';
import type { AppStore } from './store.js';
import { AppError } from './errors.js';
import { stableOperationId } from './access.js';
import { canPresentChatAction } from './chat-action-scope.js';

import {
  askChoicesSchema,
  cardReferenceSchema,
  repostCardSchema,
} from './chat-interaction-contracts.js';
export function reactionEmoji(value: string) {
  if (
    [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value)].length !== 1 ||
    !/(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3)/u.test(value) ||
    /[\r\n\x00-\x1f]/u.test(value)
  )
    throw new AppError(400, 'Choose one emoji');
  return value;
}
type Question = {
  id: string;
  thread_id: string;
  agent_id: string;
  run_id: string;
  call_id: string;
  payload: string;
  selected: string | null;
  answer_run_id: string | null;
  created_at: string;
};
type Post = {
  id: string;
  thread_id: string;
  kind: z.infer<typeof cardReferenceSchema>['kind'];
  reference_id: string;
  request_key: string;
  created_at: string;
};
/** References and decisions stay canonical. Reposting never grants access or executes a tool. */
export class ChatInteractions {
  constructor(private readonly store: AppStore) {
    store.db.exec(`
    CREATE TABLE IF NOT EXISTS app_chat_reactions(message_id TEXT NOT NULL REFERENCES app_messages(id),actor TEXT NOT NULL,emoji TEXT NOT NULL,run_id TEXT REFERENCES app_runs(id),updated_at TEXT NOT NULL,PRIMARY KEY(message_id,actor));
    CREATE TABLE IF NOT EXISTS app_chat_questions(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL REFERENCES app_threads(id),agent_id TEXT NOT NULL REFERENCES app_agents(id),run_id TEXT NOT NULL REFERENCES app_runs(id),call_id TEXT NOT NULL,payload TEXT NOT NULL,selected TEXT,answer_run_id TEXT REFERENCES app_runs(id),created_at TEXT NOT NULL,UNIQUE(run_id,call_id));
    CREATE TABLE IF NOT EXISTS app_chat_card_posts(id TEXT PRIMARY KEY,thread_id TEXT NOT NULL REFERENCES app_threads(id),kind TEXT NOT NULL,reference_id TEXT NOT NULL,request_key TEXT NOT NULL UNIQUE,created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_card_thread ON app_chat_card_posts(thread_id);
    CREATE TABLE IF NOT EXISTS app_chat_reaction_replies(run_id TEXT PRIMARY KEY REFERENCES app_runs(id));
    CREATE TABLE IF NOT EXISTS app_message_replies(message_id TEXT PRIMARY KEY REFERENCES app_messages(id),reply_to_message_id TEXT NOT NULL REFERENCES app_messages(id),thread_id TEXT NOT NULL REFERENCES app_threads(id),created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS app_message_replies_target ON app_message_replies(reply_to_message_id);
    CREATE TABLE IF NOT EXISTS app_run_reply_targets(run_id TEXT PRIMARY KEY REFERENCES app_runs(id),reply_to_message_id TEXT NOT NULL REFERENCES app_messages(id),created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_deleted_messages(message_id TEXT PRIMARY KEY REFERENCES app_messages(id),thread_id TEXT NOT NULL REFERENCES app_threads(id),request_key TEXT NOT NULL UNIQUE,deleted_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS app_deleted_messages_thread ON app_deleted_messages(thread_id,deleted_at);
  `);
  }
  isDeletedMessage(id: string) {
    return !!this.store.db
      .prepare('SELECT 1 FROM app_deleted_messages WHERE message_id=?')
      .get(id);
  }
  private message(threadId: string, id: string) {
    this.store.thread(threadId);
    const row = this.store.db
      .prepare(
        'SELECT m.id,m.role,m.run_id FROM app_messages m WHERE m.id=? AND m.thread_id=? AND NOT EXISTS (SELECT 1 FROM app_deleted_messages dm WHERE dm.message_id=m.id)',
      )
      .get(id, threadId) as { id: string; role: string; run_id: string | null } | undefined;
    if (!row || !['user', 'assistant', 'guidance'].includes(row.role))
      throw new AppError(404, 'This message is not in this conversation');
    return row;
  }
  assertReplyTarget(threadId: string, targetMessageId: string) {
    this.message(threadId, targetMessageId);
  }
  recordMessageReply(messageId: string, replyToMessageId: string, threadId: string, createdAt: string) {
    this.store.db
      .prepare(
        'INSERT OR IGNORE INTO app_message_replies(message_id,reply_to_message_id,thread_id,created_at) VALUES(?,?,?,?)',
      )
      .run(messageId, replyToMessageId, threadId, createdAt);
  }
  private replyPreviewForTarget(targetId: string) {
    const row = this.store.db
      .prepare('SELECT id,role,content,run_id FROM app_messages WHERE id=?')
      .get(targetId) as
      | { id: string; role: string; content: string; run_id: string | null }
      | undefined;
    if (!row || !['user', 'assistant', 'guidance'].includes(row.role)) return undefined;
    const role = row.role as 'user' | 'assistant' | 'guidance';
    if (this.isDeletedMessage(row.id)) {
      return { messageId: row.id, role, excerpt: '', deleted: true };
    }
    const clean = row.content.replace(/\s+/gu, ' ').trim();
    const excerpt = clean.length > 200 ? clean.slice(0, 199) + '…' : clean;
    const hasAttachments =
      !!row.run_id &&
      ['user', 'guidance'].includes(role) &&
      this.store.attachments.forRun(row.run_id).length > 0;
    const hasVoice =
      !!row.run_id &&
      ['user', 'guidance'].includes(role) &&
      !!this.store.voice.sourceForRun(row.run_id);
    return {
      messageId: row.id,
      role,
      excerpt,
      deleted: false,
      ...(hasAttachments ? { hasAttachments: true } : {}),
      ...(hasVoice ? { hasVoice: true } : {}),
    };
  }
  replyPreview(messageId: string) {
    const link = this.store.db
      .prepare('SELECT reply_to_message_id FROM app_message_replies WHERE message_id=?')
      .get(messageId) as { reply_to_message_id: string } | undefined;
    return link ? this.replyPreviewForTarget(link.reply_to_message_id) : undefined;
  }
  replyToMessageIdForRun(runId: string) {
    const row = this.store.db
      .prepare(
        "SELECT r.reply_to_message_id FROM app_messages m JOIN app_message_replies r ON r.message_id=m.id WHERE m.run_id=? AND m.role IN ('user','guidance') ORDER BY m.rowid ASC LIMIT 1",
      )
      .get(runId) as { reply_to_message_id: string } | undefined;
    if (!row || this.isDeletedMessage(row.reply_to_message_id)) return undefined;
    return row.reply_to_message_id;
  }
  replyContextForRun(runId: string) {
    const row = this.store.db
      .prepare(
        "SELECT r.reply_to_message_id FROM app_messages m JOIN app_message_replies r ON r.message_id=m.id WHERE m.run_id=? AND m.role IN ('user','guidance') ORDER BY m.rowid ASC LIMIT 1",
      )
      .get(runId) as { reply_to_message_id: string } | undefined;
    if (!row) return undefined;
    const target = this.store.db
      .prepare('SELECT id,role,content,created_at FROM app_messages WHERE id=?')
      .get(row.reply_to_message_id) as
      | { id: string; role: string; content: string; created_at: string }
      | undefined;
    if (!target || !['user', 'assistant', 'guidance'].includes(target.role)) return undefined;
    const deleted = this.isDeletedMessage(target.id);
    return {
      messageId: target.id,
      role: target.role as 'user' | 'assistant' | 'guidance',
      excerpt: deleted ? '' : target.content.slice(0, 1200),
      createdAt: target.created_at,
      deleted,
    };
  }
  setReplyTargetFromRun(runId: string, targetMessageId: string) {
    return this.store.db
      .transaction(() => {
        const run = this.actor(runId, true);
        const id = z.uuid().parse(targetMessageId);
        this.assertReplyTarget(run.threadId, id);
        this.store.db
          .prepare(
            'INSERT INTO app_run_reply_targets(run_id,reply_to_message_id,created_at) VALUES(?,?,?) ON CONFLICT(run_id) DO UPDATE SET reply_to_message_id=excluded.reply_to_message_id,created_at=excluded.created_at',
          )
          .run(run.id, id, new Date().toISOString());
        return { runId: run.id, replyTo: this.replyPreviewForTarget(id) };
      })
      .immediate();
  }
  consumeRunReplyTarget(runId: string) {
    const row = this.store.db
      .prepare('SELECT reply_to_message_id FROM app_run_reply_targets WHERE run_id=?')
      .get(runId) as { reply_to_message_id: string } | undefined;
    return row?.reply_to_message_id;
  }
  deleteMessage(threadId: string, messageId: string, requestKey: string) {
    return this.store.db
      .transaction(() => {
        const thread = this.store.thread(threadId);
        const prior = this.store.db
          .prepare('SELECT message_id,thread_id FROM app_deleted_messages WHERE request_key=?')
          .get(requestKey) as { message_id: string; thread_id: string } | undefined;
        if (prior) {
          if (prior.thread_id !== threadId || prior.message_id !== messageId)
            throw new AppError(409, 'This delete request key belongs to another message');
          return { deleted: true as const, messageId, threadId, replayed: true };
        }
        const row = this.store.db
          .prepare('SELECT id,role,run_id FROM app_messages WHERE id=? AND thread_id=?')
          .get(messageId, threadId) as
          | { id: string; role: string; run_id: string | null }
          | undefined;
        if (!row || !['user', 'assistant', 'guidance'].includes(row.role))
          throw new AppError(404, 'This message is not in this conversation');
        if (this.isDeletedMessage(messageId)) {
          return { deleted: true as const, messageId, threadId, replayed: true };
        }
        if (row.run_id) {
          const runRow = this.store.db
            .prepare('SELECT status FROM app_runs WHERE id=?')
            .get(row.run_id) as { status: string } | undefined;
          if (runRow && ['queued', 'running', 'cancel_requested'].includes(runRow.status))
            throw new AppError(409, 'Wait for this reply to finish before deleting this message');
        }
        invalidateConversation(this.store.db, threadId);
        this.store.db
          .prepare(
            'INSERT INTO app_deleted_messages(message_id,thread_id,request_key,deleted_at) VALUES(?,?,?,?)',
          )
          .run(messageId, threadId, requestKey, new Date().toISOString());
        this.store.event(
          'chat.updated',
          { deletedMessageId: messageId },
          thread.agentId,
          threadId,
        );
        return { deleted: true as const, messageId, threadId, replayed: false };
      })
      .immediate();
  }
  reactions(id: string) {
    return this.store.db
      .prepare('SELECT actor,emoji FROM app_chat_reactions WHERE message_id=? ORDER BY actor')
      .all(id);
  }
  recentReactions() {
    const row = this.store.db
      .prepare('SELECT value_json FROM app_preferences WHERE key=?')
      .get('app.chat.recent-reactions:' + this.store.ownerId) as { value_json: string } | undefined;
    const used = row
      ? z.array(z.string().max(32)).max(4).parse(JSON.parse(row.value_json))
      : (
          this.store.db
            .prepare(
              "SELECT emoji FROM app_chat_reactions WHERE actor='owner' GROUP BY emoji ORDER BY MAX(updated_at) DESC,MAX(rowid) DESC LIMIT 4",
            )
            .all() as { emoji: string }[]
        ).map((r) => r.emoji);
    return [...new Set([...used, '👍', '❤️', '😂', '🎉'])].slice(0, 4).map(reactionEmoji);
  }
  react(threadId: string, id: string, actor: string, emoji: string | null, runId?: string) {
    return this.store.db
      .transaction(() => {
        this.message(threadId, id);
        if (emoji !== null) reactionEmoji(emoji);
        const prior = this.store.db
          .prepare('SELECT emoji FROM app_chat_reactions WHERE message_id=? AND actor=?')
          .get(id, actor) as { emoji: string } | undefined;
        if (actor === 'owner' && emoji !== null && prior?.emoji !== emoji) {
          const recent = [emoji, ...this.recentReactions().filter((e) => e !== emoji)].slice(0, 4);
          this.store.db
            .prepare(
              'INSERT INTO app_preferences(key,value_json,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at',
            )
            .run(
              'app.chat.recent-reactions:' + this.store.ownerId,
              JSON.stringify(recent),
              new Date().toISOString(),
            );
          this.store.event('chat.recents.updated', {});
        }
        if (emoji === null)
          this.store.db
            .prepare('DELETE FROM app_chat_reactions WHERE message_id=? AND actor=?')
            .run(id, actor);
        else
          this.store.db
            .prepare(
              'INSERT INTO app_chat_reactions VALUES(?,?,?,?,?) ON CONFLICT(message_id,actor) DO UPDATE SET emoji=excluded.emoji,run_id=excluded.run_id,updated_at=excluded.updated_at',
            )
            .run(id, actor, emoji, runId ?? null, new Date().toISOString());
        this.store.event(
          'chat.updated',
          { messageId: id },
          this.store.thread(threadId).agentId,
          threadId,
        );
        return { messageId: id, reactions: this.reactions(id) };
      })
      .immediate();
  }
  private actor(runId: string, allowTask = false) {
    this.store.claims.assertWorker(runId);
    const run = this.store.run(runId),
      thread = this.store.thread(run.threadId);
    const task =
      allowTask &&
      thread.kind === 'task' &&
      run.taskId &&
      ['owner', 'task'].includes(run.origin ?? 'owner');
    if (
      run.status !== 'running' ||
      !((run.origin === 'owner' && thread.kind === 'main') || task) ||
      this.store.agent(run.agentId).status !== 'active' ||
      this.store.peers.workForRun(runId) ||
      this.store.watchAnalysis.forRun(runId)
    )
      throw new AppError(403, 'Use chat interactions in your active owner conversation');
    return run;
  }
  reactFromRun(runId: string, input: { messageId: string; emoji: string; onlyReply?: boolean }) {
    return this.store.db
      .transaction(() => {
        const run = this.actor(runId);
        const result = this.react(
          run.threadId,
          z.uuid().parse(input.messageId),
          run.agentId,
          reactionEmoji(z.string().max(32).parse(input.emoji)),
          run.id,
        );
        if (input.onlyReply)
          this.store.db
            .prepare('INSERT OR IGNORE INTO app_chat_reaction_replies VALUES(?)')
            .run(run.id);
        return { ...result, onlyReply: this.reactionOnly(run.id) };
      })
      .immediate();
  }
  reactionOnly(runId: string) {
    return !!this.store.db
      .prepare('SELECT 1 FROM app_chat_reaction_replies WHERE run_id=?')
      .get(runId);
  }
  isChoiceAcknowledgement(runId: string, content: string): boolean {
    const row = this.store.db
      .prepare(
        "SELECT payload,selected FROM app_chat_questions WHERE answer_run_id=? AND selected IN ('A','B','C','D','E','F','G','H') LIMIT 1",
      )
      .get(runId) as { payload: string; selected: string } | undefined;
    if (!row) return false;
    try {
      const fields = askChoicesSchema.parse(JSON.parse(row.payload));
      const index = row.selected.charCodeAt(0) - 65;
      const rawOption = fields.options[index];
      if (!rawOption) return false;
      const label = typeof rawOption === 'string' ? rawOption : rawOption.label;
      return content === `For “${fields.title}”, I chose ${row.selected} — ${label}.`;
    } catch {
      return false;
    }
  }
  private question(id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_chat_questions WHERE id=?').get(id) as
      Question | undefined;
    if (!row) throw new AppError(404, 'Choice card not found');
    if (this.store.minionDeletions.isDeleted(row.agent_id))
      throw new AppError(410, 'This Minion question was deleted and is no longer available');
    return row;
  }
  private questionView(row: Question) {
    const fields = askChoicesSchema.parse(JSON.parse(row.payload));
    const run = row.answer_run_id ? this.store.run(row.answer_run_id) : null;
    let contextText: string | undefined;
    try {
      const sourceText = this.store.run(row.run_id).output.trim();
      if (sourceText.length > 0) contextText = sourceText;
    } catch {}
    return {
      id: row.id,
      threadId: row.thread_id,
      agentId: row.agent_id,
      runId: row.run_id,
      ...fields,
      options: fields.options.map((opt, i) =>
        typeof opt === 'string'
          ? { id: String.fromCharCode(65 + i), label: opt }
          : {
              id: String.fromCharCode(65 + i),
              label: opt.label,
              ...(opt.description ? { description: opt.description } : {}),
              ...(opt.recommended ? { recommended: true } : {}),
            },
      ),
      ...(contextText ? { contextText } : {}),
      selected: row.selected,
      canCancelTask: this.canCancelTask(row),
      createdAt: row.created_at,
      answer: run
        ? { ...run, outputs: this.store.artifacts.forMessage(run.id, run.threadId, run.taskId) }
        : null,
    };
  }
  private canCancelTask(row: Question) {
    if (
      row.selected !== null ||
      this.store.thread(row.thread_id).kind !== 'task' ||
      this.store.agent(row.agent_id).status !== 'active'
    )
      return false;
    try {
      this.assertTaskAnswer(row);
      return true;
    } catch (error) {
      if (error instanceof AppError && error.status === 409) return false;
      throw error;
    }
  }
  /** The saved question fences cancellation to its exact current assignment turn. */
  cancelTaskQuestion(threadId: string, id: string, stop: (taskId: string) => unknown) {
    return this.store.db
      .transaction(() => {
        const row = this.question(id);
        if (!canPresentChatAction(this.store, threadId, row.thread_id, row.agent_id))
          throw new AppError(404, 'Choice card is in another conversation');
        if (this.store.thread(row.thread_id).kind !== 'task')
          throw new AppError(409, 'This question is not part of a task');
        // A repeated cancellation only reads the old receipt, even if newer work now exists.
        if (row.selected === 'cancelled') return { card: this.questionView(row), created: false };
        if (row.selected !== null)
          throw new AppError(409, 'This task question was already answered');
        if (
          this.store.agent(row.agent_id).status !== 'active' ||
          this.store.agent(this.store.thread(threadId).agentId).status !== 'active'
        )
          throw new AppError(409, 'This identity is paused or archived');
        this.assertTaskAnswer(row);
        const taskId = this.store.thread(row.thread_id).taskId!;
        stop(taskId);
        if (threadId !== row.thread_id)
          this.store.event(
            'chat.updated',
            { cardId: row.id },
            this.store.thread(threadId).agentId,
            threadId,
          );
        // tasks.stop owns canonical question cancellation and the existing coordination receipt.
        return { card: this.questionView(this.question(id)), created: true };
      })
      .immediate();
  }
  answeredInChat(runId: string, id: string) {
    return this.store.db
      .transaction(() => {
        const run = this.actor(runId, true),
          row = this.question(id);
        if (row.thread_id !== run.threadId)
          throw new AppError(403, 'Answer belongs to another conversation');
        if (
          this.store.thread(run.threadId).kind === 'task' &&
          (run.id === row.run_id || run.origin !== 'owner')
        )
          throw new AppError(403, 'Only a later owner reply can close this task question');
        if (!row.selected)
          this.store.db
            .prepare("UPDATE app_chat_questions SET selected='reply',answer_run_id=? WHERE id=?")
            .run(run.id, id);
        this.store.event('chat.updated', { cardId: id }, run.agentId, run.threadId);
        return this.questionView(this.question(id));
      })
      .immediate();
  }
  ask(runId: string, callId: string, input: unknown) {
    const fields = askChoicesSchema.parse(input),
      payload = JSON.stringify(fields);
    return this.store.db
      .transaction(() => {
        const run = this.actor(runId, true);
        const prior = this.store.db
          .prepare('SELECT * FROM app_chat_questions WHERE run_id=? AND call_id=?')
          .get(run.id, callId) as Question | undefined;
        if (prior) {
          if (prior.payload !== payload)
            throw new AppError(409, 'This question call has different content');
          return this.questionView(prior);
        }
        if (
          this.store.thread(run.threadId).kind === 'task' &&
          (this.pendingTaskQuestion(run.threadId) ||
            this.store.customCards.pendingTaskCard(run.threadId))
        )
          throw new AppError(
            409,
            'This task is already waiting for an owner answer. Reuse its saved question',
          );
        if (
          run.taskId &&
          this.store.thread(run.threadId).kind === 'task' &&
          (
            this.store.db
              .prepare('SELECT latest_run_id FROM app_tasks WHERE id=?')
              .get(run.taskId) as { latest_run_id: string }
          ).latest_run_id !== run.id
        )
          throw new AppError(
            409,
            'New guidance is already queued for this task. Finish this turn before asking another question',
          );
        const id = crypto.randomUUID();
        this.store.db
          .prepare('INSERT INTO app_chat_questions VALUES(?,?,?,?,?,?,NULL,NULL,?)')
          .run(id, run.threadId, run.agentId, run.id, callId, payload, new Date().toISOString());
        let taskTarget: { delegator_id: string; return_thread_id: string } | undefined;
        if (run.taskId && this.store.thread(run.threadId).kind === 'task') {
          taskTarget = this.store.db
            .prepare('SELECT delegator_id, return_thread_id FROM app_tasks WHERE id=?')
            .get(run.taskId) as { delegator_id: string; return_thread_id: string };
          this.store.db
            .prepare(
              `INSERT INTO app_coordination(id,task_id,kind,sender_id,recipient_id,source_run_id,request_key,status,content,created_at)
            VALUES(?,?,'question',?,?,?,?, 'asked',?,?)`,
            )
            .run(
              crypto.randomUUID(),
              run.taskId,
              run.agentId,
              taskTarget.delegator_id,
              run.id,
              stableOperationId(`task-question:${id}`),
              JSON.stringify({ questionId: id }),
              new Date().toISOString(),
            );
        }
        this.repost(run.threadId, {
          kind: 'choice',
          id,
          requestKey: stableOperationId('question:' + runId + ':' + callId),
        });
        if (taskTarget && taskTarget.return_thread_id !== run.threadId)
          this.store.event(
            'chat.updated',
            { cardId: id },
            taskTarget.delegator_id,
            taskTarget.return_thread_id,
          );
        return this.questionView(this.question(id));
      })
      .immediate();
  }
  choose(threadId: string, id: string, option: string) {
    return this.store.db
      .transaction(() => {
        const row = this.question(id);
        if (!canPresentChatAction(this.store, threadId, row.thread_id, row.agent_id))
          throw new AppError(404, 'Choice card is in another conversation');
        const view = this.questionView(row),
          selected = view.options.find((o) => o.id === option);
        if (!selected) throw new AppError(400, 'Choose an option on this card');
        if (row.selected) {
          if (row.selected !== option) throw new AppError(409, 'This card was already answered');
          return { card: view, run: this.store.run(row.answer_run_id!), created: false };
        }
        this.assertTaskAnswer(row);
        const admission = this.store.admit(
          row.thread_id,
          `For “${view.title}”, I chose ${option} — ${selected.label}.`,
          stableOperationId('chat-choice:' + id),
        );
        this.store.db
          .prepare(
            'UPDATE app_chat_questions SET selected=?,answer_run_id=? WHERE id=? AND selected IS NULL',
          )
          .run(option, admission.run.id, id);
        this.store.event('chat.updated', { cardId: id }, row.agent_id, row.thread_id);
        if (threadId !== row.thread_id)
          this.store.event(
            'chat.updated',
            { cardId: id },
            this.store.thread(threadId).agentId,
            threadId,
          );
        return { ...admission, card: this.questionView(this.question(id)) };
      })
      .immediate();
  }
  /** A completed question turn is a waiting task, never a finished assignment/result. */
  taskQuestionState(threadId: string): 'waiting' | 'cancelled' | null {
    const row = this.store.db
      .prepare(
        `SELECT q.selected,r.status FROM app_chat_questions q
      JOIN app_tasks t ON t.thread_id=q.thread_id AND t.latest_run_id=q.run_id
      JOIN app_runs r ON r.id=q.run_id WHERE q.thread_id=? ORDER BY q.rowid DESC LIMIT 1`,
      )
      .get(threadId) as { selected: string | null; status: string } | undefined;
    const choiceState =
      row?.status === 'completed'
        ? row.selected === null
          ? 'waiting'
          : row.selected === 'cancelled'
            ? 'cancelled'
            : null
        : null;
    return choiceState ?? this.store.customCards.taskCardState(threadId);
  }
  pendingTaskQuestion(threadId: string) {
    const row = this.store.db
      .prepare(
        `SELECT q.* FROM app_chat_questions q
      JOIN app_tasks t ON t.thread_id=q.thread_id AND t.latest_run_id=q.run_id
      JOIN app_runs r ON r.id=q.run_id WHERE q.thread_id=? AND q.selected IS NULL
      AND r.status IN ('running','completed') ORDER BY q.rowid DESC LIMIT 1`,
      )
      .get(threadId) as Question | undefined;
    return row ? this.questionView(row) : null;
  }
  private assertTaskAnswer(row: Question) {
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
        'This task question is no longer waiting. Inspect its current work before continuing',
      );
  }
  answerTask(
    threadId: string,
    questionId: string,
    text: string,
    requestKey: string,
    senderId: string,
  ) {
    const row = this.question(questionId);
    if (row.thread_id !== threadId || this.store.thread(threadId).kind !== 'task')
      throw new AppError(409, 'The question does not belong to this task');
    if (row.selected)
      throw new AppError(409, 'This task question was already answered or cancelled');
    this.assertTaskAnswer(row);
    const admitted = this.store.admit(threadId, text, requestKey, {
      origin: 'task',
      taskId: this.store.thread(threadId).taskId!,
      senderAgentId: senderId,
    });
    this.store.db
      .prepare("UPDATE app_chat_questions SET selected='reply',answer_run_id=? WHERE id=?")
      .run(admitted.run.id, row.id);
    this.store.event('chat.updated', { cardId: row.id }, row.agent_id, row.thread_id);
    return admitted;
  }
  cancelTaskQuestions(threadId: string) {
    const rows = this.store.db
      .prepare(
        `SELECT q.id FROM app_chat_questions q JOIN app_tasks t
      ON t.thread_id=q.thread_id AND t.latest_run_id=q.run_id WHERE q.thread_id=? AND q.selected IS NULL`,
      )
      .all(threadId) as { id: string }[];
    for (const row of rows) {
      this.store.db
        .prepare("UPDATE app_chat_questions SET selected='cancelled' WHERE id=?")
        .run(row.id);
      this.store.event(
        'chat.updated',
        { cardId: row.id },
        this.store.thread(threadId).agentId,
        threadId,
      );
    }
    this.store.customCards.cancelTaskCards(threadId);
  }
  choiceForChat(threadId: string, id: string) {
    const row = this.question(id);
    if (!canPresentChatAction(this.store, threadId, row.thread_id, row.agent_id))
      throw new AppError(404, 'Choice card is in another conversation');
    return this.questionView(row);
  }
  private reference(threadId: string, input: z.infer<typeof cardReferenceSchema>): unknown {
    const thread = this.store.thread(threadId);
    if (input.kind === 'choice') {
      return this.choiceForChat(threadId, input.id);
    }
    if (input.kind === 'message-draft') {
      const draft = this.store.messageDrafts.get('gmail', input.id),
        source = this.store.agent(draft.source.agentId),
        owner = this.store.agent(thread.agentId);
      if (
        draft.source.threadId !== threadId &&
        !(
          thread.kind === 'main' &&
          (source.id === owner.id || (owner.role === 'companion' && source.parentId === owner.id))
        )
      )
        throw new AppError(403, 'Draft is outside this conversation');
      return draft;
    }
    if (input.kind === 'rule-draft') {
      const row = this.store.db
        .prepare('SELECT thread_id,agent_id FROM app_rule_drafts WHERE id=?')
        .get(input.id) as { thread_id: string; agent_id: string } | undefined;
      if (!row || !canPresentChatAction(this.store, threadId, row.thread_id, row.agent_id))
        throw new AppError(404, 'Setup card is in another conversation');
      return this.store.ruleDrafts.get(input.id);
    }
    if (input.kind === 'trigger-handoff-draft') {
      const handoff = this.store.triggerHandoffs.get(input.id);
      if (handoff.companionThreadId !== threadId)
        throw new AppError(404, 'Standing-task card is not in this conversation');
      return handoff;
    }
    return this.store.directoryGate.getForChat(threadId, input.id);
  }
  repost(threadId: string, raw: unknown, draftPresentationRunId?: string) {
    const input = repostCardSchema.parse(raw);
    return this.store.db
      .transaction(() => {
        const value = this.reference(threadId, input) as any;
        // Cross-chat presentation retains a source-local reference, readable by older backends.
        const sourceThread =
          input.kind === 'message-draft' || input.kind === 'trigger-handoff-draft'
            ? threadId
            : input.kind === 'rule-draft'
              ? value.sourceThreadId
              : value.threadId;
        // The reserved prefix binds agent draft placements to their reply without a schema migration.
        const requestKey = draftPresentationRunId && input.kind === 'message-draft'
          ? `draft-present:${draftPresentationRunId}:${input.requestKey}`
          : sourceThread === threadId
            ? input.requestKey
            : stableOperationId('card-presentation:' + threadId + ':' + input.requestKey);
        const prior = this.store.db
          .prepare('SELECT * FROM app_chat_card_posts WHERE request_key=?')
          .get(requestKey) as Post | undefined;
        if (prior) {
          if (
            prior.thread_id !== sourceThread ||
            prior.kind !== input.kind ||
            prior.reference_id !== input.id
          )
            throw new AppError(409, 'This repost key belongs to another card');
          return { post: this.postView(prior, threadId), replayed: true };
        }
        if (draftPresentationRunId && input.kind === 'message-draft' && value.status === 'dismissed')
          throw new AppError(409, 'This draft was dismissed and cannot be reopened as editable');
        const count = (
          this.store.db
            .prepare('SELECT count(*) AS n FROM app_chat_card_posts WHERE thread_id=?')
            .get(sourceThread) as { n: number }
        ).n;
        if (count >= 10000) throw new AppError(429, 'Card history needs review');
        const id = crypto.randomUUID();
        const createdAt = new Date().toISOString();
        this.store.db
          .prepare('INSERT INTO app_chat_card_posts VALUES(?,?,?,?,?,?)')
          .run(id, sourceThread, input.kind, input.id, requestKey, createdAt);
        this.store.event(
          'chat.updated',
          { cardId: input.id, postId: id },
          this.store.thread(threadId).agentId,
          threadId,
        );
        return {
          post: {
            id,
            threadId,
            kind: input.kind,
            referenceId: input.id,
            createdAt,
            value,
          },
          replayed: false,
        };
      })
      .immediate();
  }
  repostFromRun(runId: string, callId: string, raw: unknown) {
    const run = this.actor(runId, true);
    return this.repost(run.threadId, {
      ...cardReferenceSchema.parse(raw),
      requestKey: stableOperationId('chat-repost:' + run.id + ':' + callId),
    }, run.id);
  }
  private postView(row: Post, target = row.thread_id) {
    return {
      id: row.id,
      threadId: target,
      kind: row.kind,
      referenceId: row.reference_id,
      createdAt: row.created_at,
      value: this.reference(target, { kind: row.kind, id: row.reference_id }),
    };
  }
  postForChat(threadId: string, id: string) {
    const row = this.store.db.prepare('SELECT * FROM app_chat_card_posts WHERE id=?').get(id) as
      Post | undefined;
    if (!row) throw new AppError(404, 'Saved chat card was not found');
    return this.postView(row, threadId);
  }
  page(threadId: string, before?: string, ownerView = false) {
    const thread = this.store.thread(threadId),
      agent = this.store.agent(thread.agentId);
    const expanded = ownerView && thread.kind === 'main';
    // Standing tasks are only emitted by the opted-in owner action feed.
    const where =
      "p.kind<>'trigger-handoff-draft' AND " +
      (expanded
        ? '(p.thread_id=@thread OR t.agent_id=@agent OR (@companion=1 AND a.parent_id=@agent))'
        : 'p.thread_id=@thread');
    const args = {
      thread: threadId,
      agent: agent.id,
      companion: agent.role === 'companion' ? 1 : 0,
      before: null as number | null,
    };
    const from =
      'FROM app_chat_card_posts p JOIN app_threads t ON t.id=p.thread_id JOIN app_agents a ON a.id=t.agent_id';
    if (before) {
      const cursor = this.store.db
        .prepare('SELECT p.rowid AS n ' + from + ' WHERE p.id=@id AND ' + where)
        .get({ ...args, id: before }) as { n: number } | undefined;
      if (!cursor) throw new AppError(400, 'Card cursor belongs to another conversation');
      args.before = cursor.n;
    }
    const rows = this.store.db
      .prepare(
        'SELECT p.* ' +
          from +
          ' WHERE ' +
          where +
          ' AND (@before IS NULL OR p.rowid<@before) ORDER BY p.rowid DESC LIMIT 21',
      )
      .all(args) as Post[];
    const cards = rows.slice(0, 20).flatMap((row) => {
      try {
        return [this.postView(row, threadId)];
      } catch (e) {
        if (e instanceof AppError && [403, 404, 410].includes(e.status)) return [];
        throw e;
      }
    });
    return {
      threadId,
      cards,
      nextBefore: rows.length > 20 ? rows[19].id : null,
      recentReactions: this.recentReactions(),
    };
  }
  context(runId: string) {
    const run = this.actor(runId, true);
    const page = this.page(run.threadId);
    const cards = { threadId: page.threadId, cards: page.cards, nextBefore: page.nextBefore };
    const messages = this.store
      .messages(run.threadId)
      .slice(-20)
      .map((m: any) => ({
        id: m.id,
        role: m.role,
        content: m.content.slice(0, 2000),
        reactions: this.reactions(m.id),
        ...(m.replyTo ? { replyTo: m.replyTo } : {}),
      }));
    return {
      threadId: run.threadId,
      messages,
      cards,
      customCards: (
        this.store.db
          .prepare('SELECT id FROM app_custom_cards WHERE thread_id=? ORDER BY rowid DESC LIMIT 10')
          .all(run.threadId) as { id: string }[]
      ).map((r) => this.store.customCards.forChat(run.threadId, r.id)),
      drafts: this.store.messageDrafts.conversation(run.threadId),
      preparedWork: this.store.ruleDrafts.page(run.threadId),
      standingTasks: this.store.db
        .prepare(
          `SELECT h.id,h.title,h.status,h.revision,'trigger-handoff-draft' AS kind
           FROM app_trigger_handoffs h WHERE h.companion_thread_id=?
           AND NOT EXISTS(SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=h.executor_id)
           ORDER BY h.updated_at DESC,h.id DESC LIMIT 20`,
        )
        .all(run.threadId),
      permissions: (
        this.store.db
          .prepare(
            'SELECT id FROM app_directory_requests WHERE thread_id=? ORDER BY rowid DESC LIMIT 10',
          )
          .all(run.threadId) as { id: string }[]
      ).map((row) => this.store.directoryGate.getForChat(run.threadId, row.id)),
    };
  }
}
