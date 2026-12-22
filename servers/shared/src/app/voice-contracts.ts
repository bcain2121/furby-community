import { z } from 'zod';

export const VOICE_LIMITS = Object.freeze({
  seconds: 600,
  minimumMs: 400,
  sampleRate: 16000,
  uploadBytes: 20 * 1024 * 1024,
  storedBytes: 128 * 1024 * 1024,
  queue: 4,
  receipts: 256,
  cancellations: 512,
  workers: 1,
  attempts: 3,
  transcriptCharacters: 32000,
  leaseMs: 30_000,
  heartbeatMs: 5000,
  transcriptionMs: 600_000,
});
export const voiceSourceSchema = z
  .object({ id: z.uuid(), revision: z.number().int().positive() })
  .strict();
export const voiceUploadSchema = z
  .object({
    requestKey: z.uuid(),
    mode: z.enum(['review', 'message']).optional(),
    replyToMessageId: z.uuid().optional(),
  })
  .strict();
export const voiceActionSchema = z.object({ revision: z.number().int().positive() }).strict();
export const voiceJobSchema = z.looseObject({
  id: z.uuid(),
  agentId: z.uuid(),
  threadId: z.uuid(),
  revision: z.number().int().positive(),
  status: z.enum(['queued', 'transcribing', 'ready', 'failed', 'cancelled', 'interrupted']),
  bytes: z.number().int().positive(),
  durationMs: z.number().int().positive(),
  sha256: z.string().length(64),
  transcript: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  language: z.string(),
  error: z.string().nullable(),
  attempts: z.number().int().nonnegative(),
  appliedRunId: z.uuid().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  mode: z.enum(['review', 'message']).optional(),
  audioAvailable: z.boolean().optional(),
  stopCommandId: z.uuid().nullable().optional(),
});
export const voiceMessagePageSchema = z.object({
  messages: z.array(voiceJobSchema).max(40),
  nextBefore: z.uuid().nullable(),
});

/** Canonical little-endian mono PCM from the app. No compressed/unbounded decoder input. */
export function inspectVoiceWav(bytes: Buffer) {
  if (
    bytes.length < 44 ||
    bytes.length > VOICE_LIMITS.uploadBytes ||
    bytes.toString('ascii', 0, 4) !== 'RIFF' ||
    bytes.readUInt32LE(4) !== bytes.length - 8 ||
    bytes.toString('ascii', 8, 12) !== 'WAVE' ||
    bytes.toString('ascii', 12, 16) !== 'fmt ' ||
    bytes.readUInt32LE(16) !== 16 ||
    bytes.readUInt16LE(20) !== 1 ||
    bytes.readUInt16LE(22) !== 1 ||
    bytes.readUInt32LE(24) !== 16000 ||
    bytes.readUInt32LE(28) !== 32000 ||
    bytes.readUInt16LE(32) !== 2 ||
    bytes.readUInt16LE(34) !== 16 ||
    bytes.toString('ascii', 36, 40) !== 'data' ||
    bytes.readUInt32LE(40) !== bytes.length - 44 ||
    (bytes.length - 44) % 2
  )
    throw Error('Use a complete mono 16 kHz PCM recording');
  const durationMs = Math.floor((bytes.length - 44) / 32);
  if (durationMs < VOICE_LIMITS.minimumMs || durationMs > VOICE_LIMITS.seconds * 1000)
    throw Error('Record between 0.4 and 600 seconds');
  let peak = 0;
  for (let offset = 44; offset < bytes.length; offset += 2)
    peak = Math.max(peak, Math.abs(bytes.readInt16LE(offset)));
  if (peak < 16)
    throw Error('This recording is silent. Record again and speak near the microphone');
  return { durationMs };
}
export function installVoiceSchema(db: import('better-sqlite3').Database) {
  db.transaction(() =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS app_voice_jobs(id TEXT PRIMARY KEY,agent_id TEXT NOT NULL REFERENCES app_agents(id),thread_id TEXT NOT NULL REFERENCES app_threads(id),
      request_key TEXT NOT NULL UNIQUE,payload_hash TEXT NOT NULL,status TEXT NOT NULL,revision INTEGER NOT NULL,bytes INTEGER NOT NULL,duration_ms INTEGER NOT NULL,sha256 TEXT NOT NULL,
      transcript TEXT,provider TEXT,model TEXT,language TEXT NOT NULL,error TEXT,attempts INTEGER NOT NULL DEFAULT 0,claim TEXT,lease_until INTEGER,
      applied_run_id TEXT REFERENCES app_runs(id),created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_run_voice_refs(run_id TEXT PRIMARY KEY REFERENCES app_runs(id),voice_id TEXT NOT NULL UNIQUE REFERENCES app_voice_jobs(id),
      source_revision INTEGER NOT NULL,reviewed_text_hash TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_voice_cancellations(request_key TEXT PRIMARY KEY,thread_id TEXT NOT NULL REFERENCES app_threads(id),created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS app_voice_messages(voice_id TEXT PRIMARY KEY REFERENCES app_voice_jobs(id),device_id TEXT NOT NULL REFERENCES app_devices(id),admission_error TEXT,stop_command_id TEXT);
  `),
  )();
}
