import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config/env.js';
import { appendProcessLog } from '../../scripts/process-logs.mjs';

const SENSITIVE_KEY = /token|secret|password|authorization|api.?key/iu;

export function redactText(text: string) {
  let result = text
    .replace(/Bearer\s+[^\s"']+/giu, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}/gu, '[REDACTED]');
  for (const [key, value] of Object.entries(process.env)) {
    if (SENSITIVE_KEY.test(key) && value && value.length >= 8)
      result = result.split(value).join('[REDACTED]');
  }
  return result;
}

function sanitize(value: unknown): unknown {
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map(sanitize);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([key, item]) => [
      key,
      SENSITIVE_KEY.test(key) ? '[REDACTED]' : sanitize(item),
    ]),
  );
}

export function correlationId(prefix: string) {
  return `${prefix}:${crypto.randomUUID()}`;
}

export function logEvent(
  level: 'info' | 'warn' | 'error',
  event: string,
  details: Record<string, unknown> = {},
) {
  const record = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    event,
    ...(sanitize(details) as Record<string, unknown>),
  });
  try {
    const logPath = path.join(fs.realpathSync(config.rootDir), 'logs', 'runtime-events.jsonl');
    appendProcessLog(path.dirname(logPath), 'runtime-events.jsonl', `${record}\n`);
  } catch {
    // Retained logging must not interrupt assistant work.
  }
  if (level === 'error') console.error(record);
  else if (level === 'warn') console.warn(record);
  else console.log(record);
}
