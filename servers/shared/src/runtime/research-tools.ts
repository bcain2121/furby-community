import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import type { ResearchDepth } from '../research/jobs.js';

export interface ResearchEnqueueRequest {
  telegramUserId: number;
  query: string;
  depth: ResearchDepth;
  maxTasks?: number;
  maxPasses?: number;
}

export interface ResearchDispatcher {
  enqueueResearch: (input: ResearchEnqueueRequest) => string;
}

export function createResearchEnqueueTools(telegramUserId: number, dispatcher: ResearchDispatcher) {
  return [
    defineTool({
      name: 'deep_research_run',
      label: 'Start Background Deep Research',
      description:
        'Queue a durable Deep Research V2 job in Furby’s background worker. Returns immediately; Furby proactively reports the result later.',
      promptSnippet: 'Queue a durable background Deep Research job and return immediately',
      promptGuidelines: [
        'Use deep_research_run for research requests that need thorough multi-source investigation.',
        'After deep_research_run accepts a job, tell the owner it is running in the background and that he can keep talking; do not wait or launch pi -p.',
      ],
      parameters: Type.Object({
        query: Type.String({ minLength: 1, description: 'Research topic or question.' }),
        depth: Type.Optional(Type.Enum(['quick', 'standard', 'deep'], { type: 'string' })),
        maxTasks: Type.Optional(Type.Integer({ minimum: 1, maximum: 10 })),
        maxPasses: Type.Optional(Type.Integer({ minimum: 1, maximum: 5 })),
      }),
      execute: async (_toolCallId, params) => {
        const query = params.query.trim();
        if (!query) throw new Error('Research query cannot be empty.');
        const depth = params.depth ?? 'deep';
        const jobId = dispatcher.enqueueResearch({
          telegramUserId,
          query,
          depth,
          maxTasks: params.maxTasks,
          maxPasses: params.maxPasses,
        });
        return {
          content: [
            {
              type: 'text' as const,
              text: [
                `Deep Research job ${jobId.slice(0, 8)} was queued in the background.`,
                `Topic: ${query}`,
                `Depth: ${depth}`,
                'Tell the owner the research has started, he can keep talking, and Furby will proactively report back when it finishes.',
              ].join('\n'),
            },
          ],
          details: { jobId, query, depth, status: 'queued' },
        };
      },
    }),
  ];
}
