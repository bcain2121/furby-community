import { defineTool } from '@earendil-works/pi-coding-agent';
import { appUserIdForTelegram, openDatabase } from '../db/database.js';
import { saveMemory, searchConversationMessages, searchMemories } from '../db/memory.js';

function textResult(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: 'text' as const, text }], details };
}

export function createMemoryTools(telegramUserId: number) {
  const userId = appUserIdForTelegram(telegramUserId);
  return [
    defineTool({
      name: 'furby_memory_save',
      label: 'Save Furby Memory',
      description:
        'Save a durable user-owned Furby memory. Use when the owner asks you to remember something or when a stable preference/fact should persist.',
      parameters: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'The memory content to save.' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Optional tags.' },
          replacesId: {
            type: 'string',
            description:
              'Existing active memory ID to supersede when the owner explicitly corrects it. Old content remains archived.',
          },
          kind: { type: 'string', enum: ['preference', 'fact', 'task'], default: 'fact' },
          importanceScore: { type: 'number', description: 'Importance from 1 to 10.', default: 5 },
        },
        required: ['content'],
        additionalProperties: false,
      },
      execute: async (_toolCallId: string, params: any) => {
        const db = openDatabase();
        try {
          const id = saveMemory(db, {
            userId,
            content: String(params.content ?? ''),
            tags: Array.isArray(params.tags) ? params.tags : [],
            importanceScore: Number(params.importanceScore ?? 5),
            replacesId: typeof params.replacesId === 'string' ? params.replacesId : undefined,
            metadata: { saved_by: 'furby_memory_save', kind: params.kind ?? 'fact' },
          });
          return textResult(`Saved memory ${id}.`, { id });
        } finally {
          db.close();
        }
      },
    }),
    defineTool({
      name: 'furby_memory_search',
      label: 'Search Furby Memories',
      description: 'Search Furby durable memories imported from v2 and saved in v3.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'number', default: 5 },
        },
        required: ['query'],
        additionalProperties: false,
      },
      execute: async (_toolCallId: string, params: any) => {
        const db = openDatabase();
        try {
          const rows = searchMemories(
            db,
            userId,
            String(params.query ?? ''),
            Number(params.limit ?? 5),
          );
          return textResult(JSON.stringify(rows, null, 2), { count: rows.length });
        } finally {
          db.close();
        }
      },
    }),
    defineTool({
      name: 'furby_conversation_search',
      label: 'Search Furby Conversation History',
      description:
        'Search imported legacy Furby-Claw v2 conversation history and v3 conversation messages.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'number', default: 10 },
        },
        required: ['query'],
        additionalProperties: false,
      },
      execute: async (_toolCallId: string, params: any) => {
        const db = openDatabase();
        try {
          const rows = searchConversationMessages(
            db,
            userId,
            String(params.query ?? ''),
            Number(params.limit ?? 10),
          );
          return textResult(JSON.stringify(rows, null, 2), { count: rows.length });
        } finally {
          db.close();
        }
      },
    }),
  ];
}
