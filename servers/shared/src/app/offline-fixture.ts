import { setTimeout as delay } from 'node:timers/promises';
import type { AppExecutor, ExecutionHooks } from './runtime.js';
import type { AppRun } from './store.js';

export const FIXTURE_MODEL = 'fixture/offline';
export const FIXTURE_FEATURES = new Set([
  'companion-setup-v1',
  'runtime-status-v1',
  'debug-history-v1',
  'produce-appearance-v1',
  'chat',
  'agents',
  'character-appearance',
  'image-appearance',
  'memory',
  'events',
  'devices',
  'devices-v2',
  'pairing-enrollment-v1',
  'task-threads',
  'identity-lifecycle',
  'minion-deletion-v1',
  'learning-v2',
  'learned-procedures',
  'artifacts-v1',
  'attachments-v1',
  'search-v1',
  'model-policy-v1',
  'task-model-v1',
]);
/** Deliberately deterministic UI fixture. Never constructs Pi sessions or executes tools. */
export class OfflineFixtureExecutor implements AppExecutor {
  async models() {
    return [
      {
        id: FIXTURE_MODEL,
        name: 'Offline fixture · no LLM',
        provider: 'fixture',
        thinkingLevels: ['off' as const, 'medium' as const],
        input: ['text'],
        contextWindow: 32768,
        maxOutputTokens: 1024,
        taskCompatible: true,
      },
    ];
  }
  async execute(run: AppRun, hooks: ExecutionHooks) {
    if (run.requestedModel !== FIXTURE_MODEL)
      throw Error('Offline fixture supports only fixture/offline.');
    hooks.signal.throwIfAborted();
    hooks.model(FIXTURE_MODEL, 'Deterministic offline fixture; no provider call');
    const output =
      '**OFFLINE FIXTURE — no LLM or live action.**\n\nYour test message was saved. This deterministic reply lets you check streaming, follow-ups, history and reconnect. Try Activity, create an optional Minion, or change your Companion’s look.\n\nNo email was read or sent, no command was run, and no account was connected.';
    for (const part of output.match(/.{1,32}|\n/gs) ?? []) {
      await delay(35, undefined, { signal: hooks.signal });
      hooks.delta(part);
    }
    return output;
  }
  async dispose() {}
}

/** Future mutations are denied by default; these operate only on this fixture's local app records/files. */
export function allowFixtureRequest(route: string, method: string) {
  const id = '[a-f0-9-]{36}';
  if (method === 'GET')
    return (
      [
        '/health',
        '/v1/capabilities',
        '/v1/runtime',
        '/v1/snapshot',
        '/v1/companion-setup',
        '/v1/agents',
        '/v1/models',
        '/v1/events',
        '/v1/tasks',
        '/v1/devices',
        '/v1/pairing-window',
        '/v1/search',
        '/v1/artifacts',
        '/v1/debug/history',
      ].includes(route) ||
      [
        `/v1/pairing/${id}`,
        `/v1/agents/${id}(/(lifecycle|model-policy|memory))?`,
        `/v1/devices/${id}`,
        `/v1/tasks/${id}(/(coordination|model-selection))?`,
        `/v1/runs/${id}(/file-effects)?`,
        `/v1/threads/${id}/(messages|attachments)`,
        `/v1/learning/${id}(/versions)?`,
        `/v1/artifacts/${id}(/versions)?`,
        `/v1/artifact-versions/${id}(/(content|thumbnail|text))?`,
        `/v1/appearance-images/${id}(/(avatar|original))?`,
        `/v1/debug/history/receipts/${id}`,
      ].some((pattern) => new RegExp(`^${pattern}$`, 'u').test(route))
    );
  if (
    method === 'POST' &&
    ['/v1/pairing', '/v1/session/refresh', '/v1/agents', '/v1/tasks'].includes(route)
  )
    return true;
  if (['POST', 'DELETE'].includes(method) && route === '/v1/pairing-window') return true;
  if (method === 'PUT' && route === '/v1/companion-setup') return true;
  return [
    ['PATCH', `/v1/agents/${id}`],
    ['POST', `/v1/agents/${id}/stop`],
    ['POST', `/v1/agents/${id}/appearance-images`],
    ['POST', `/v1/threads/${id}/(messages|stop|artifacts)`],
    ['POST', `/v1/runs/${id}/(stop|steer)`],
    ['POST', `/v1/tasks/${id}/stop`],
    ['PUT', `/v1/agents/${id}/(model-default|model-policy)`],
    ['PUT', `/v1/tasks/${id}/model-selection`],
    ['POST', `/v1/agents/${id}/memory`],
    ['PATCH', `/v1/learning/${id}`],
    ['DELETE', `/v1/learning/${id}`],
    ['POST', `/v1/devices/${id}/approve`],
    ['DELETE', `/v1/devices/${id}`],
    ['DELETE', `/v1/threads/${id}/attachments/${id}`],
  ].some(([verb, pattern]) => verb === method && new RegExp(`^${pattern}$`, 'u').test(route));
}
