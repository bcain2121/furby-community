import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { WorkerWire } from './worker-wire.js';

type Tool = ToolDefinition<any, any, any>;
export type WorkerToolDeclaration = Pick<
  Tool,
  | 'name'
  | 'label'
  | 'description'
  | 'parameters'
  | 'promptSnippet'
  | 'promptGuidelines'
  | 'constrainedSampling'
  | 'outputSchema'
  | 'exposure'
  | 'namespace'
  | 'annotations'
  | 'defaultActive'
  | 'executionMode'
  | 'renderShell'
>;

/** Only explicitly supported data crosses the boundary. Owner callback closures stay in their host. */
export function workerToolDeclaration(tool: Tool): WorkerToolDeclaration {
  if (tool.prepareArguments || tool.prepareLoadout || tool.reachesTools)
    throw Error('This trusted tool needs an explicit callback bridge');
  const value: WorkerToolDeclaration = {
    name: tool.name,
    label: tool.label,
    description: tool.description,
    parameters: tool.parameters,
    promptSnippet: tool.promptSnippet,
    promptGuidelines: tool.promptGuidelines,
    constrainedSampling: tool.constrainedSampling,
    outputSchema: tool.outputSchema,
    exposure: tool.exposure,
    namespace: tool.namespace,
    annotations: tool.annotations,
    defaultActive: tool.defaultActive,
    executionMode: tool.executionMode,
    renderShell: tool.renderShell,
  };
  return JSON.parse(
    JSON.stringify(value, (_key, item) => {
      if (typeof item === 'function' || typeof item === 'bigint' || typeof item === 'symbol')
        throw Error('Trusted tool declarations must contain JSON data');
      return item;
    }),
  );
}

/** Proxies never choose run, identity, claim or grants; the parent already bound the opaque job. */
export function workerToolProxies(
  wire: Pick<WorkerWire, 'request'>,
  jobId: string,
  declarations: readonly WorkerToolDeclaration[],
  timeoutMs: number,
): Tool[] {
  return declarations.map((declaration) => ({
    ...declaration,
    execute: async (callId, args, signal) =>
      wire.request(
        'tool.execute',
        { jobId, callId, tool: declaration.name, arguments: args },
        { timeoutMs, signal },
      ) as ReturnType<Tool['execute']>,
  }));
}
