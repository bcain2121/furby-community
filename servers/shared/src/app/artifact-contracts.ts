import { z } from 'zod';

export const ARTIFACT_LIMITS = Object.freeze({
  uploadBytes: 16 * 1024 * 1024,
  storedBytes: 512 * 1024 * 1024,
  versions: 2048,
  versionsPerArtifact: 64,
  page: 50,
  textCharacters: 32_000,
  generatedBytes: 128 * 1024,
  workers: 2,
  downloadWorkers: 8,
  imagePixels: 32_000_000,
  previewSide: 1024,
  transferSeconds: 30,
  physicalFiles: 8192,
  modelPage: 10,
  modelTextCharacters: 6000,
  modelContextBytes: 80_000,
});
export const artifactName = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .refine(
    (value) =>
      !/[\x00-\x1f\x7f/\\\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]/u.test(value) &&
      value !== '.' &&
      value !== '..',
    'Use a valid Unicode filename without paths or control characters',
  );
export const artifactUploadSchema = z
  .object({
    requestKey: z.uuid(),
    name: artifactName,
    artifactId: z.uuid().optional(),
    revision: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (value) => !!value.artifactId === !!value.revision,
    'A new version needs its artifact ID and current revision',
  );
export const generatedArtifactSchema = z
  .object({
    name: artifactName,
    content: z.string().max(ARTIFACT_LIMITS.generatedBytes).optional(),
    path: z.string().min(1).max(1024).optional(),
    mime: z
      .string()
      .max(100)
      .regex(/^[-\w.+]+\/[-\w.+]+$/u)
      .default('text/plain'),
    artifactId: z.uuid().optional(),
    revision: z.number().int().positive().optional(),
  })
  .strict()
  .refine(
    (value) => !!value.artifactId === !!value.revision,
    'A new version needs its artifact ID and current revision',
  )
  .refine(
    (value) => (value.content !== undefined) !== (value.path !== undefined),
    'Provide text content or one relative generated-file path',
  );
export const artifactVersionSchema = z.looseObject({
  id: z.uuid(),
  artifactId: z.uuid(),
  agentId: z.uuid(),
  revision: z.number().int().positive(),
  latestRevision: z.number().int().positive(),
  name: artifactName,
  mime: z.string(),
  category: z.enum(['document', 'image', 'audio', 'other']),
  bytes: z.number().int().nonnegative(),
  sha256: z.string().length(64),
  source: z.enum(['upload', 'generated']),
  threadId: z.uuid(),
  runId: z.uuid().nullable(),
  jobId: z.string().nullable(),
  preview: z.enum(['text', 'image', 'pdf', 'none']),
  availability: z.enum(['available', 'unavailable']),
  createdAt: z.string(),
  taskId: z.uuid().nullable(),
  sourceTitle: z.string(),
});
export const artifactSchema = artifactVersionSchema;
export const artifactPageSchema = z.looseObject({
  artifacts: z.array(artifactSchema).max(ARTIFACT_LIMITS.page),
  nextBefore: z.string().nullable(),
});
export const artifactAcceptedSchema = z.looseObject({
  artifact: artifactSchema,
  created: z.boolean(),
});
export const artifactTextSchema = z.looseObject({
  versionId: z.uuid(),
  text: z.string(),
  offset: z.number().int().nonnegative(),
  totalCharacters: z.number().int().nonnegative(),
  nextOffset: z.number().int().nonnegative().nullable(),
});

export function installArtifactSchema(db: import('better-sqlite3').Database) {
  db.transaction(() =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS app_artifacts(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES app_agents(id),latest_version_id TEXT,
      revision INTEGER NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_artifact_versions(id TEXT PRIMARY KEY,artifact_id TEXT NOT NULL REFERENCES app_artifacts(id),revision INTEGER NOT NULL,
      name TEXT NOT NULL,mime TEXT NOT NULL,category TEXT NOT NULL,bytes INTEGER NOT NULL,sha256 TEXT NOT NULL,source TEXT NOT NULL,
      thread_id TEXT NOT NULL REFERENCES app_threads(id),run_id TEXT REFERENCES app_runs(id),job_id TEXT,preview TEXT NOT NULL,preview_bytes INTEGER NOT NULL,preview_sha256 TEXT,
      created_at TEXT NOT NULL,UNIQUE(artifact_id,revision));
    CREATE TABLE IF NOT EXISTS app_artifact_requests(request_key TEXT PRIMARY KEY,payload_hash TEXT NOT NULL,version_id TEXT NOT NULL REFERENCES app_artifact_versions(id));
    CREATE INDEX IF NOT EXISTS app_artifact_origin ON app_artifacts(agent_id);
  `),
  )();
}
