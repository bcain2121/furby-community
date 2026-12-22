import type { AppStore } from './store.js';
import { ARTIFACT_LIMITS } from './artifact-contracts.js';

export const isArtifactTool = (name: string) =>
  ['furby_files', 'furby_read_file', 'furby_save_file'].includes(name);
/** Historical retrievals are references. This turn's reads are refreshed from the exact immutable version. */
export async function projectArtifactContext(
  store: AppStore,
  runId: string,
  messages: readonly any[],
  report = false,
) {
  let budget = ARTIFACT_LIMITS.modelContextBytes;
  const projected = [];
  for (const message of [...messages].reverse()) {
    if (message.role !== 'toolResult' || !isArtifactTool(message.toolName)) {
      projected.push(message);
      continue;
    }
    const reference = message.details?.furbyArtifact;
    if (message.isError) {
      projected.push({
        ...message,
        content: message.content
          .filter((part: any) => part.type === 'text')
          .map((part: any) => ({
            type: 'text',
            text: part.text.split('\n\nReceived arguments:')[0],
          })),
      });
      continue;
    }
    let data: unknown = {
      references: reference?.versions ?? [],
      note: 'Historical file retrieval omitted. Read an authorized current version before relying on file contents.',
    };
    if (!report && reference?.runId === runId) {
      try {
        if (message.toolName === 'furby_read_file')
          data = await store.artifacts.text(reference.versionId, reference.offset ?? 0, runId);
        else if (message.toolName === 'furby_files')
          data = store.artifacts.pageForRun(runId, reference.filters ?? {});
        else
          data = {
            artifact: store.artifacts.versionForRun(runId, reference.versionId),
            created: reference.created,
          };
      } catch {
        data = {
          unavailable: true,
          note: 'This retrieval is no longer available. Do not claim the file was read.',
        };
      }
    }
    const text = JSON.stringify(data);
    const bytes = Buffer.byteLength(text);
    budget -= bytes;
    projected.push({
      ...message,
      details: undefined,
      structuredContent: undefined,
      content: [
        {
          type: 'text',
          text:
            budget >= 0
              ? text
              : 'Earlier file retrieval omitted to fit the context budget. Read a narrower part if needed.',
        },
      ],
    });
  }
  return projected.reverse();
}
