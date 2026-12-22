import { z } from 'zod';
import { artifactSchema } from './artifact-contracts.js';

export const ATTACHMENT_LIMITS = Object.freeze({
  perMessage: 3,
  totalBytes: 16 * 1024 * 1024,
  activeReferences: 64,
  page: 10,
  textCharacters: 6000,
  contextCharacters: 24_000,
  imageContextBytes: 12 * 1024 * 1024,
});
export const attachmentIdsSchema = z
  .array(z.uuid())
  .max(ATTACHMENT_LIMITS.perMessage)
  .refine((ids) => new Set(ids).size === ids.length, 'Choose each version once');
export const attachmentSchema = artifactSchema.extend({
  referenceRevision: z.number().int().positive(),
  referenceStatus: z.enum(['active', 'revoked']),
  inputKind: z.enum(['pending', 'text', 'image', 'reference']).optional(),
});
export const revokeAttachmentSchema = z.object({ revision: z.number().int().positive() }).strict();

export function installAttachmentSchema(db: import('better-sqlite3').Database) {
  db.transaction(() =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS app_thread_artifact_refs(thread_id TEXT NOT NULL REFERENCES app_threads(id),version_id TEXT NOT NULL REFERENCES app_artifact_versions(id),
      revision INTEGER NOT NULL,status TEXT NOT NULL,source_run_id TEXT NOT NULL REFERENCES app_runs(id),created_at TEXT NOT NULL,PRIMARY KEY(thread_id,version_id));
    CREATE TABLE IF NOT EXISTS app_run_attachments(run_id TEXT NOT NULL REFERENCES app_runs(id),position INTEGER NOT NULL,version_id TEXT NOT NULL REFERENCES app_artifact_versions(id),
      reference_revision INTEGER NOT NULL,input_kind TEXT NOT NULL DEFAULT 'pending',PRIMARY KEY(run_id,position),UNIQUE(run_id,version_id));
  `),
  )();
}
