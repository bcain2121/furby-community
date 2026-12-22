import crypto from 'node:crypto';
import { z } from 'zod';
import { parseModelName } from '../models/model-selection.js';
import { APP_LIMITS, createTaskSchema, taskFieldsSchema } from './contracts.js';
import { defaultModelPolicy } from './model-policy-contracts.js';
import { AppError, AppStore, now, uuid, type AppRun } from './store.js';
import { fileEffectSummary } from './file-effect-summary.js';
import type { AppModelDescriptor } from './model-policy-contracts.js';
import { AppTaskModels } from './task-models.js';
import { rejectAuthChatInput } from './auth-input-policy.js';
import { watchOutcome, deliverWatchOutcome } from './watch-delivery.js';
import { ensureReportLevels, scheduledResultIsQuiet } from './scheduled-reporting.js';

export const TASK_TOOL_LIMITS = Object.freeze({ pageSize: 5, maxPageSize: 10 });
export const taskToolQuerySchema = z
  .object({
    taskId: z.uuid().optional(),
    before: z.uuid().optional(),
    limit: z.number().int().min(1).max(TASK_TOOL_LIMITS.maxPageSize).optional(),
  })
  .strict()
  .refine((query) => !query.taskId || (!query.before && query.limit === undefined), {
    message: 'Use taskId alone for an exact task, or before/limit for a task page',
  });
type TaskInput = z.input<typeof taskFieldsSchema>;
type TaskRow = {
  id: string;
  request_key: string;
  payload_hash: string;
  delegator_id: string;
  executor_id: string;
  source_run_id: string | null;
  source_thread_id: string;
  thread_id: string;
  return_thread_id: string;
  title: string;
  brief: string;
  model_pin: string | null;
  thinking_pin: string | null;
  max_seconds: number;
  max_tool_calls: number;
  latest_run_id: string | null;
  created_at: string;
  updated_at: string;
};
type Receipt = {
  id: string;
  task_id: string;
  kind: string;
  sender_id: string | null;
  recipient_id: string;
  source_run_id: string | null;
  return_run_id: string | null;
  request_key: string;
  status: string;
  content: string;
  created_at: string;
};
const terminal = new Set(['completed', 'failed', 'cancelled', 'interrupted']);
const digest = (value: string) => crypto.createHash('sha256').update(value).digest('hex');
/** Stable internal keys make crash recovery a delivery retry, never a second assignment. */
function keyFor(value: string) {
  const bytes = crypto.createHash('sha256').update(value).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const h = bytes.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** App-owned durable assignments. There is one persistent identity and a distinct Pi context per work thread. */
export class AppTasks {
  readonly modelSelections: AppTaskModels;
  constructor(
    private readonly store: AppStore,
    private readonly models: () => Promise<
      {
        id: string;
        name?: string;
        provider?: string;
        thinkingLevels?: AppModelDescriptor['thinkingLevels'];
      }[]
    >,
  ) {
    this.modelSelections = new AppTaskModels(store, (id) => this.get(id, false));
    ensureReportLevels(store);
  }
  private row(id: string): TaskRow {
    const row = this.store.db.prepare('SELECT * FROM app_tasks WHERE id=?').get(id) as
      TaskRow | undefined;
    if (!row) throw new AppError(404, 'Task not found');
    return row;
  }
  private timeLimit(task: TaskRow, run?: AppRun | null) {
    // Keep the positive stored fallback for old clients and a code-only rollback.
    // Only new interactive delegations opt out of the default aggregate limit.
    if (!this.store.db.prepare('SELECT 1 FROM app_task_without_deadline WHERE task_id=?').get(task.id))
      return run?.modelPolicy?.maxSeconds ?? task.max_seconds;
    const snapshot = run && this.store.modelPolicies.policyForRun(run.id);
    const ownerSeconds = (snapshot ?? this.store.modelPolicies.get(task.executor_id)).maxSeconds;
    return ownerSeconds === defaultModelPolicy(task.executor_id).maxSeconds ? null : ownerSeconds;
  }
  get(id: string, full = true) {
    const row = this.row(id);
    if (
      this.store.minionDeletions.isDeleted(row.executor_id) ||
      this.store.minionDeletions.isDeleted(row.delegator_id)
    )
      throw new AppError(410, 'This Minion task was deleted and is no longer available');
    const run = row.latest_run_id ? this.store.run(row.latest_run_id) : null;
    const peer = this.store.peers.taskInfo(id);
    const timeLimit = this.timeLimit(row, run);
    const receipt = this.store.db
      .prepare(
        "SELECT status FROM app_coordination WHERE task_id=? AND source_run_id=? AND kind IN ('result','result-retry') ORDER BY rowid DESC LIMIT 1",
      )
      .get(id, row.latest_run_id) as { status: string } | undefined;
    return {
      id: row.id,
      delegatorId: row.delegator_id,
      executorId: row.executor_id,
      sourceRunId: row.source_run_id,
      sourceThreadId: row.source_thread_id,
      threadId: row.thread_id,
      returnThreadId: row.return_thread_id,
      title: row.title,
      brief: full ? row.brief : row.brief.slice(0, 500),
      briefTruncated: !full && row.brief.length > 500,
      modelPin: row.model_pin,
      thinkingPin: row.thinking_pin,
      maxSeconds: timeLimit ?? row.max_seconds,
      hasTimeLimit: timeLimit !== null,
      maxToolCalls: row.max_tool_calls,
      latestRunId: row.latest_run_id,
      status:
        peer?.status ??
        this.store.chatInteractions.taskQuestionState(row.thread_id) ??
        (run && this.store.browserHandoffs?.stoppedTask(row.id, run.id) ? 'cancelled' : null) ??
        (run && this.store.peers.isStoppedRun(run.id)
          ? run.status === 'cancel_requested'
            ? 'cancel_requested'
            : 'cancelled'
          : this.store.peers.waitingThread(row.thread_id) ||
              (run?.status === 'completed' &&
                this.store.hasPendingTaskOwnerGate(row.id, row.thread_id, row.latest_run_id))
            ? 'waiting'
            : (run?.status ?? 'queued')),
      requestedModel: run?.requestedModel ?? null,
      effectiveModel: run?.effectiveModel ?? null,
      modelReason: run?.modelReason ?? null,
      reportStatus: peer
        ? ['pending', 'saved', 'blocked'].includes(peer.replyStatus)
          ? 'pending'
          : ['queued', 'delivered', 'failed'].includes(peer.replyStatus)
            ? peer.replyStatus
            : 'none'
        : receipt?.status === 'quiet'
          ? 'none'
          : (receipt?.status ?? 'none'),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      peer,
      pendingQuestion: this.store.chatInteractions.pendingTaskQuestion(row.thread_id),
      modelPolicy: run?.modelPolicy ?? null,
      modelSelection: peer ? null : this.modelSelections.get(id),
      schedule: this.store.schedules.occurrences.taskInfo(id),
      ...(run && this.store.watchAnalysis.forRun(run.id)
        ? { watch: watchOutcome(this.store, run.id) }
        : {}),
    };
  }
  page(before?: string) {
    const cursor = before
      ? (this.store.db.prepare('SELECT rowid FROM app_tasks WHERE id=?').get(before) as
          { rowid: number } | undefined)
      : undefined;
    if (before && !cursor) throw new AppError(400, 'Invalid task cursor');
    const rows = this.store.db
      .prepare(
        'SELECT id FROM app_tasks WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_tasks.executor_id OR d.agent_id=app_tasks.delegator_id) AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?',
      )
      .all(cursor?.rowid ?? null, cursor?.rowid ?? null, APP_LIMITS.pageSize + 1) as {
      id: string;
    }[];
    return {
      tasks: rows.slice(0, APP_LIMITS.pageSize).map((r) => this.get(r.id, false)),
      nextBefore: rows.length > APP_LIMITS.pageSize ? rows[APP_LIMITS.pageSize - 1].id : null,
    };
  }
  snapshot() {
    const ids = this.store.db
      .prepare(
        `SELECT id FROM app_tasks WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_tasks.executor_id OR d.agent_id=app_tasks.delegator_id) AND (id IN (SELECT id FROM app_tasks WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_tasks.executor_id OR d.agent_id=app_tasks.delegator_id) ORDER BY rowid DESC LIMIT 100)
      OR id IN (SELECT m.task_id FROM app_run_meta m JOIN app_runs r ON r.id=m.run_id WHERE r.status IN ('queued','running','cancel_requested'))
      OR id IN (SELECT task_id FROM app_coordination WHERE status IN ('pending','queued') ORDER BY rowid LIMIT 100)
      OR latest_run_id IN (SELECT run_id FROM app_chat_questions WHERE selected IS NULL)
      OR id IN (SELECT task_id FROM app_peer_work WHERE status IN ('queued','running','waiting','reply_blocked','cancel_requested'))
      OR thread_id IN (SELECT source_thread_id FROM app_peer_roots WHERE status='active')) ORDER BY rowid DESC`,
      )
      .all() as { id: string }[];
    return ids.map((r) => this.get(r.id, false));
  }
  directory(actorId: string) {
    const actor = this.store.agent(actorId);
    return this.store
      .agents()
      .filter((a) => a.id === actorId || (actor.role === 'companion' && a.parentId === actorId))
      .map((a) => ({
        id: a.id,
        name: a.name,
        role: a.role,
        purpose: a.purpose,
        status: a.status,
        model: a.model,
      }));
  }
  forActor(actorId: string) {
    const actor = this.store.agent(actorId);
    const rows = this.store.db
      .prepare(
        `SELECT id FROM app_tasks WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_tasks.executor_id OR d.agent_id=app_tasks.delegator_id) AND (?='companion' OR executor_id=? OR delegator_id=?) AND
      (id IN (SELECT id FROM app_tasks WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_tasks.executor_id OR d.agent_id=app_tasks.delegator_id) AND (?='companion' OR executor_id=? OR delegator_id=?) ORDER BY rowid DESC LIMIT 100)
       OR id IN (SELECT m.task_id FROM app_run_meta m JOIN app_runs r ON r.id=m.run_id WHERE r.status IN ('queued','running','cancel_requested'))
       OR id IN (SELECT task_id FROM app_coordination WHERE status='pending' ORDER BY rowid LIMIT 100)
       OR latest_run_id IN (SELECT run_id FROM app_chat_questions WHERE selected IS NULL)
      OR id IN (SELECT task_id FROM app_peer_work WHERE status IN ('queued','running','waiting','reply_blocked','cancel_requested'))
       OR thread_id IN (SELECT source_thread_id FROM app_peer_roots WHERE status='active')) ORDER BY rowid DESC`,
      )
      .all(actor.role, actorId, actorId, actor.role, actorId, actorId) as { id: string }[];
    return rows.map((r) => this.get(r.id, false));
  }
  /** Model-facing status pages omit briefs, saved results and large policy/source catalogues. */
  forTool(actorId: string, input: unknown) {
    const query = taskToolQuerySchema.parse(input);
    const actor = this.store.agent(actorId);
    if (query.taskId) {
      this.authorize(actorId, query.taskId);
      return { tasks: [this.toolSummary(query.taskId, true)], nextBefore: null };
    }
    let cursor: number | null = null;
    if (query.before) {
      this.authorize(actorId, query.before);
      cursor = (
        this.store.db.prepare('SELECT rowid FROM app_tasks WHERE id=?').get(query.before) as {
          rowid: number;
        }
      ).rowid;
    }
    const limit = query.limit ?? TASK_TOOL_LIMITS.pageSize;
    const rows = this.store.db
      .prepare(
        `SELECT id FROM app_tasks WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_tasks.executor_id OR d.agent_id=app_tasks.delegator_id) AND (?='companion' OR executor_id=? OR delegator_id=?)
        AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT ?`,
      )
      .all(actor.role, actor.id, actor.id, cursor, cursor, limit + 1) as { id: string }[];
    return {
      tasks: rows.slice(0, limit).map((row) => this.toolSummary(row.id, false)),
      nextBefore: rows.length > limit ? rows[limit - 1].id : null,
    };
  }
  private toolSummary(id: string, exact: boolean) {
    const task = this.get(id, false),
      question = task.pendingQuestion;
    return {
      id: task.id,
      title: task.title,
      delegatorId: task.delegatorId,
      executorId: task.executorId,
      sourceRunId: task.sourceRunId,
      sourceThreadId: task.sourceThreadId,
      threadId: task.threadId,
      returnThreadId: task.returnThreadId,
      latestRunId: task.latestRunId,
      status: task.status,
      reportStatus: task.reportStatus,
      maxSeconds: task.maxSeconds,
      hasTimeLimit: task.hasTimeLimit,
      maxToolCalls: task.maxToolCalls,
      pendingQuestion: question
        ? {
            id: question.id,
            title: question.title,
            agentId: question.agentId,
            threadId: question.threadId,
            runId: question.runId,
            selected: question.selected,
            canCancelTask: question.canCancelTask,
            ...(exact
              ? { body: question.body, options: question.options }
              : { optionsOmitted: true }),
          }
        : null,
      peer: task.peer
        ? {
            id: task.peer.id,
            status: task.peer.status,
            replyStatus: task.peer.replyStatus,
            readOnlyReason: task.peer.readOnlyReason,
          }
        : null,
    };
  }
  private authorize(actorId: string, taskId: string) {
    const actor = this.store.agent(actorId);
    const task = this.row(taskId);
    if (
      actor.role !== 'companion' &&
      task.executor_id !== actor.id &&
      task.delegator_id !== actor.id
    )
      throw new AppError(404, 'Task not found');
    return task;
  }
  result(actorId: string, taskId: string, offset = 0, sourceRunId?: string) {
    this.store.peers.authorizeTaskResult(actorId, taskId);
    const task = this.authorize(actorId, taskId);
    const id = sourceRunId ?? task.latest_run_id;
    if (!id) return { taskId, status: 'queued', text: '', nextOffset: null };
    const run = this.store.run(id);
    if (run.taskId !== taskId || run.threadId !== task.thread_id)
      throw new AppError(404, 'Task result not found');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > run.output.length)
      throw new AppError(400, 'Invalid result offset');
    const text = run.output.slice(offset, offset + 16_000);
    const current = this.get(taskId);
    return {
      taskId,
      runId: run.id,
      status: ['waiting', 'reply_blocked', 'cancelled'].includes(current.status)
        ? current.status
        : run.status,
      sourceRunStatus: run.status,
      text,
      error: run.error,
      fileEffects: fileEffectSummary(this.store.db, run.id),
      artifacts: this.store.artifacts.createdByRun(run.id),
      gmailDrafts: this.store.gmailDrafts.byRun(run.id),
      nextOffset: offset + text.length < run.output.length ? offset + text.length : null,
    };
  }
  resultForReport(runId: string, offset = 0) {
    const run = this.store.run(runId);
    const receipt = this.store.db
      .prepare(
        "SELECT source_run_id FROM app_coordination WHERE kind IN ('result','result-retry') AND return_run_id=?",
      )
      .get(runId) as { source_run_id: string } | undefined;
    if (run.origin !== 'return' || !run.taskId || !receipt)
      throw new AppError(403, 'This run has no result receipt');
    return this.result(run.agentId, run.taskId, offset, receipt.source_run_id);
  }
  async createForOwner(
    input: z.input<typeof createTaskSchema>,
    reauthorize: () => void = () => {},
  ) {
    const { requestKey, ...fields } = createTaskSchema.parse(input);
    rejectAuthChatInput(fields.brief);
    const companion = this.store.agents().find((a) => a.role === 'companion')!;
    return this.create(companion.id, companion.mainThreadId, null, requestKey, fields, reauthorize);
  }
  /** Internal schedule admission: the occurrence binding commits with the existing task/run. */
  async createForSchedule(
    input: TaskInput,
    requestKey: string,
    returnTo: 'companion' | 'executor',
    reauthorize: () => void,
    onAdmitted: (taskId: string, run: AppRun) => void,
  ) {
    const executor = this.store.agent(input.executorId!);
    const companion = this.store.agents().find((a) => a.role === 'companion')!;
    const actor = returnTo === 'executor' ? executor : companion;
    return this.create(actor.id, actor.mainThreadId, null, requestKey, input, reauthorize, {
      purpose: 'schedule',
      onAdmitted,
    });
  }
  async createFromRun(runId: string, toolCallId: string, input: TaskInput) {
    if (input.modelPin || input.thinkingPin)
      throw new AppError(
        403,
        'Only the owner can pin task intelligence. Inspect the executor policy and use modelRoute for an approved automatic choice',
      );
    const source = this.store.run(runId);
    if (input.modelRoute && this.store.agent(source.agentId).role !== 'companion')
      throw new AppError(403, 'Only the Companion may choose automatic task intelligence');
    return this.create(
      source.agentId,
      source.threadId,
      source.id,
      keyFor(`task:${runId}:${toolCallId}`),
      input,
      () => {
        this.store.claims.assertWorker(runId);
        const current = this.store.run(runId);
        if (
          current.status !== 'running' ||
          current.origin !== 'owner' ||
          this.store.thread(current.threadId).kind !== 'main'
        )
          throw new AppError(403, 'This session cannot delegate. Ask in the identity main chat.');
      },
    );
  }
  /** Bounded, durable routing from the actual owner main turn to its existing assignment. */
  followUpFromRun(runId: string, callId: string, raw: unknown) {
    const input = z
      .object({
        taskId: z.uuid(),
        text: z.string().trim().min(1).max(APP_LIMITS.guidanceCharacters),
        questionId: z.uuid().optional(),
      })
      .strict()
      .parse(raw);
    rejectAuthChatInput(input.text);
    return this.store.db.transaction(() => {
      this.store.claims.assertWorker(runId);
      const source = this.store.run(runId),
        actor = this.store.agent(source.agentId);
      if (
        source.status !== 'running' ||
        source.origin !== 'owner' ||
        actor.status !== 'active' ||
        this.store.thread(source.threadId).kind !== 'main' ||
        this.store.peers.workForRun(source.id)
      )
        throw new AppError(403, 'Only the current owner main conversation may guide an assignment');
      const task = this.row(input.taskId),
        executor = this.store.agent(task.executor_id);
      if (
        task.delegator_id !== actor.id ||
        task.return_thread_id !== source.threadId ||
        !(
          executor.id === actor.id ||
          (actor.role === 'companion' && executor.parentId === actor.id)
        )
      )
        throw new AppError(403, 'This assignment is outside the current identity conversation');
      const key = keyFor(`task-follow-up:${runId}:${callId}`),
        payload = JSON.stringify(input);
      const prior = this.store.db
        .prepare('SELECT * FROM app_coordination WHERE request_key=?')
        .get(key) as Receipt | undefined;
      if (prior) {
        if (prior.content !== payload || prior.task_id !== task.id)
          throw new AppError(409, 'This follow-up call already has different content');
        return {
          task: this.get(task.id),
          run: this.store.run(prior.return_run_id!),
          created: false,
        };
      }
      if (
        executor.status !== 'active' ||
        this.store.peers.isPeerThread(task.thread_id) ||
        this.store.watchAnalysis.forThread(task.thread_id) ||
        this.store.schedules.occurrences.taskInfo(task.id)
      )
        throw new AppError(
          409,
          'This task cannot receive ordinary follow-up. Inspect its identity or reviewed rule',
        );
      if (this.store.customCards.pendingTaskCard(task.thread_id))
        throw new AppError(
          409,
          'This task is waiting for the owner to submit or cancel its active card in chat',
        );
      const pending = this.store.chatInteractions.pendingTaskQuestion(task.thread_id);
      if (pending && input.questionId !== pending.id)
        throw new AppError(
          409,
          'This task needs an answer to its saved question. Inspect pendingQuestion and name that exact questionId; ask the owner if the target is unclear',
        );
      const admission = input.questionId
        ? this.store.chatInteractions.answerTask(
            task.thread_id,
            input.questionId,
            input.text,
            key,
            actor.id,
          )
        : this.store.admit(task.thread_id, input.text, key, {
            origin: 'task',
            taskId: task.id,
            senderAgentId: actor.id,
          });
      this.store.db
        .prepare(
          `INSERT INTO app_coordination(id,task_id,kind,sender_id,recipient_id,source_run_id,return_run_id,request_key,status,content,created_at)
        VALUES(?,?,'guidance',?,?,?,?,?,'accepted',?,?)`,
        )
        .run(
          uuid(),
          task.id,
          actor.id,
          executor.id,
          source.id,
          admission.run.id,
          key,
          payload,
          now(),
        );
      this.store.event(
        'task.updated',
        this.get(task.id, false),
        executor.id,
        task.thread_id,
        admission.run.id,
      );
      return { task: this.get(task.id), ...admission };
    })();
  }
  /** Retry only the read-only return of a saved result, preserving all earlier work/attempt receipts. */
  retryResultFromRun(runId: string, callId: string, raw: unknown) {
    const input = z.object({ taskId: z.uuid(), sourceRunId: z.uuid() }).strict().parse(raw);
    return this.store.db.transaction(() => {
      this.store.claims.assertWorker(runId);
      const request = this.store.run(runId),
        actor = this.store.agent(request.agentId);
      if (
        request.status !== 'running' ||
        request.origin !== 'owner' ||
        actor.status !== 'active' ||
        this.store.thread(request.threadId).kind !== 'main' ||
        this.store.peers.workForRun(request.id)
      )
        throw new AppError(403, 'Recover a result only from the current owner main conversation');
      const task = this.row(input.taskId),
        executor = this.store.agent(task.executor_id);
      if (
        task.delegator_id !== actor.id ||
        task.return_thread_id !== request.threadId ||
        !(
          executor.id === actor.id ||
          (actor.role === 'companion' && executor.parentId === actor.id)
        )
      )
        throw new AppError(403, 'This saved result is outside the current identity conversation');
      const key = keyFor(`task-result-retry:${runId}:${callId}`);
      const prior = this.store.db
        .prepare('SELECT * FROM app_coordination WHERE request_key=?')
        .get(key) as Receipt | undefined;
      if (prior) {
        if (
          prior.kind !== 'result-retry' ||
          prior.task_id !== task.id ||
          prior.source_run_id !== input.sourceRunId
        )
          throw new AppError(409, 'This recovery call already refers to a different saved result');
        return {
          task: this.get(task.id),
          run: this.store.run(prior.return_run_id!),
          created: false,
        };
      }
      const source = this.store.run(input.sourceRunId);
      const original = this.store.db
        .prepare(
          "SELECT * FROM app_coordination WHERE task_id=? AND source_run_id=? AND kind='result'",
        )
        .get(task.id, source.id) as Receipt | undefined;
      if (
        source.taskId !== task.id ||
        source.threadId !== task.thread_id ||
        source.agentId !== task.executor_id ||
        !terminal.has(source.status) ||
        !original ||
        this.store.peers.taskInfo(task.id) ||
        this.store.watchAnalysis.forRun(source.id)
      )
        throw new AppError(
          409,
          'This is not a recoverable saved task result. Inspect its original work',
        );
      const latest = this.store.db
        .prepare(
          "SELECT * FROM app_coordination WHERE task_id=? AND source_run_id=? AND kind IN ('result','result-retry') ORDER BY rowid DESC LIMIT 1",
        )
        .get(task.id, source.id) as Receipt;
      const previous = latest.return_run_id ? this.store.run(latest.return_run_id) : null;
      if (
        latest.status !== 'failed' ||
        !previous ||
        !['failed', 'interrupted', 'cancelled'].includes(previous.status)
      )
        throw new AppError(
          409,
          'This result is already delivered or still returning. Nothing was repeated',
        );
      const admitted = this.store.admit(task.return_thread_id, original.content, key, {
        origin: 'return',
        taskId: task.id,
        senderAgentId: task.executor_id,
      });
      this.store.db
        .prepare(
          `INSERT INTO app_coordination(id,task_id,kind,sender_id,recipient_id,source_run_id,return_run_id,request_key,status,content,created_at)
        VALUES(?,?,'result-retry',?,?,?,?,?,'queued',?,?)`,
        )
        .run(
          uuid(),
          task.id,
          task.executor_id,
          task.delegator_id,
          source.id,
          admitted.run.id,
          key,
          original.content,
          now(),
        );
      this.store.db
        .prepare(
          `INSERT INTO app_coordination(id,task_id,kind,sender_id,recipient_id,source_run_id,return_run_id,request_key,status,content,created_at)
        VALUES(?,?,'result-retry-request',?,?,?,?,?,'accepted',?,?)`,
        )
        .run(
          uuid(),
          task.id,
          actor.id,
          task.executor_id,
          request.id,
          admitted.run.id,
          keyFor(`task-result-retry-request:${runId}:${callId}`),
          JSON.stringify({ sourceRunId: source.id, previousReturnRunId: previous.id }),
          now(),
        );
      this.store.event(
        'task.updated',
        this.get(task.id, false),
        task.executor_id,
        task.thread_id,
        source.id,
      );
      return { task: this.get(task.id), ...admitted };
    })();
  }
  async createForWatch(
    input: TaskInput,
    requestKey: string,
    reauthorize: () => void,
    onAdmitted: (taskId: string, run: AppRun) => void,
  ) {
    const actor = this.store.agents().find((agent) => agent.role === 'companion')!;
    return this.create(actor.id, actor.mainThreadId, null, requestKey, input, reauthorize, {
      purpose: 'watch',
      onAdmitted,
    });
  }
  /** Called by the authenticated file-card decision; no awaited model lookup or new authority. */
  createForReviewedFile(approvalRun: AppRun, cardId: string, recipientId: string, versionId: string, brief: { title: string; brief: string }) {
    const reauthorize = () => {
      const actor = this.store.agent(approvalRun.agentId);
      if (approvalRun.origin !== 'owner' || actor.role !== 'companion' || actor.mainThreadId !== approvalRun.threadId)
        throw new AppError(403, 'File task approval must belong to Companion chat');
    };
    const created = this.create(
      approvalRun.agentId, approvalRun.threadId, approvalRun.id,
      keyFor(`file-share-task:${cardId}`), { ...brief, executorId: recipientId }, reauthorize,
      undefined, versionId,
    );
    if (created instanceof Promise) throw new Error('Reviewed file tasks require synchronous admission');
    return created;
  }
  private create(
    delegatorId: string,
    sourceThreadId: string,
    sourceRunId: string | null,
    requestKey: string,
    input: TaskInput,
    reauthorize: () => void,
    internal?: { purpose: 'schedule' | 'watch'; onAdmitted: (taskId: string, run: AppRun) => void },
    reviewedFileVersionId?: string,
  ) {
    const fields = taskFieldsSchema.parse(input);
    const withoutDeadline = sourceRunId !== null && !internal;
    const actor = this.store.agent(delegatorId);
    const executorId = fields.executorId ?? actor.id;
    const normalized = {
      ...fields,
      executorId,
      modelPin: fields.modelPin ? parseModelName(fields.modelPin).canonical : undefined,
    };
    const payloadHash = digest(
      JSON.stringify({
        delegatorId,
        sourceThreadId,
        sourceRunId,
        ...normalized,
        ...(internal ? { purpose: internal.purpose } : {}),
        ...(reviewedFileVersionId ? { reviewedFileVersionId } : {}),
      }),
    );
    const prior = () => {
      const row = this.store.db
        .prepare('SELECT id,payload_hash FROM app_tasks WHERE request_key=?')
        .get(requestKey) as { id: string; payload_hash: string } | undefined;
      if (!row) return null;
      if (row.payload_hash !== payloadHash)
        throw new AppError(409, 'Request key was already used with different content');
      return { task: this.get(row.id), created: false };
    };
    const check = () => {
      reauthorize();
      const delegator = this.store.agent(delegatorId);
      const executor = this.store.agent(executorId);
      if (delegator.status !== 'active' || executor.status !== 'active')
        throw new AppError(409, 'The delegator or executor is paused or archived');
      if (
        executor.id !== actor.id &&
        !(delegator.role === 'companion' && executor.parentId === delegator.id)
      )
        throw new AppError(403, 'This identity cannot assign to that executor');
      if (fields.modelRoute && !fields.modelPin && !fields.thinkingPin)
        this.store.modelPolicies.route(executorId, fields.modelRoute);
      if (
        sourceRunId &&
        (
          this.store.db
            .prepare('SELECT count(*) AS n FROM app_tasks WHERE source_run_id=?')
            .get(sourceRunId) as { n: number }
        ).n >= APP_LIMITS.taskFanOut
      )
        throw new AppError(429, 'This turn has reached its assignment limit');
    };
    reauthorize();
    const previous = prior();
    if (previous) return previous;
    check();
    const persist = this.store.db.transaction(() => {
      reauthorize();
      const duplicate = prior();
      if (duplicate) return duplicate;
      check();
      const id = uuid();
      const threadId = uuid();
      const timestamp = now();
      this.store.db
        .prepare(
          "INSERT INTO app_threads(id,agent_id,kind,title,created_at) VALUES(?,?,'task',?,?)",
        )
        .run(threadId, executorId, fields.title, timestamp);
      this.store.db
        .prepare(
          `INSERT INTO app_tasks(id,request_key,payload_hash,delegator_id,executor_id,source_run_id,source_thread_id,thread_id,return_thread_id,
        title,brief,model_pin,thinking_pin,max_seconds,max_tool_calls,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          requestKey,
          payloadHash,
          actor.id,
          executorId,
          sourceRunId,
          sourceThreadId,
          threadId,
          actor.mainThreadId,
          fields.title,
          fields.brief,
          normalized.modelPin ?? null,
          fields.thinkingPin ?? null,
          withoutDeadline ? taskFieldsSchema.shape.maxSeconds.parse(undefined) : fields.maxSeconds,
          fields.maxToolCalls,
          timestamp,
          timestamp,
        );
      if (withoutDeadline)
        this.store.db.prepare('INSERT INTO app_task_without_deadline VALUES(?)').run(id);
      if (fields.modelRoute && !fields.modelPin && !fields.thinkingPin)
        this.store.db
          .prepare('INSERT INTO app_task_model_routes VALUES(?,?,?,?)')
          .run(
            id,
            fields.modelRoute.model,
            fields.modelRoute.thinking,
            fields.modelRoute.policyRevision,
          );
      const admitted = this.store.admit(threadId, fields.brief, keyFor(`initial:${id}`), {
        origin: 'task',
        taskId: id,
        senderAgentId: actor.id,
      });
      if (reviewedFileVersionId)
        this.store.attachments.recordReviewedTaskInput(admitted.run.id, reviewedFileVersionId);
      internal?.onAdmitted(id, admitted.run);
      this.store.db
        .prepare(
          `INSERT INTO app_coordination(id,task_id,kind,sender_id,recipient_id,source_run_id,request_key,status,content,created_at)
        VALUES(?,?,'assignment',?,?,?,?, 'accepted',?,?)`,
        )
        .run(
          uuid(),
          id,
          actor.id,
          executorId,
          sourceRunId,
          keyFor(`assignment:${id}`),
          fields.brief,
          timestamp,
        );
      if (!internal) {
        const messageId = uuid();
        this.store.db
          .prepare("INSERT INTO app_messages VALUES(?,?,NULL,'coordination',?,?)")
          .run(messageId, sourceThreadId, `Started a work thread: ${fields.title}`, timestamp);
        this.store.db.prepare('INSERT INTO app_message_task_refs VALUES(?,?)').run(messageId, id);
      }
      const task = this.get(id);
      this.store.event('task.created', task, executorId, threadId);
      return { task, created: true };
    });
    if (!normalized.modelPin && !fields.thinkingPin && !fields.modelRoute) return persist();
    return this.models().then((descriptors) => {
      const registry = descriptors.map((m) => ({ ...m, name: m.name ?? m.id, provider: m.provider ?? m.id.split('/')[0] }));
      const executor = this.store.agent(executorId);
      const pinned = !!(normalized.modelPin || fields.thinkingPin);
      this.store.modelPolicies.validateModel(
        registry,
        pinned ? (normalized.modelPin ?? executor.model) : fields.modelRoute!.model,
        pinned ? (fields.thinkingPin ?? executor.thinking) : fields.modelRoute!.thinking,
      );
      return persist();
    });
  }
  limits(run: AppRun) {
    const peer = this.store.peers.limits(run.id);
    if (peer) return peer;
    if (run.origin === 'return')
      return { seconds: 300, toolCalls: 8, outputCharacters: APP_LIMITS.taskOutputCharacters };
    if (run.taskId) {
      const task = this.row(run.taskId);
      const policy = this.store.modelPolicies.info(run.id);
      return {
        seconds: this.timeLimit(task, run),
        toolCalls: policy?.maxToolCalls ?? task.max_tool_calls,
        outputCharacters: APP_LIMITS.taskOutputCharacters,
      };
    }
    return null;
  }
  /** At most one return admission per terminal execution, recovered independently from the worker. */
  sweep() {
    this.store.watchAnalysis.reconcile();
    this.store.db.transaction(() => {
      const unavailable = this.store.db
        .prepare(
          `SELECT q.id,q.agent_id,q.thread_id FROM app_chat_questions q
        JOIN app_tasks t ON t.thread_id=q.thread_id JOIN app_runs r ON r.id=q.run_id
        WHERE q.selected IS NULL AND r.status IN ('failed','cancelled','interrupted')`,
        )
        .all() as { id: string; agent_id: string; thread_id: string }[];
      for (const q of unavailable) {
        this.store.db
          .prepare("UPDATE app_chat_questions SET selected='cancelled' WHERE id=?")
          .run(q.id);
        this.store.event('chat.updated', { cardId: q.id }, q.agent_id, q.thread_id);
      }
      const questions = this.store.db
        .prepare(
          `SELECT q.id,q.run_id,t.id AS task_id,t.executor_id,t.delegator_id,t.thread_id,t.return_thread_id
        FROM app_chat_questions q JOIN app_tasks t ON t.latest_run_id=q.run_id
        JOIN app_runs r ON r.id=q.run_id WHERE q.selected IS NULL AND r.status='completed'
        AND NOT EXISTS(SELECT 1 FROM app_coordination c WHERE c.kind='question' AND c.source_run_id=q.run_id AND c.status='waiting') LIMIT 20`,
        )
        .all() as {
        id: string;
        run_id: string;
        task_id: string;
        executor_id: string;
        delegator_id: string;
        thread_id: string;
        return_thread_id: string;
      }[];
      for (const q of questions) {
        this.store.db
          .prepare(
            `INSERT INTO app_coordination(id,task_id,kind,sender_id,recipient_id,source_run_id,request_key,status,content,created_at)
          VALUES(?,?,'question',?,?,?,?,'waiting',?,?) ON CONFLICT(request_key) DO UPDATE SET status='waiting'`,
          )
          .run(
            uuid(),
            q.task_id,
            q.executor_id,
            q.delegator_id,
            q.run_id,
            keyFor(`task-question:${q.id}`),
            JSON.stringify({ questionId: q.id }),
            now(),
          );
        this.store.event(
          'task.updated',
          this.get(q.task_id, false),
          q.executor_id,
          q.thread_id,
          q.run_id,
        );
        if (q.return_thread_id !== q.thread_id)
          this.store.event('chat.updated', { cardId: q.id }, q.delegator_id, q.return_thread_id);
      }
      const resolved = this.store.db
        .prepare(
          `SELECT c.id,c.task_id,q.selected FROM app_coordination c
        JOIN app_chat_questions q ON q.run_id=c.source_run_id WHERE c.kind='question' AND c.status IN ('asked','waiting') AND q.selected IS NOT NULL`,
        )
        .all() as { id: string; task_id: string; selected: string }[];
      for (const row of resolved) {
        this.store.db
          .prepare('UPDATE app_coordination SET status=? WHERE id=?')
          .run(row.selected === 'cancelled' ? 'cancelled' : 'answered', row.id);
        const task = this.row(row.task_id);
        this.store.event(
          'task.updated',
          this.get(task.id, false),
          task.executor_id,
          task.thread_id,
        );
      }
      const hasHandoffTable = Boolean(
        this.store.db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_browser_handoffs'",
          )
          .get(),
      );
      const hasCapGateTable = Boolean(
        this.store.db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='app_task_capability_requests'",
          )
          .get(),
      );
      const handoffSweepClause = hasHandoffTable
        ? `AND NOT EXISTS(SELECT 1 FROM app_browser_handoffs bh JOIN app_browser_handoff_stops bs ON bs.id=bh.id WHERE bh.task_id=t.id AND bh.source_run_id=r.id)
        AND NOT (r.status='completed' AND EXISTS(SELECT 1 FROM app_browser_handoffs bh WHERE bh.task_id=t.id AND bh.source_run_id=r.id AND bh.resumed_run_id IS NULL AND NOT EXISTS(SELECT 1 FROM app_browser_handoff_stops bs WHERE bs.id=bh.id)))`
        : '';
      const capGateSweepClause = hasCapGateTable
        ? `AND NOT (r.status='completed' AND EXISTS(SELECT 1 FROM app_task_capability_requests cr WHERE cr.task_id=t.id AND cr.integrity_blocked=0 AND cr.custody_blocked=0 AND (cr.status IN ('pending','approved','applying','uncertain','granted','resuming') OR (cr.status IN ('denied','failed','expired') AND cr.resume_status='pending'))))`
        : '';
      const finished = this.store.db
        .prepare(
          `SELECT r.id,m.task_id FROM app_runs r JOIN app_run_meta m ON m.run_id=r.id JOIN app_tasks t ON t.id=m.task_id AND t.thread_id=r.thread_id
        WHERE NOT EXISTS(SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=r.agent_id) AND r.status IN ('completed','failed','cancelled','interrupted') AND NOT EXISTS(SELECT 1 FROM app_coordination c WHERE c.kind='result' AND c.source_run_id=r.id)
        AND NOT EXISTS(SELECT 1 FROM app_chat_questions q WHERE q.run_id=r.id AND r.status='completed')
        AND (r.status!='completed' OR t.latest_run_id=r.id)
        AND NOT EXISTS(SELECT 1 FROM app_file_effects f WHERE f.run_id=r.id AND f.status='committing')
        AND NOT EXISTS(SELECT 1 FROM app_peer_runs p WHERE p.run_id=r.id)
        AND NOT EXISTS(SELECT 1 FROM app_peer_roots p WHERE p.source_run_id=r.id)
        AND NOT EXISTS(SELECT 1 FROM app_peer_roots p WHERE p.source_thread_id=r.thread_id AND p.status='active')
        AND NOT EXISTS(SELECT 1 FROM app_recovery_runs h WHERE h.run_id=r.id)
        ${handoffSweepClause}
        ${capGateSweepClause}
        ORDER BY r.rowid LIMIT 20`,
        )
        .all() as { id: string; task_id: string }[];
      for (const row of finished) {
        const task = this.row(row.task_id);
        const run = this.store.run(row.id);
        if (this.store.browserHandoffs?.stoppedTask(task.id, run.id)) continue;
        if (
          run.status === 'completed' &&
          this.store.hasPendingTaskOwnerGate(task.id, task.thread_id, run.id)
        )
          continue;
        const watch = watchOutcome(this.store, run.id);
        const content = JSON.stringify({
          taskId: task.id,
          sourceRunId: run.id,
          status: run.status,
          title: task.title,
          executorId: task.executor_id,
          output: run.output.slice(0, 24_000),
          outputTruncated: run.output.length > 24_000,
          error: run.error,
          fileEffects: fileEffectSummary(this.store.db, run.id),
          artifacts: this.store.artifacts.createdByTask(task.id, run.id),
          gmailDrafts: this.store.gmailDrafts.byRun(run.id),
          ...(watch ? { watch } : {}),
        });
        this.store.db
          .prepare(
            `INSERT INTO app_coordination(id,task_id,kind,sender_id,recipient_id,source_run_id,request_key,status,content,created_at)
          VALUES(?,?,'result',?,?,?,?, ?,?,?)`,
          )
          .run(
            uuid(),
            task.id,
            task.executor_id,
            task.delegator_id,
            run.id,
            keyFor(`return:${run.id}`),
            watch?.quiet || scheduledResultIsQuiet(this.store, task.id, run) ? 'quiet' : 'pending',
            content,
            now(),
          );
        this.store.event(
          'task.updated',
          this.get(task.id, false),
          task.executor_id,
          task.thread_id,
          run.id,
        );
      }
    })();
    const pending = this.store.db
      .prepare(
        `SELECT c.* FROM app_coordination c JOIN app_agents a ON a.id=c.recipient_id
      WHERE NOT EXISTS (SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=c.sender_id OR d.agent_id=c.recipient_id) AND c.kind IN ('result','result-retry') AND (c.status='queued' OR c.status='pending' AND a.status='active') ORDER BY c.rowid LIMIT 100`,
      )
      .all() as Receipt[];
    for (const receipt of pending) {
      const task = this.row(receipt.task_id);
      if (receipt.source_run_id && this.store.watchAnalysis.forRun(receipt.source_run_id)) {
        deliverWatchOutcome(
          this.store,
          receipt.id,
          task.id,
          receipt.source_run_id,
          task.return_thread_id,
        );
        this.store.event(
          'task.updated',
          this.get(task.id, false),
          task.executor_id,
          task.thread_id,
          receipt.source_run_id,
        );
        continue;
      }
      if (receipt.return_run_id) {
        const run = this.store.run(receipt.return_run_id);
        if (terminal.has(run.status))
          this.store.db.transaction(() => {
            this.store.db
              .prepare('UPDATE app_coordination SET status=? WHERE id=?')
              .run(run.status === 'completed' ? 'delivered' : 'failed', receipt.id);
            this.store.event(
              'task.updated',
              this.get(task.id, false),
              task.executor_id,
              task.thread_id,
              receipt.source_run_id ?? undefined,
            );
          })();
        continue;
      }
      if (this.store.agent(task.delegator_id).status !== 'active') continue;
      try {
        this.store.db.transaction(() => {
          const admitted = this.store.admit(
            task.return_thread_id,
            receipt.content,
            receipt.request_key,
            { origin: 'return', taskId: task.id, senderAgentId: task.executor_id },
          );
          this.store.db
            .prepare(
              "UPDATE app_coordination SET return_run_id=?,status='queued' WHERE id=? AND return_run_id IS NULL",
            )
            .run(admitted.run.id, receipt.id);
          this.store.event(
            'task.updated',
            this.get(task.id, false),
            task.executor_id,
            task.thread_id,
            receipt.source_run_id ?? undefined,
          );
        })();
      } catch (error) {
        if (!(error instanceof AppError && [409, 429].includes(error.status))) throw error;
      }
    }
  }
  coordination(taskId: string, before?: string) {
    this.row(taskId);
    const peer = this.store.peers.coordination(taskId, before);
    if (peer) return peer;
    const cursor = before
      ? (this.store.db
          .prepare('SELECT rowid FROM app_coordination WHERE id=? AND task_id=?')
          .get(before, taskId) as { rowid: number } | undefined)
      : undefined;
    if (before && !cursor) throw new AppError(400, 'Invalid coordination cursor');
    const rows = this.store.db
      .prepare(
        'SELECT * FROM app_coordination WHERE task_id=? AND (? IS NULL OR rowid<?) ORDER BY rowid DESC LIMIT 101',
      )
      .all(taskId, cursor?.rowid ?? null, cursor?.rowid ?? null) as Receipt[];
    return {
      messages: rows.slice(0, 100).map((r) => ({
        id: r.id,
        taskId: r.task_id,
        kind: r.kind,
        senderId: r.sender_id,
        recipientId: r.recipient_id,
        sourceRunId: r.source_run_id,
        returnRunId: r.return_run_id,
        status: r.status,
        content: r.content,
        createdAt: r.created_at,
      })),
      nextBefore: rows.length > 100 ? rows[99].id : null,
    };
  }
  stop(id: string, cancel: (runId: string) => unknown) {
    const task = this.row(id);
    const peer = this.store.peers.taskInfo(id);
    this.store.browserHandoffs?.cancelTask(id);
    this.store.chatInteractions.cancelTaskQuestions(task.thread_id);
    if (peer) this.store.peers.cancelOwner(peer.rootId);
    else this.store.peers.cancelThread(task.thread_id);
    const rows = this.store.db
      .prepare(
        "SELECT id FROM app_runs WHERE thread_id=? AND status IN ('queued','running','cancel_requested') ORDER BY rowid",
      )
      .all(task.thread_id) as { id: string }[];
    rows.forEach((r) => cancel(r.id));
    this.sweep();
    this.store.event('task.updated', this.get(id, false), task.executor_id, task.thread_id);
    return this.get(id);
  }
}
