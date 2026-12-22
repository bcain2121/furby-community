import type { Model } from '@earendil-works/pi-ai';
import type { ModelRegistry } from '@earendil-works/pi-coding-agent';
type AvailableModelCatalog = {
  getAvailable(): readonly Model<any>[] | Promise<readonly Model<any>[]>;
};

export const MODEL_ALIASES: Record<string, string> = {
  codex: 'openai-codex/gpt-6.1-sol',
  soul: 'openai-codex/gpt-6.1-sol',
  gpt61: 'openai-codex/gpt-6.1-sol',
  qwen: 'mac-ollama/huihui_ai/qwen3-abliterated:14b-q4_K_M',
  gpt6: 'openai-codex/gpt-6-sol',
  uncensored: 'mac-ollama/huihui_ai/qwen3-abliterated:14b-q4_K_M',
  luna: 'openai-codex/gpt-6-luna',
  astra: 'openai-codex/gpt-6-astra',
  sol: 'openai-codex/gpt-6.1-sol',
  gpt56: 'openai-codex/gpt-5.6-sol',
  'gpt-5.6-sol': 'openai-codex/gpt-5.6-sol',
  gpt55: 'openai-codex/gpt-5.5',
  'gpt-5.5': 'openai-codex/gpt-5.5',
  gpt54: 'openai-codex/gpt-5.4',
  minimax: 'minimax/MiniMax-M3',
  minimax3: 'minimax/MiniMax-M3',
  m3: 'minimax/MiniMax-M3',
  m27: 'minimax/MiniMax-M2.7',
  'm2.7': 'minimax/MiniMax-M2.7',
  'minimax-fast': 'minimax/MiniMax-M2.7-highspeed',
  m27fast: 'minimax/MiniMax-M2.7-highspeed',
};

export interface ParsedModelName {
  provider: string;
  modelId: string;
  canonical: string;
}

export function parseModelName(input: string): ParsedModelName {
  const expanded = MODEL_ALIASES[input.trim().toLowerCase()] ?? input.trim();
  const separator = expanded.includes('/') ? '/' : expanded.includes(':') ? ':' : '';
  if (!separator) {
    return { provider: 'minimax', modelId: expanded, canonical: `minimax/${expanded}` };
  }

  const [provider, ...rest] = expanded.split(separator);
  const modelId = rest.join(separator).trim();
  if (!provider || !modelId) {
    throw new Error(`Invalid model name: ${input}`);
  }

  const normalizedProvider = provider === 'gemini' ? 'google' : provider;
  return {
    provider: normalizedProvider,
    modelId,
    canonical: `${normalizedProvider}/${modelId}`,
  };
}

export function findModel(registry: ModelRegistry, input: string): Model<any> | undefined {
  const parsed = parseModelName(input);
  return registry.find(parsed.provider as any, parsed.modelId);
}

export interface ModelResolution {
  requested: string;
  active: string;
  model: Model<any>;
  fallbackUsed: boolean;
}

function canonicalModelName(model: Model<any>) {
  return `${model.provider}/${model.id}`;
}

export async function requireAvailableModel(
  registry: AvailableModelCatalog,
  input: string,
): Promise<Model<any>> {
  const requested = parseModelName(input).canonical;
  const available = await registry.getAvailable();
  const model = available.find((candidate) => canonicalModelName(candidate) === requested);
  if (!model) {
    throw new Error(
      `Model ${requested} is not currently available. Run \`pi /login\`, configure its API key, or choose a model from /models.`,
    );
  }
  return model;
}

export async function chooseModelResolution(
  registry: AvailableModelCatalog,
  preferred: string,
  fallback: string,
): Promise<ModelResolution> {
  const requested = parseModelName(preferred).canonical;
  const available = await registry.getAvailable();
  const preferredModel = available.find((candidate) => canonicalModelName(candidate) === requested);
  if (preferredModel) {
    return {
      requested,
      active: canonicalModelName(preferredModel),
      model: preferredModel,
      fallbackUsed: false,
    };
  }

  const fallbackName = parseModelName(fallback).canonical;
  const fallbackModel = available.find(
    (candidate) => canonicalModelName(candidate) === fallbackName,
  );
  if (fallbackModel) {
    return {
      requested,
      active: canonicalModelName(fallbackModel),
      model: fallbackModel,
      fallbackUsed: true,
    };
  }

  const first = available[0];
  if (first) {
    return { requested, active: canonicalModelName(first), model: first, fallbackUsed: true };
  }

  throw new Error(
    `No usable model found. Tried ${preferred} and ${fallback}. Run \`pi /login\` or configure an API key.`,
  );
}

export async function chooseModel(
  registry: ModelRegistry,
  preferred: string,
  fallback: string,
): Promise<Model<any>> {
  return (await chooseModelResolution(registry, preferred, fallback)).model;
}
