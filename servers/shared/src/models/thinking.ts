import type { ModelThinkingLevel } from '@earendil-works/pi-ai';

export type ThinkingLevel = ModelThinkingLevel;
export const THINKING_LEVELS = [
  'off',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly ThinkingLevel[];
export const MODEL_THINKING_DEFAULTS: Readonly<Record<string, ThinkingLevel>> = Object.freeze({
  'openai-codex/gpt-6.1-sol': 'medium',
  'openai-codex/gpt-6-luna': 'xhigh',
  'openai-codex/gpt-6-astra': 'low',
});

export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && THINKING_LEVELS.some((level) => level === value);
}
