import crypto from 'node:crypto';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import type { AppStore, AppRun } from './store.js';
import { extensionActionSchema } from './extension-contracts.js';

export function extensionTools(
  store: AppStore,
  current: () => AppRun,
  signal: () => AbortSignal | undefined,
) {
  return [
    defineTool({
      name: 'furby_extensions',
      label: 'Build, test and reload custom extensions',
      description:
        'Create and manage real Pi-compatible custom extensions from chat. create returns the source entryPath; write the requested implementation there with native coding tools, then reload to validate and activate an immutable working revision. test calls an actual tool immediately with arguments. New chat turns load active revisions automatically, without a server restart or app reinstall. Inspect/list actual revision/tools/errors; edit the source, reload, test and repeat. Failed reload keeps the last working revision. Rollback restores a previous working revision. Share exact tools with a Minion only when requested. Minions may list and test their explicitly granted tools; no sibling grants or owner hooks/shell are inherited. Do not send messages or perform external effects at module import/session_start; retain exact in-chat approval for such effects.',
      parameters: z.toJSONSchema(extensionActionSchema),
      execute: async (callId: string, input: any) => {
        const run = current(),
          key = crypto
            .createHash('sha256')
            .update(run.id + ':extensions:' + callId)
            .digest('hex');
        const result = await store.extensions.fromRun(
          run,
          extensionActionSchema.parse(input),
          key,
          signal(),
        );
        return { content: [{ type: 'text' as const, text: JSON.stringify(result) }], details: {} };
      },
    }),
  ];
}
