import { z } from 'zod';
import type Database from 'better-sqlite3';

export const DIRECTORY_LIMITS = Object.freeze({
  pending: 8,
  targets: 32,
  commandCharacters: 8192,
  waitMs: 10 * 60_000,
  grants: 256,
});
export const directoryTargetSchema = z.object({
  path: z.string().max(4096),
  scope: z.enum(['file', 'directory']),
});
export const directoryRequestSchema = z.object({
  id: z.uuid(),
  runId: z.uuid(),
  agentId: z.uuid(),
  threadId: z.uuid(),
  tool: z.string().max(100),
  decision: z.enum(['once', 'always', 'deny']).nullable().default(null),
  targets: z.array(directoryTargetSchema).max(DIRECTORY_LIMITS.targets),
  status: z.enum(['pending', 'once', 'always', 'denied', 'consumed', 'expired']),
  expiresAt: z.number().int(),
  createdAt: z.iso.datetime(),
  command: z.string().max(DIRECTORY_LIMITS.commandCharacters).nullable(),
});
export const directoryGrantSchema = z.object({
  id: z.uuid(),
  agentId: z.uuid(),
  path: z.string().max(4096),
  scope: z.enum(['file', 'directory']),
  createdAt: z.iso.datetime(),
});
export const directoryCatalogSchema = z.object({
  installationId: z.uuid(),
  installRoot: z.string(),
  requests: z.array(directoryRequestSchema).max(DIRECTORY_LIMITS.pending),
  grants: z.array(directoryGrantSchema).max(DIRECTORY_LIMITS.grants),
  guard: z.literal('best-effort-tool-policy'),
});
export const directoryDecisionSchema = z
  .object({ choice: z.enum(['once', 'always', 'deny']), requestKey: z.uuid() })
  .strict();
export const directoryRevokeSchema = z.object({ requestKey: z.uuid() }).strict();

export function installDirectorySchema(db: Database.Database) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS app_directory_requests(
    id TEXT PRIMARY KEY,run_id TEXT NOT NULL REFERENCES app_runs(id),agent_id TEXT NOT NULL REFERENCES app_agents(id),
    thread_id TEXT NOT NULL REFERENCES app_threads(id),worker_id TEXT NOT NULL,fence INTEGER NOT NULL,
    call_id TEXT NOT NULL,input_hash TEXT NOT NULL,tool TEXT NOT NULL,targets_json TEXT NOT NULL,
    status TEXT NOT NULL,expires_at INTEGER NOT NULL,created_at TEXT NOT NULL,decision_key TEXT UNIQUE,decision_choice TEXT,
    UNIQUE(run_id,worker_id,fence,call_id));
  CREATE TABLE IF NOT EXISTS app_directory_grants(
    id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES app_agents(id),path TEXT NOT NULL,scope TEXT NOT NULL,
    created_at TEXT NOT NULL,UNIQUE(agent_id,path,scope));
`);
}
