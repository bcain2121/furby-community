import fs from 'node:fs';
import path from 'node:path';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
import { config } from '../config/env.js';
export * from './model-resolution.js';

// Upgrade quick choices only; explicitly requested versioned IDs remain available.
export function currentQuickModel(model: string): string {
  if (['openai-codex/gpt-5.6-sol', 'openai-codex/gpt-6-sol'].includes(model))
    return 'openai-codex/gpt-6.1-sol';
  if (model === 'openai-codex/gpt-5.6-luna') return 'openai-codex/gpt-6-luna';
  return model;
}

export function loadPiScopedModels() {
  if (config.quickModels.length) return [...new Set(config.quickModels.map(currentQuickModel))];
  const withExtras = (models: string[]) => [
    ...new Set([...models, ...config.extraQuickModels].map(currentQuickModel)),
  ];
  const settingsPath = path.join(config.piAgentDir, 'settings.json');
  try {
    const settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as {
      enabledModels?: unknown;
    };
    const enabled = Array.isArray(settings.enabledModels)
      ? settings.enabledModels.filter((model): model is string => typeof model === 'string')
      : [];
    return withExtras(
      enabled.length > 0 ? enabled : [config.defaultModel, config.fallbackModel].filter(Boolean),
    );
  } catch {
    return withExtras([config.defaultModel, config.fallbackModel].filter(Boolean));
  }
}

export function nextScopedModel(current: string | undefined) {
  const scoped = loadPiScopedModels();
  if (scoped.length === 0) return config.defaultModel;
  if (!current) return scoped[0];
  const index = scoped.findIndex((model) => model === current);
  return scoped[(index + 1) % scoped.length];
}

export async function listAvailableModelSummary(registry: ModelRegistry, limit = 20) {
  const available = await registry.getAvailable();
  return available.slice(0, limit).map((model) => ({
    provider: model.provider,
    id: model.id,
    name: model.name ?? model.id,
    input: model.input ?? [],
    contextWindow: model.contextWindow ?? null,
  }));
}
