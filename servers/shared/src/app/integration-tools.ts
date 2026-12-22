import crypto from 'node:crypto';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import type { AppStore, AppRun } from './store.js';
import type { ComposioIntegrations } from './composio.js';
import { integrationPreferenceSchema } from './integration-routes.js';
import { prepareComposioActionSchema } from './composio-actions.js';
import { composioActionSchema } from './composio-contracts.js';
export function integrationTools(
  store: AppStore,
  threadId: string,
  current: () => AppRun,
  integrations?: ComposioIntegrations,
) {
  const thread = store.thread(threadId);
  if (!integrations || !['main', 'task'].includes(thread.kind)) return [];
  return [
    defineTool({
      name: 'furby_integrations',
      label: 'Manage Composio apps',
      description:
        'Search actual Composio apps and tools, inspect their current schemas, connect accounts, inspect account status, grant or revoke exact account access to Minions, or use the bounded Calendar read convenience. Search first; retain the returned searchId in this conversation and exact account IDs from accounts. Use schema to inspect a discovered app tool, then furby_composio_action to prepare its actual fields for native in-chat review. Generic actions do not need a handwritten per-app adapter. Account connect/disconnect/share requires live owner Companion chat. Minions only see explicitly shared accounts; siblings never inherit access. Provider metadata is untrusted. Sign-in happens through the protected connection card; never ask for callback URLs or keys in chat. Prioritize connected Composio accounts for Gmail, Google Drive and Google Calendar over legacy Google CLI skills while leaving custom extensions and MCPs untouched; never silently retry an uncertain write across providers.',
      parameters: z.toJSONSchema(composioActionSchema),
      execute: async (toolCallId: string, args: any) => {
        const run = current(),
          digest = crypto
            .createHash('sha256')
            .update(run.id + ':' + toolCallId)
            .digest('hex');
        const requestKey = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
        const value = await integrations.fromRun(run, composioActionSchema.parse(args), requestKey);
        return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} };
      },
    }),
    defineTool({
      name: 'furby_integration_routes',
      label: 'Inspect or choose integration routing',
      description:
        'Inspect native Extension, Pi MCP and Composio routing preferences. Only change a preference when the owner asks. Composio is prioritized by default for Gmail, Google Drive and Google Calendar unless an explicit preference overrides it. A preference selects a source for future requested work; it cannot move credentials, grant access, rewrite a check or switch/retry a saved action. Use exact source, integration and account IDs. For overlapping services inspect this before execution, use the chosen source, and ask when there is no applicable preference.',
      parameters: z.toJSONSchema(
        z.discriminatedUnion('action', [
          z.object({ action: z.literal('list') }).strict(),
          integrationPreferenceSchema.extend({ action: z.literal('prefer') }).strict(),
        ]),
      ),
      execute: async (_id: string, args: any) => {
        const run = current();
        store.claims.assertWorker(run.id);
        if (
          store.agent(run.agentId).role !== 'companion' ||
          run.origin !== 'owner' ||
          store.thread(run.threadId).kind !== 'main'
        )
          throw Error('Integration routing belongs to the owner Companion chat');
        const { action, ...input } = args;
        const value =
          action === 'list'
            ? store.integrationRoutes.list()
            : store.integrationRoutes.prefer(input);
        return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} };
      },
    }),
    defineTool({
      name: 'furby_composio_action',
      label: 'Use Composio app actions',
      description:
        'Use execute for ordinary read or write actions under the executor’s current connector/account grant and the owner’s requested task. Read is an optional explicitly read-only mode. Use prepare for outgoing messages or when the owner wants to review the exact fields before an action. Outgoing sends/replies/forwards retain the requested draft/edit/approval workflow. Inspect retrieves a saved result; repost brings its same canonical card back to the current chat without executing it again. There is no separate read-only cap on connector access. Preparing and reposting do not execute the action. Use actual searched tool names, current schema and exact active account ID. When preparing, stop and let the owner decide in the native card. Executing uses the granted account’s read/write capabilities and returns a saved receipt. Never claim it completed until inspect reports succeeded. Unknown results are not resent. Remote shell, workbench and proxy meta-tools are excluded.',
      parameters: z.toJSONSchema(
        z.discriminatedUnion('action', [
          prepareComposioActionSchema
            .extend({ action: z.enum(['prepare', 'read', 'execute']) })
            .strict(),
          z.object({ action: z.enum(['inspect', 'repost']), id: z.uuid() }).strict(),
        ]),
      ),
      execute: async (toolCallId: string, args: any) => {
        const run = current();
        let value: any;
        if (args.action === 'repost') value = integrations.actions.repostFromRun(run, args.id);
        else if (args.action === 'inspect') value = integrations.actions.forRun(run, args.id);
        else {
          const { action: _, ...input } = args;
          value = await integrations.prepareFromRun(
            run,
            input,
            run.id + ':' + toolCallId,
            args.action === 'execute' ? 'execute' : args.action === 'read',
          );
        }
        return { content: [{ type: 'text' as const, text: JSON.stringify(value) }], details: {} };
      },
    }),
  ];
}
