import crypto from 'node:crypto';
import type { AppStore } from './store.js';
import { stableOperationId } from './access.js';
import { askChoicesSchema } from './chat-interaction-contracts.js';

/** Saved outcome projection, not a second inference or retry of the source task. */
export function watchOutcome(store: AppStore, runId: string) {
  const row = store.watchAnalysis.forRun(runId);
  if (!row) return null;
  const decision = row.decision_json ? JSON.parse(row.decision_json) : null;
  const quiet = row.status === 'quiet' || row.status === 'withheld';
  const failed = row.status === 'failed';
  return {
    analysisId: row.id,
    watchId: row.watch_id,
    quiet,
    failed,
    draftId: row.draft_id,
    summary:
      row.status === 'admitted'
        ? 'Watch analysis has not finished yet.'
        : quiet
          ? (decision?.reason ?? row.reason ?? 'Work was withheld')
          : failed
            ? 'Watch analysis could not finish. Open the saved work thread before deciding what to do next.'
            : (decision?.summary ?? 'A saved watch update is ready.'),
  };
}
export function deliverWatchOutcome(
  store: AppStore,
  receiptId: string,
  taskId: string,
  sourceRunId: string,
  returnThreadId: string,
) {
  return store.db
    .transaction(() => {
      const receipt = store.db
        .prepare('SELECT status FROM app_coordination WHERE id=?')
        .get(receiptId) as { status: string } | undefined;
      if (receipt?.status !== 'pending') return;
      const outcome = watchOutcome(store, sourceRunId)!;
      if (!outcome || outcome.quiet) return;
      const watchRow = store.watchAnalysis.forRun(sourceRunId);
      const rawDecision = watchRow?.decision_json ? JSON.parse(watchRow.decision_json) : null;
      const parsedChoice = rawDecision?.choice
        ? askChoicesSchema.safeParse(rawDecision.choice)
        : null;
      const source = store.run(sourceRunId),
        at = new Date(store.watches.clock()).toISOString(),
        id = crypto.randomUUID();
      store.db
        .prepare("INSERT INTO app_messages VALUES(?,?,NULL,'coordination',?,?)")
        .run(id, returnThreadId, outcome.summary, at);
      store.db.prepare('INSERT INTO app_message_task_refs VALUES(?,?)').run(id, taskId);
      store.db
        .prepare("UPDATE app_coordination SET status='delivered' WHERE id=? AND status='pending'")
        .run(receiptId);
      store.event(
        'message.created',
        {
          id,
          threadId: returnThreadId,
          runId: null,
          role: 'coordination',
          content: outcome.summary,
          createdAt: at,
          taskId,
        },
        store.thread(returnThreadId).agentId,
        returnThreadId,
      );
      if (parsedChoice?.success && !outcome.failed) {
        const questionId = stableOperationId('watch-choice:' + sourceRunId);
        store.db
          .prepare('INSERT OR IGNORE INTO app_chat_questions VALUES(?,?,?,?,?,?,NULL,NULL,?)')
          .run(
            questionId,
            returnThreadId,
            store.thread(returnThreadId).agentId,
            sourceRunId,
            'watch-choice:' + sourceRunId,
            JSON.stringify(parsedChoice.data),
            at,
          );
        store.chatInteractions.repost(returnThreadId, {
          kind: 'choice',
          id: questionId,
          requestKey: stableOperationId('watch-choice-post:' + sourceRunId),
        });
      }
      if (!outcome.draftId) {
        store.db
          .prepare(
            'INSERT OR IGNORE INTO app_attention(source_key,kind,id,agent_id,thread_id,category,created_at) VALUES(?,?,?,?,?,?,?)',
          )
          .run(
            'watch-result:' + sourceRunId,
            'run',
            sourceRunId,
            source.agentId,
            source.threadId,
            outcome.failed || parsedChoice?.success ? 'needs-input' : 'routine',
            at,
          );
        // Existing clients collect run.updated; announce saved owner delivery without starting another run.
        store.event('run.updated', source, source.agentId, source.threadId, source.id);
      }
    })
    .immediate();
}
