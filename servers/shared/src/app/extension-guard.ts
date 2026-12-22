import path from 'node:path';
import { runWithDeadline } from '../runtime/deadline.js';
import { portableToolParameters } from '../models/portable-tool-schema.js';

/** Deadline for waiting on a self-made extension tool. Cancellation is cooperative until worker isolation lands. */
export const EXTENSION_TOOL_TIMEOUT_MS = 180_000;
const guarded = Symbol('furby-extension-guard');

interface GuardableTool {
  definition: { name?: string; parameters?: unknown; execute: (...args: any[]) => Promise<unknown>; [guarded]?: true };
}
interface GuardableExtension {
  path: string;
  resolvedPath: string;
  tools: Map<string, GuardableTool>;
}

/**
 * Bounds owner-made extension tools that are loaded into the server for a run: a call that hangs is aborted after
 * a deadline and reported as an ordinary tool error. Code that ignores cancellation can continue running, and
 * synchronous CPU loops still block the process. Bounded worker isolation remains review plan item N.
 */
export function guardAppExtensionTools(
  extensions: readonly GuardableExtension[],
  appPaths: readonly string[],
  timeoutMs = EXTENSION_TOOL_TIMEOUT_MS,
  desktopWork?: import('./desktop-work-gate.js').DesktopWorkGate,
) {
  const owned = new Set(appPaths.map((file) => path.resolve(file)));
  let count = 0;
  for (const extension of extensions) {
    if (
      !owned.has(path.resolve(extension.path)) &&
      !owned.has(path.resolve(extension.resolvedPath))
    )
      continue;
    for (const [name, tool] of extension.tools) {
      const definition = tool.definition;
      if (definition[guarded]) continue;
      if (definition.parameters !== undefined) {
        definition.parameters = portableToolParameters(definition.parameters);
      }
      const original = definition.execute.bind(definition);
      definition.execute = async (
        callId: string,
        params: unknown,
        signal: AbortSignal | undefined,
        ...rest: unknown[]
      ) => {
        if (signal?.aborted) throw signal.reason ?? Error('Extension operation cancelled');
        const controller = new AbortController();
        const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
        // A deadline only bounds the caller. Keep the underlying tool counted until settlement.
        const call = () => original(callId, params, combined, ...rest);
        return runWithDeadline(desktopWork ? desktopWork.run(call) : call(), {
          signal,
          timeoutMs,
          onTimeout: () => controller.abort(Error('Extension tool timed out')),
          timeoutMessage: `The extension tool ${name} took longer than ${Math.round(timeoutMs / 1000)} seconds. Waiting stopped and cancellation was requested. Inspect its outcome before retrying or rolling back.`,
        });
      };
      definition[guarded] = true;
      count++;
    }
  }
  return count;
}
