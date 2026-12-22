import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import dotenv from 'dotenv';
import { normalizePublicOrigin } from './http-origin.js';
import { recoveryOrigin } from '../operations/recovery-runtime.js';
import { transferRuntimeOrigin } from '../operations/planned-transfer-runtime.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const codeRootDir = path.resolve(moduleDir, '..', '..');
const rootDir = process.env.FURBY_ROOT_DIR
  ? path.resolve(process.env.FURBY_ROOT_DIR)
  : path.resolve(moduleDir, '..', '..');
const envPath = path.join(rootDir, '.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
} else if (!process.env.FURBY_ROOT_DIR) {
  dotenv.config();
}

const boolFromString = z
  .string()
  .optional()
  .transform((value) => ['1', 'true', 'yes', 'on'].includes(String(value ?? '').toLowerCase()));

const schema = z.object({
  FURBY_TELEGRAM_ENABLED: z.string().default('true'),
  FURBY_APP_ENABLED: boolFromString,
  FURBY_SHARED_TELEGRAM_ENABLED: boolFromString,
  FURBY_APP_GMAIL_WATCH_ENABLED: boolFromString,
  FURBY_APP_HOST: z.string().default('127.0.0.1'),
  FURBY_APP_PORT: z.coerce.number().int().min(0).max(65535).default(3210),
  FURBY_APP_PUBLIC_ORIGIN: z
    .string()
    .optional()
    .transform((value) => (value === undefined ? undefined : normalizePublicOrigin(value))),
  FURBY_INSTANCE: z.enum(['development', 'production', 'test']).default('production'),
  FURBY_NAME: z.string().default('Furby AI Assistant'),
  ASSISTANT_NAME: z.string().optional(),
  ASSISTANT_OWNER_NAME: z.string().default('Owner'),
  ASSISTANT_TIMEZONE: z.string().default('UTC'),
  ASSISTANT_LOCATION: z.string().default(''),
  MOBILE_VAULT_ROOT: z.string().default('furby-mobile-vault'),
  TELEGRAM_BOT_TOKEN: z.string().default(''),
  TELEGRAM_USER_ID: z.string().default(''),
  DEFAULT_MODEL: z.string().default('openai-codex/gpt-6.1-sol'),
  FALLBACK_MODEL: z.string().default('minimax/MiniMax-M3'),
  MINIMAX_API_KEY: z.string().optional(),
  OPENAI_API_KEY: z.string().optional(),
  ANTHROPIC_API_KEY: z.string().optional(),
  GOOGLE_GENERATIVE_AI_API_KEY: z.string().optional(),
  GEMINI_API_KEY: z.string().optional(),
  OPENROUTER_API_KEY: z.string().optional(),
  PI_AUTH_PATH: z.string().optional(),
  PI_AGENT_DIR: z.string().optional(),
  PI_MODELS_PATH: z.string().optional(),
  PI_THINKING_LEVEL: z
    .enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    .default('medium'),
  FURBY_EXTRA_QUICK_MODELS: z.string().default(''),
  FURBY_QUICK_MODELS: z.string().default(''),
  PI_PROMPT_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(3600).default(1800),
  PI_RESEARCH_TIMEOUT_SECONDS: z.coerce.number().int().min(300).max(7200).default(3600),
  PI_RESEARCH_BRIEFING_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(900).default(300),
  PI_RESEARCH_BRIEFING_MAX_CHARS: z.coerce.number().int().min(10_000).max(500_000).default(120_000),
  FURBY_BRIEFING_MODEL: z.string().optional(),
  FURBY_SCHEDULED_MODEL: z.string().optional(),
  PI_DEEP_RESEARCH_EXTENSION_PATH: z.string().optional(),
  PI_SESSION_ROOT: z.string().default('.data/sessions'),
  FURBY_RESEARCH_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(1).default(1),
  FURBY_RESEARCH_POLL_MS: z.coerce.number().int().min(100).max(60_000).default(5_000),
  FURBY_RESEARCH_LEASE_SECONDS: z.coerce.number().int().min(300).max(10_800).default(4_500),
  FURBY_RESEARCH_MAX_QUEUE: z.coerce.number().int().min(1).max(100).default(10),
  FIELDY_API_KEY: z.string().optional(),
  FURBY_FIELDY_ENABLED: boolFromString,
  FURBY_FIELDY_POLL_MS: z.coerce.number().int().min(10_000).max(3_600_000).default(300_000),
  FURBY_FIELDY_READINESS_SETTLE_SECONDS: z.coerce.number().int().min(0).max(1_800).default(120),
  FURBY_FIELDY_READINESS_MAX_WAIT_SECONDS: z.coerce
    .number()
    .int()
    .min(300)
    .max(86_400)
    .default(3_600),
  FURBY_FIELDY_LOOKBACK_HOURS: z.coerce.number().int().min(1).max(168).default(48),
  FURBY_FIELDY_PROCESSING_TIMEOUT_SECONDS: z.coerce.number().int().min(30).max(900).default(300),
  FURBY_FIELDY_MAX_TRANSCRIPT_CHARS: z.coerce
    .number()
    .int()
    .min(10_000)
    .max(1_000_000)
    .default(120_000),
  FURBY_FIELDY_LEASE_SECONDS: z.coerce.number().int().min(60).max(3_600).default(600),
  FURBY_FIELDY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(2),
  FURBY_FIELDY_MODEL: z.string().optional(),
  FURBY_TOOL_MODE: z.enum(['safe', 'coding']).default('safe'),
  TELEGRAM_COALESCE_MS: z.coerce.number().int().min(0).max(10_000).default(800),
  FURBY_A2A_ENABLED: z
    .string()
    .optional()
    .transform((value) =>
      value === undefined ? true : ['1', 'true', 'yes', 'on'].includes(value.toLowerCase()),
    ),
  FURBY_A2A_HOSTNAME: z.string().default('127.0.0.1'),
  FURBY_A2A_TOKEN: z.string().optional(),
  FURBY_LOG_MODEL_CONTENT: boolFromString,
  FURBY_CONTEXT_COMPACTION: boolFromString.default(true),
  FURBY_A2A_PORT: z.coerce.number().int().min(0).max(65_535).default(3003),
  FURBY_A2A_DIR: z.string().default('.data/a2a'),
  FURBY_A2A_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(2),
  SHOW_THINKING_STREAM: boolFromString,
  TRANSCRIPTION_PROVIDER: z.enum(['local', 'openai']).default('local'),
  FURBY_BROWSER_HOME: z.string().optional(),
  FURBY_BROWSER_STARTUP_MS: z.coerce.number().int().min(45_000).max(180_000).default(45_000),
  FURBY_BROWSER_HANDOFF_ENABLED: boolFromString,
  FURBY_BROWSER_HANDOFF_DEVICE_ID: z.uuid().optional(),
  WHISPER_CPP_BIN: z.string().optional(),
  WHISPER_CPP_MODEL: z.string().optional(),
});

const parsed = schema.parse(process.env);
const telegramUserId = Number.parseInt(parsed.TELEGRAM_USER_ID, 10);
const piAgentDir = parsed.PI_AGENT_DIR || path.join(process.env.HOME ?? '', '.pi', 'agent');

export const config = {
  rootDir,
  codeRootDir,
  instance: parsed.FURBY_INSTANCE,
  telegramEnabled: ['true', '1', 'yes', 'on'].includes(parsed.FURBY_TELEGRAM_ENABLED.toLowerCase()),
  appEnabled: parsed.FURBY_APP_ENABLED,
  sharedTelegramEnabled: parsed.FURBY_SHARED_TELEGRAM_ENABLED,
  appGmailWatchEnabled: parsed.FURBY_APP_GMAIL_WATCH_ENABLED,
  appHost: parsed.FURBY_APP_HOST,
  appPort: parsed.FURBY_APP_PORT,
  appPublicOrigin: parsed.FURBY_APP_PUBLIC_ORIGIN,
  browserHome: parsed.FURBY_BROWSER_HOME
    ? path.resolve(rootDir, parsed.FURBY_BROWSER_HOME)
    : undefined,
  browserStartupMs: parsed.FURBY_BROWSER_STARTUP_MS,
  browserHandoffEnabled: parsed.FURBY_BROWSER_HANDOFF_ENABLED,
  browserHandoffDeviceId: parsed.FURBY_BROWSER_HANDOFF_DEVICE_ID,
  name: parsed.ASSISTANT_NAME || parsed.FURBY_NAME,
  ownerName: parsed.ASSISTANT_OWNER_NAME,
  assistantTimezone: parsed.ASSISTANT_TIMEZONE,
  assistantLocation: parsed.ASSISTANT_LOCATION,
  mobileVaultRoot: path.resolve(rootDir, parsed.MOBILE_VAULT_ROOT),
  telegramBotToken: parsed.TELEGRAM_BOT_TOKEN,
  telegramUserId: Number.isFinite(telegramUserId) ? telegramUserId : 0,
  defaultModel: parsed.DEFAULT_MODEL,
  fallbackModel: parsed.FALLBACK_MODEL,
  minimaxApiKey: parsed.MINIMAX_API_KEY ?? '',
  openaiApiKey: parsed.OPENAI_API_KEY ?? '',
  anthropicApiKey: parsed.ANTHROPIC_API_KEY ?? '',
  googleApiKey: parsed.GOOGLE_GENERATIVE_AI_API_KEY || parsed.GEMINI_API_KEY || '',
  openrouterApiKey: parsed.OPENROUTER_API_KEY ?? '',
  piAuthPath: parsed.PI_AUTH_PATH || undefined,
  piAgentDir,
  piModelsPath: parsed.PI_MODELS_PATH || undefined,
  piThinkingLevel: parsed.PI_THINKING_LEVEL,
  quickModels: parsed.FURBY_QUICK_MODELS.split(',')
    .map((value) => value.trim())
    .filter(Boolean),
  extraQuickModels: parsed.FURBY_EXTRA_QUICK_MODELS.split(',')
    .map((value) => value.trim())
    .filter(Boolean),
  piPromptTimeoutSeconds: parsed.PI_PROMPT_TIMEOUT_SECONDS,
  researchTimeoutSeconds: parsed.PI_RESEARCH_TIMEOUT_SECONDS,
  researchBriefingTimeoutSeconds: parsed.PI_RESEARCH_BRIEFING_TIMEOUT_SECONDS,
  researchBriefingMaxChars: parsed.PI_RESEARCH_BRIEFING_MAX_CHARS,
  briefingModel: parsed.FURBY_BRIEFING_MODEL?.trim() || undefined,
  scheduledModel: parsed.FURBY_SCHEDULED_MODEL?.trim() || undefined,
  deepResearchExtensionPath: path.resolve(
    parsed.PI_DEEP_RESEARCH_EXTENSION_PATH ||
      path.join(piAgentDir, 'managed-extensions', 'deep-research', 'index.ts'),
  ),
  sessionRoot: path.resolve(rootDir, parsed.PI_SESSION_ROOT),
  researchMaxConcurrency: parsed.FURBY_RESEARCH_MAX_CONCURRENCY,
  researchPollMs: parsed.FURBY_RESEARCH_POLL_MS,
  researchLeaseSeconds: parsed.FURBY_RESEARCH_LEASE_SECONDS,
  researchMaxQueue: parsed.FURBY_RESEARCH_MAX_QUEUE,
  fieldyApiKey: parsed.FIELDY_API_KEY?.trim() ?? '',
  fieldyEnabled: parsed.FURBY_FIELDY_ENABLED,
  fieldyPollMs: parsed.FURBY_FIELDY_POLL_MS,
  fieldyReadinessSettleMs: parsed.FURBY_FIELDY_READINESS_SETTLE_SECONDS * 1_000,
  fieldyReadinessMaxWaitMs: parsed.FURBY_FIELDY_READINESS_MAX_WAIT_SECONDS * 1_000,
  fieldyLookbackHours: parsed.FURBY_FIELDY_LOOKBACK_HOURS,
  fieldyProcessingTimeoutSeconds: parsed.FURBY_FIELDY_PROCESSING_TIMEOUT_SECONDS,
  fieldyMaxTranscriptChars: parsed.FURBY_FIELDY_MAX_TRANSCRIPT_CHARS,
  fieldyLeaseSeconds: parsed.FURBY_FIELDY_LEASE_SECONDS,
  fieldyMaxAttempts: parsed.FURBY_FIELDY_MAX_ATTEMPTS,
  fieldyModel: parsed.FURBY_FIELDY_MODEL || parsed.DEFAULT_MODEL,
  toolMode: parsed.FURBY_TOOL_MODE,
  telegramCoalesceMs: parsed.TELEGRAM_COALESCE_MS,
  a2aEnabled: parsed.FURBY_A2A_ENABLED,
  a2aHostname: parsed.FURBY_A2A_HOSTNAME,
  a2aPort: parsed.FURBY_A2A_PORT,
  a2aDir: path.resolve(rootDir, parsed.FURBY_A2A_DIR),
  a2aMaxConcurrency: parsed.FURBY_A2A_MAX_CONCURRENCY,
  showThinkingStream: parsed.SHOW_THINKING_STREAM,
  logModelContent: parsed.FURBY_LOG_MODEL_CONTENT,
  contextCompaction: parsed.FURBY_CONTEXT_COMPACTION,
  a2aToken: parsed.FURBY_A2A_TOKEN?.trim() ?? '',
  transcriptionProvider: parsed.TRANSCRIPTION_PROVIDER,
  whisperCppBin:
    parsed.WHISPER_CPP_BIN ||
    path.join(rootDir, '.data', 'local', 'whisper.cpp', 'build', 'bin', 'whisper-cli'),
  whisperCppModel:
    parsed.WHISPER_CPP_MODEL ||
    path.join(rootDir, '.data', 'local', 'whisper.cpp', 'models', 'ggml-tiny.en.bin'),
};

export function validateRuntimeConfig(surface: 'telegram' | 'app' | 'shared' = 'telegram') {
  const issues: string[] = [];
  if (surface === 'shared') {
    if (!config.appEnabled || !config.telegramEnabled || !config.sharedTelegramEnabled)
      issues.push(
        'Shared startup requires both app and Telegram transports and explicit FURBY_SHARED_TELEGRAM_ENABLED=true.',
      );
    if (
      !config.telegramBotToken ||
      !/^[1-9]\d*$/.test(parsed.TELEGRAM_USER_ID) ||
      !Number.isSafeInteger(config.telegramUserId)
    )
      issues.push(
        'Shared Telegram requires its own configured bot token and positive private owner ID.',
      );
  }
  if (surface === 'telegram' && !config.telegramBotToken)
    issues.push('TELEGRAM_BOT_TOKEN is required.');
  if (surface === 'telegram' && !config.telegramUserId)
    issues.push('TELEGRAM_USER_ID must be a numeric Telegram user id.');
  if (config.fieldyEnabled && !config.fieldyApiKey)
    issues.push('FIELDY_API_KEY is required when FURBY_FIELDY_ENABLED is true.');
  if (surface === 'telegram' && config.a2aEnabled && config.a2aToken.length < 32)
    issues.push('FURBY_A2A_TOKEN must contain at least 32 characters when A2A is enabled.');
  if (config.researchLeaseSeconds < config.researchTimeoutSeconds + 120)
    issues.push('Research lease must exceed research timeout by at least 120 seconds.');
  if (config.fieldyLeaseSeconds < config.fieldyProcessingTimeoutSeconds + 120)
    issues.push('Fieldy lease must exceed processing timeout by at least 120 seconds.');
  if (surface === 'telegram' && !fs.existsSync(config.deepResearchExtensionPath)) {
    issues.push(
      `PI_DEEP_RESEARCH_EXTENSION_PATH does not exist: ${config.deepResearchExtensionPath}`,
    );
  }
  // Starting from a source checkout must never become a second Telegram poller by accident.
  if (
    (surface === 'telegram' || surface === 'shared') &&
    config.telegramEnabled &&
    config.rootDir === config.codeRootDir &&
    process.env.FURBY_TELEGRAM_ENABLED === undefined
  )
    issues.push(
      'Telegram stays off when data would live in the code folder. Set FURBY_ROOT_DIR to a separate data folder, or set FURBY_TELEGRAM_ENABLED explicitly.',
    );
  if (surface === 'app' && config.telegramEnabled)
    issues.push('App-only startup requires FURBY_TELEGRAM_ENABLED=false.');
  if (surface === 'app' && config.sharedTelegramEnabled)
    issues.push('App-only startup requires FURBY_SHARED_TELEGRAM_ENABLED=false.');
  if ((surface === 'app' || surface === 'shared') && config.instance === 'development') {
    if (config.telegramBotToken || config.telegramUserId || config.fieldyEnabled)
      issues.push(
        'Development app startup refuses Telegram credentials and enabled Fieldy polling.',
      );
    if (config.rootDir === config.codeRootDir)
      issues.push('Development app requires a separate FURBY_ROOT_DIR.');
    if (config.rootDir !== path.join(config.codeRootDir, '.data', 'development')) {
      let reviewedRecovery = false;
      try {
        reviewedRecovery =
          !!recoveryOrigin(config.rootDir) || !!transferRuntimeOrigin(config.rootDir);
      } catch {
        /* A malformed binding never permits another root. */
      }
      if (!reviewedRecovery)
        issues.push(
          "Development app state must use this checkout's .data/development directory or an activated, bound recovery or migrated root.",
        );
    }
  }
  return issues;
}
