import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from '../config/env.js';
import { ensureTelegramUser, openDatabase } from '../db/database.js';

interface ImportOptions {
  v2Root?: string;
  v3Root?: string;
  dbPath?: string;
}

interface ImportSummary {
  memoriesUpserted: number;
  messagesUpserted: number;
  threadsUpserted: number;
  envKeysCopied: string[];
  envConflicts: string[];
  vaultFilesCopied: number;
  vaultConflicts: string[];
  skipped: string[];
}

const COMPATIBLE_ENV_KEYS = [
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_USER_ID',
  'MINIMAX_API_KEY',
  'MINIMAX_GROUP_ID',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GOOGLE_GENERATIVE_AI_API_KEY',
  'OPENROUTER_API_KEY',
  'AGENTMAIL_API_KEY',
  'TAVILY_API_KEY',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'TWILIO_FROM_NUMBER',
];

function uuid(prefix: string, sourceId: string | number) {
  return `${prefix}:${sourceId}`;
}

function sha256(filePath: string) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function parseEnv(filePath: string) {
  const values = new Map<string, string>();
  if (!fs.existsSync(filePath)) return values;
  const raw = fs.readFileSync(filePath, 'utf8');
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^(?:export\s+)?([A-Za-z0-9_]+)\s*=\s*(.*)$/u);
    if (!match) continue;
    let value = match[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    values.set(match[1], value);
  }
  return values;
}

function serializeEnv(values: Map<string, string>) {
  return (
    Array.from(values.entries())
      .map(([key, value]) => `${key}=${JSON.stringify(value)}`)
      .join('\n') + '\n'
  );
}

function copyCompatibleEnv(v2Root: string, v3Root: string, summary: ImportSummary) {
  const v2Env = parseEnv(path.join(v2Root, '.env'));
  const v3EnvPath = path.join(v3Root, '.env');
  const v3Env = parseEnv(v3EnvPath);

  for (const key of COMPATIBLE_ENV_KEYS) {
    const v2Value = v2Env.get(key);
    if (!v2Value) continue;
    const v3Value = v3Env.get(key);
    if (v3Value && v3Value !== v2Value) {
      summary.envConflicts.push(key);
      continue;
    }
    if (!v3Value) {
      v3Env.set(key, v2Value);
      summary.envKeysCopied.push(key);
    }
  }

  if (summary.envKeysCopied.length > 0 && !fs.existsSync(v3EnvPath)) {
    fs.writeFileSync(v3EnvPath, serializeEnv(v3Env), { mode: 0o600 });
    return;
  }

  if (summary.envKeysCopied.length > 0) {
    const existingRaw = fs.readFileSync(v3EnvPath, 'utf8');
    const additions = summary.envKeysCopied
      .map((key) => `${key}=${JSON.stringify(v3Env.get(key) ?? '')}`)
      .join('\n');
    fs.writeFileSync(
      v3EnvPath,
      `${existingRaw.trimEnd()}\n\n# Imported from Furby-Claw 2\n${additions}\n`,
      { mode: 0o600 },
    );
  }
}

function copyVault(v2Root: string, v3Root: string, summary: ImportSummary) {
  const source = path.join(v2Root, 'furby-mobile-vault');
  const dest = path.join(v3Root, 'furby-mobile-vault');
  if (!fs.existsSync(source)) {
    summary.skipped.push(`Missing v2 mobile vault at ${source}`);
    return;
  }

  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const sourcePath = path.join(dir, entry.name);
      const relative = path.relative(source, sourcePath);
      const destPath = path.join(dest, relative);
      if (entry.isDirectory()) {
        fs.mkdirSync(destPath, { recursive: true });
        walk(sourcePath);
        continue;
      }
      if (!entry.isFile()) continue;
      fs.mkdirSync(path.dirname(destPath), { recursive: true });
      if (!fs.existsSync(destPath)) {
        fs.copyFileSync(sourcePath, destPath);
        summary.vaultFilesCopied += 1;
        continue;
      }
      if (sha256(sourcePath) !== sha256(destPath)) {
        summary.vaultConflicts.push(relative);
      }
    }
  };

  walk(source);
}

function normalizeTags(tags: unknown) {
  if (!tags) return [];
  if (typeof tags !== 'string') return [String(tags)];
  return tags
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function dayThreadId(timestamp: string) {
  const day = String(timestamp || new Date().toISOString()).slice(0, 10);
  return `legacy-v2-${day}`;
}

export function importFromV2(options: ImportOptions = {}) {
  if (!options.v2Root) throw Error('An explicit migration source is required.');
  const v2Root = options.v2Root;
  const v3Root = options.v3Root ?? config.rootDir;
  const v2DbPath = path.join(v2Root, '.data', 'furby.db');
  const summary: ImportSummary = {
    memoriesUpserted: 0,
    messagesUpserted: 0,
    threadsUpserted: 0,
    envKeysCopied: [],
    envConflicts: [],
    vaultFilesCopied: 0,
    vaultConflicts: [],
    skipped: [],
  };

  const v3Db = openDatabase(options.dbPath);
  const runId = `import-v2:${new Date().toISOString()}`;
  const reportDir = path.join(v3Root, '.data', 'import-reports');
  fs.mkdirSync(reportDir, { recursive: true });
  const reportPath = path.join(reportDir, `${runId.replace(/[^A-Za-z0-9_.-]/g, '-')}.json`);

  v3Db
    .prepare(
      `INSERT INTO import_runs (id, source, status, report_path) VALUES (?, 'furby-claw-2', 'running', ?)`,
    )
    .run(runId, reportPath);

  try {
    copyCompatibleEnv(v2Root, v3Root, summary);
    copyVault(v2Root, v3Root, summary);

    if (!fs.existsSync(v2DbPath)) {
      summary.skipped.push(`Missing v2 database at ${v2DbPath}`);
    } else {
      const v2Db = new Database(v2DbPath, { readonly: true, fileMustExist: true });
      const telegramUserId =
        config.telegramUserId ||
        Number.parseInt(parseEnv(path.join(v2Root, '.env')).get('TELEGRAM_USER_ID') ?? '', 10);
      const userId = ensureTelegramUser(v3Db, telegramUserId || 0, 'Owner');
      const importedAt = new Date().toISOString();

      const importMemories = v3Db.transaction(() => {
        const rows = v2Db
          .prepare(
            'SELECT id, timestamp, content, tags, importance_score FROM memories ORDER BY id ASC',
          )
          .all() as any[];
        const stmt = v3Db.prepare(`
          INSERT INTO memories (
            id, user_id, content, tags_json, importance_score, source, source_table, source_id,
            original_created_at, imported_at, metadata_json, embedding_status
          ) VALUES (
            @id, @userId, @content, @tagsJson, @importanceScore, 'furby-claw-2', 'memories', @sourceId,
            @originalCreatedAt, @importedAt, @metadataJson, 'pending'
          )
          ON CONFLICT(source, source_table, source_id) DO UPDATE SET
            content = excluded.content,
            tags_json = excluded.tags_json,
            importance_score = excluded.importance_score,
            original_created_at = excluded.original_created_at,
            imported_at = excluded.imported_at,
            metadata_json = excluded.metadata_json,
            updated_at = CURRENT_TIMESTAMP
        `);
        for (const row of rows) {
          stmt.run({
            id: uuid('v2-memory', row.id),
            userId,
            content: String(row.content ?? ''),
            tagsJson: JSON.stringify(normalizeTags(row.tags)),
            importanceScore: Number(row.importance_score ?? 5),
            sourceId: String(row.id),
            originalCreatedAt: row.timestamp ?? null,
            importedAt,
            metadataJson: JSON.stringify({ v2_tags_raw: row.tags ?? null }),
          });
          summary.memoriesUpserted += 1;
        }
      });

      const importMessages = v3Db.transaction(() => {
        const rows = v2Db
          .prepare(
            'SELECT id, user_id, role, content, timestamp FROM conversation_history ORDER BY timestamp ASC, id ASC',
          )
          .all() as any[];
        const threadStmt = v3Db.prepare(`
          INSERT INTO conversation_threads (id, user_id, title, source, source_id, started_at, ended_at, metadata_json)
          VALUES (@id, @userId, @title, 'furby-claw-2', @sourceId, @startedAt, @endedAt, @metadataJson)
          ON CONFLICT(source, source_id) DO UPDATE SET
            started_at = COALESCE(conversation_threads.started_at, excluded.started_at),
            ended_at = excluded.ended_at,
            updated_at = CURRENT_TIMESTAMP
        `);
        const messageStmt = v3Db.prepare(`
          INSERT INTO conversation_messages (
            id, thread_id, user_id, role, content, source, source_table, source_id,
            original_created_at, imported_at, metadata_json
          ) VALUES (
            @id, @threadId, @userId, @role, @content, 'furby-claw-2', 'conversation_history', @sourceId,
            @originalCreatedAt, @importedAt, @metadataJson
          )
          ON CONFLICT(source, source_table, source_id) DO UPDATE SET
            role = excluded.role,
            content = excluded.content,
            thread_id = excluded.thread_id,
            original_created_at = excluded.original_created_at,
            imported_at = excluded.imported_at,
            metadata_json = excluded.metadata_json
        `);
        const seenThreads = new Set<string>();
        for (const row of rows) {
          const timestamp = row.timestamp ?? new Date().toISOString();
          const threadId = dayThreadId(timestamp);
          if (!seenThreads.has(threadId)) {
            threadStmt.run({
              id: threadId,
              userId,
              title: `Legacy v2 chat — ${threadId.replace('legacy-v2-', '')}`,
              sourceId: threadId,
              startedAt: timestamp,
              endedAt: timestamp,
              metadataJson: JSON.stringify({ grouped_by: 'day' }),
            });
            seenThreads.add(threadId);
            summary.threadsUpserted += 1;
          } else {
            v3Db
              .prepare(
                'UPDATE conversation_threads SET ended_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?',
              )
              .run(timestamp, threadId);
          }
          messageStmt.run({
            id: uuid('v2-message', row.id),
            threadId,
            userId,
            role: String(row.role ?? 'user'),
            content: String(row.content ?? ''),
            sourceId: String(row.id),
            originalCreatedAt: timestamp,
            importedAt,
            metadataJson: JSON.stringify({ v2_user_id: row.user_id ?? null }),
          });
          summary.messagesUpserted += 1;
        }
      });

      importMemories();
      importMessages();
      v2Db.close();
    }

    fs.writeFileSync(reportPath, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
    v3Db
      .prepare(
        `UPDATE import_runs SET status = 'completed', finished_at = CURRENT_TIMESTAMP, summary_json = ? WHERE id = ?`,
      )
      .run(JSON.stringify(summary), runId);
    return { runId, reportPath, summary };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    fs.writeFileSync(reportPath, JSON.stringify({ summary, error: message }, null, 2) + '\n', {
      mode: 0o600,
    });
    v3Db
      .prepare(
        `UPDATE import_runs SET status = 'failed', finished_at = CURRENT_TIMESTAMP, summary_json = ? WHERE id = ?`,
      )
      .run(JSON.stringify({ ...summary, error: message }), runId);
    throw error;
  } finally {
    v3Db.close();
  }
}
