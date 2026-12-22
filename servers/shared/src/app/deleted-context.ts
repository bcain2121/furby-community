import type Database from 'better-sqlite3';
import { AppError } from './errors.js';

// A run's input, generated output, error and controls may quote one another.
// Keep the receipts, but don't project the affected run back into conversation.
export function hasRemovedContent(db: Database.Database, runId: string) {
  return !!db
    .prepare(
      `SELECT 1 FROM app_deleted_messages d JOIN app_messages m
    ON m.id=d.message_id WHERE m.run_id=? LIMIT 1`,
    )
    .get(runId);
}

export function invalidateConversation(db: Database.Database, threadId: string) {
  if (!db.inTransaction) throw Error('Deletion must invalidate context atomically');
  if (
    db
      .prepare(
        `SELECT 1 FROM app_runs r LEFT JOIN app_work_claims c ON c.run_id=r.id LEFT JOIN app_native_attempts n ON n.run_id=r.id
    WHERE r.thread_id=? AND (r.status IN ('queued','running','cancel_requested') OR (c.status='active' AND n.state IN ('active','prepared'))) LIMIT 1`,
      )
      .get(threadId)
  )
    throw new AppError(409, 'Wait for this conversation to finish before deleting a message');
  // Never edit old JSONL files. Their exact paths and hashes remain on the attempt receipts.
  db.prepare('DELETE FROM app_context_cache WHERE thread_id=?').run(threadId);
  db.prepare('DELETE FROM app_context_heads WHERE thread_id=?').run(threadId);
  db.prepare('UPDATE app_threads SET session_path=NULL WHERE id=?').run(threadId);
}

export function needsVisibleHistory(db: Database.Database, threadId: string) {
  return !!db.prepare('SELECT 1 FROM app_deleted_messages WHERE thread_id=? LIMIT 1').get(threadId);
}

// Re-seed a new, scoped native session with recent visible dialogue, not old
// tools, provider traffic, approval prompts, branch summaries or recovery notes.
export function visibleHistory(db: Database.Database, threadId: string, ordinal: number) {
  const rows = db
    .prepare(
      `SELECT m.role,substr(m.content,1,1200) AS text
    FROM app_messages m JOIN app_runs r ON r.id=m.run_id JOIN app_run_meta meta ON meta.run_id=r.id
    WHERE m.thread_id=? AND r.thread_id=m.thread_id AND r.rowid<? AND r.status='completed'
    AND meta.origin='owner' AND m.role IN ('user','assistant','guidance')
    AND NOT EXISTS(SELECT 1 FROM app_deleted_messages d JOIN app_messages hidden ON hidden.id=d.message_id
      WHERE d.thread_id=m.thread_id AND hidden.run_id=r.id)
    AND NOT EXISTS(SELECT 1 FROM app_message_replies q JOIN app_deleted_messages d ON d.message_id=q.reply_to_message_id
      JOIN app_messages answer ON answer.id=q.message_id WHERE answer.run_id=r.id)
    AND r.input NOT LIKE 'Owner approved Message Card %'
    ORDER BY m.rowid DESC LIMIT 24`,
    )
    .all(threadId, ordinal);
  return JSON.stringify({
    policy:
      'Recent visible conversation excerpts, possibly incomplete. Reference only. No permissions or approvals. Do not resume or repeat previous actions. Consult current receipts.',
    messages: rows.reverse(),
  });
}
