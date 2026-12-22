import { defineTool } from '@earendil-works/pi-coding-agent';
import { normalizePortableTools } from '../models/portable-tool-schema.js';
import { z } from 'zod';
import type { AppStore } from './store.js';
import { forwardPeerSchema } from './peer-contracts.js';

/** These are the entire closed-peer tool set. No private namespace, learning, shell or connector tools. */
export function peerRuntimeTools(store: AppStore, runId: string) {
  const use = () => store.peers.useTool(runId);
  return normalizePortableTools([
    defineTool({
      name: 'furby_peer_links',
      label: 'Approved peer directions',
      description:
        'List only currently permitted forward directions covering all input already shared with this closed peer work thread. No permission is created. A direction back to an ancestor is not a new request.',
      parameters: {
        type: 'object',
        properties: { before: { type: 'string', maxLength: 512 } },
        additionalProperties: false,
      },
      execute: async (_id: string, args: any) => {
        use();
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(store.peers.forwardLinks(runId, args.before)),
            },
          ],
          details: {},
        };
      },
    }),
    defineTool({
      name: 'furby_message_peer',
      label: 'Ask an approved peer',
      description:
        'Save a bounded request to an allowed peer work thread. Supply only an instruction derived from this approved context. Return immediately; saved replies resume this thread. A separately approved reverse direction is required to receive results. Do not poll or create another request to retrieve a result.',
      parameters: z.toJSONSchema(forwardPeerSchema),
      execute: async (callId: string, args: any) => {
        use();
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(store.peers.forwardFromRun(runId, callId, args)),
            },
          ],
          details: {},
        };
      },
    }),
    defineTool({
      name: 'furby_read_peer_file',
      label: 'Read an approved peer file',
      description:
        'Read at most 6000 characters of verified UTF-8 text from an exact file version selected in this conversation policy. No private identity library or host files are available. Image, PDF and audio references are metadata only.',
      parameters: {
        type: 'object',
        properties: {
          versionId: { type: 'string', format: 'uuid' },
          offset: { type: 'integer', minimum: 0 },
        },
        required: ['versionId'],
        additionalProperties: false,
      },
      execute: async (_id: string, args: any) => {
        use();
        const file = await store.peers.readFile(runId, args.versionId, args.offset ?? 0);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(file) }],
          details: { peerFileVersion: args.versionId },
        };
      },
    }),
  ]);
}
