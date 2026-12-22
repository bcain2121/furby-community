import type { FieldyTranscription } from './client.js';
import type { FieldyJobRow } from './jobs.js';

export function formatFieldyTranscript(transcriptions: FieldyTranscription[], maxChars: number) {
  const text = transcriptions
    .map((item) => {
      const speaker = item.speaker?.trim() || 'Unknown speaker';
      const timestamp = item.timestamp?.trim();
      return `[${timestamp ? `${timestamp} · ` : ''}${speaker}] ${item.text.trim()}`;
    })
    .filter((line) => line.trim())
    .join('\n\n');
  const limit = Math.max(1, maxChars);
  if (text.length <= limit) return text;
  return `${text.slice(0, limit).trimEnd()}\n\n[Transcript truncated at ${limit.toLocaleString()} characters.]`;
}

export function formatFieldyTranscriptChunks(
  transcriptions: FieldyTranscription[],
  maxChars: number,
) {
  const text = formatFieldyTranscript(transcriptions, Number.MAX_SAFE_INTEGER);
  const chunks: string[] = [];
  const limit = Math.max(100, maxChars);
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + limit);
    if (end < text.length) {
      const paragraph = text.lastIndexOf('\n\n', end);
      if (paragraph > start + limit / 2) end = paragraph;
      else if (/[\uD800-\uDBFF]/u.test(text[end - 1])) end -= 1;
    }
    chunks.push(text.slice(start, end));
    start = end;
  }
  return chunks;
}

export function formatFieldyNotification(job: FieldyJobRow) {
  const title = job.title?.trim() || 'Untitled Fieldy conversation';
  if (job.status === 'succeeded') {
    return [
      `By the way—I processed your new Fieldy conversation: **${title}**`,
      '',
      job.result_text?.trim() || 'Processing completed without a written result.',
      '',
      `Fieldy conversation: \`${job.fieldy_conversation_id}\``,
    ].join('\n');
  }
  return [
    job.status === 'needs_attention'
      ? `The Fieldy conversation **${title}** needs attention; the transcript is still not ready.`
      : `I couldn’t process the Fieldy conversation **${title}** after ${job.attempt_count} attempt${job.attempt_count === 1 ? '' : 's'}.`,
    '',
    job.error_text?.trim() || 'The processing job failed without additional details.',
    '',
    `Fieldy conversation: \`${job.fieldy_conversation_id}\``,
  ].join('\n');
}
