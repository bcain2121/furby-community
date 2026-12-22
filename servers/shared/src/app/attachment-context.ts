import type { AppStore } from './store.js';
import { ATTACHMENT_LIMITS } from './attachment-contracts.js';
import { attachmentTool, type InputPart } from './attachments.js';

/** Bytes are projected at request time; native sessions retain only immutable version references. */
export async function projectAttachmentContext(
  store: AppStore,
  runId: string,
  messages: readonly any[],
  imagesAllowed: boolean,
  report = false,
) {
  let textBudget = ATTACHMENT_LIMITS.contextCharacters;
  let imageBudget = ATTACHMENT_LIMITS.imageContextBytes;
  const output = [];
  for (const message of [...messages].reverse()) {
    const input = message.role === 'custom' && message.customType === 'furby-attachment-input';
    const tool = message.role === 'toolResult' && attachmentTool(message.toolName);
    if (!input && !tool) {
      output.push(message);
      continue;
    }
    if (tool && message.isError) {
      output.push({
        ...message,
        details: undefined,
        structuredContent: undefined,
        content: [
          {
            type: 'text',
            text: (Array.isArray(message.content) ? message.content : [])
              .filter((part: any) => part.type === 'text')
              .map((part: any) => part.text.split('\n\nReceived arguments:')[0])
              .join('\n')
              .slice(0, 1000),
          },
        ],
      });
      continue;
    }
    const ref = input ? message.details : message.details?.furbyAttachment;
    let content: InputPart[] = [
      {
        type: 'text',
        text: 'Historical attachment retrieval omitted. Consult the current conversation attachment references before reading again.',
      },
    ];
    if (!report && ref?.runId === runId) {
      try {
        if (input) content = await store.attachments.modelContent(runId, imagesAllowed);
        else if (message.toolName === 'furby_attachments')
          content = [
            { type: 'text', text: JSON.stringify(store.attachments.pageForRun(runId, ref.before)) },
          ];
        else
          content = (
            await store.attachments.read(
              runId,
              ref.versionId,
              ref.offset ?? 0,
              imagesAllowed,
              ref.referenceRevision,
            )
          ).parts;
      } catch (error) {
        if (input) throw error;
        content = [
          {
            type: 'text',
            text: 'Attachment reference is unavailable or revoked. Do not claim its contents were read.',
          },
        ];
      }
    }
    const text = content
      .filter((part) => part.type === 'text')
      .map((part) => (part as { text: string }).text)
      .join('\n');
    const images = content
      .filter((part) => part.type === 'image')
      .reduce((n, part) => n + Buffer.byteLength((part as { data: string }).data, 'base64'), 0);
    textBudget -= text.length;
    imageBudget -= images;
    output.push({
      ...message,
      details: undefined,
      structuredContent: undefined,
      content:
        textBudget >= 0 && imageBudget >= 0
          ? content
          : [
              {
                type: 'text',
                text: 'Earlier attachment input omitted to fit the model context limit. Read a narrower part if needed.',
              },
            ],
    });
  }
  return output.reverse();
}
