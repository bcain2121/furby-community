import { type ToolDefinition } from '@earendil-works/pi-coding-agent';
import { config } from '../config/env.js';
import { portableToolParameters } from '../models/portable-tool-schema.js';
import { AppExecutionScope } from './execution-scope.js';
import { appRuntimeTools, type AppExecutionContext } from './runtime-tools.js';
import { extensionTools } from './extension-tools.js';
import { integrationTools } from './integration-tools.js';
import { browserTools, type CompanionBrowser } from './browser.js';
import { environmentShell } from './environment-shell.js';
import type { AppStore, AppRun } from './store.js';
import type { AppTasks } from './tasks.js';
import type { WorkspaceAccess } from './access.js';
import type { WorkspaceBroker } from './workspace-broker.js';
import type { AppConnections } from './connections.js';
import type { ComposioIntegrations } from './composio.js';
import type { AppModelDescriptor } from './model-policy-contracts.js';

export type AppExecutionToolServices = {
  store: AppStore;
  run: AppRun;
  workspace: string;
  current: () => AppExecutionContext | undefined;
  tasks?: AppTasks;
  access?: WorkspaceAccess;
  broker?: WorkspaceBroker;
  browser?: CompanionBrowser;
  connections?: AppConnections;
  integrations?: ComposioIntegrations;
  models?: () => Promise<AppModelDescriptor[]>;
};

/** One trusted tool selection shared by the native session and the future execution-host broker. */
export function appExecutionTools(
  options: AppExecutionToolServices,
): ToolDefinition<any, any, any>[] {
  const {
    store,
    run,
    workspace,
    tasks,
    access,
    broker,
    browser,
    connections,
    integrations,
    models,
  } = options;
  const scope = new AppExecutionScope(store, run, options.current);
  const current = scope.current;
  const agent = store.runConfiguration(run.id);
  const report = run.origin === 'return';
  const task = store.thread(run.threadId).kind === 'task';
  const currentRun = () => {
    const active = current();
    if (!active || active.signal.aborted) throw Error('This execution context ended');
    return active.run;
  };
  const tools = appRuntimeTools(
    store,
    run.threadId,
    current,
    tasks,
    report,
    access,
    broker,
    models,
  );
  if (!report) tools.push(...extensionTools(store, currentRun, () => current()?.signal));
  if (!report)
    tools.push(
      ...browserTools(
        store,
        run.threadId,
        currentRun,
        browser,
        () => !!current()?.imagesAllowed,
        run,
      ),
    );
  if (agent.role === 'companion' && !report && !task && config.toolMode === 'coding')
    tools.push(environmentShell(store, run.id, workspace));
  if (agent.role === 'companion' && !report && !task && config.toolMode === 'coding' && connections)
    tools.push(connections.chatRequests.tool(currentRun));
  if (!report) tools.push(...integrationTools(store, run.threadId, currentRun, integrations));
  return tools.map((tool) => ({
    ...tool,
    parameters: portableToolParameters(tool.parameters),
    execute: async (id, args, signal, onUpdate, ctx) => {
      const active = scope.assert();
      const combined = signal ? AbortSignal.any([signal, active.signal]) : active.signal;
      combined.throwIfAborted();
      const update = onUpdate
        ? (value: any) => {
            try {
              scope.assert();
            } catch {
              return;
            }
            if (!combined.aborted) onUpdate(value);
          }
        : undefined;
      const execute = async () => tool.execute(id, args, combined, update, ctx);
      const value = await (store.desktopWork ? store.desktopWork.run(execute) : execute());
      scope.assert();
      combined.throwIfAborted();
      return value;
    },
  }));
}
