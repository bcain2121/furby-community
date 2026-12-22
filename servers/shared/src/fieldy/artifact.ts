import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import type { FieldyConversation, FieldyTranscription } from './client.js';

function escapeHtml(value: unknown) {
  return String(value ?? '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function safeFilename(value: string, limit = 100) {
  return (
    value
      .replace(/[\\/:*?"<>|]+/gu, ' - ')
      .replace(/\s+/gu, ' ')
      .trim()
      .replace(/^[. -]+|[. -]+$/gu, '')
      .slice(0, limit) || 'Untitled Fieldy conversation'
  );
}

function datePart(value: string) {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? 'undated' : parsed.toISOString().slice(0, 10);
}

function displayTimestamp(item: FieldyTranscription) {
  if (typeof item.start === 'number' && Number.isFinite(item.start)) {
    const totalSeconds = Math.max(0, Math.floor(item.start));
    const hours = Math.floor(totalSeconds / 3_600);
    const minutes = Math.floor((totalSeconds % 3_600) / 60);
    const seconds = totalSeconds % 60;
    return hours > 0
      ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`
      : `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
  }
  return item.timestamp || '';
}

export function createFieldyTranscriptHtml(
  conversation: FieldyConversation & { transcriptWarning?: string },
  transcriptions: FieldyTranscription[],
  generatedAt = new Date(),
) {
  const title = conversation.title?.trim() || 'Untitled Fieldy conversation';
  const segments = transcriptions
    .map((item, index) => {
      const speaker = item.speaker?.trim() || 'Unknown speaker';
      const timestamp = displayTimestamp(item);
      return `
      <section class="segment" id="segment-${index + 1}">
        <header>
          <span class="speaker">${escapeHtml(speaker)}</span>
          ${timestamp ? `<span class="timestamp">${escapeHtml(timestamp)}</span>` : ''}
        </header>
        <p>${escapeHtml(item.text).replace(/\n/gu, '<br>')}</p>
      </section>`;
    })
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)} — Fieldy Transcript</title>
  <style>
    :root { color-scheme: light; --ink: #172033; --muted: #64748b; --line: #dbe3ef; --accent: #3157d5; --paper: #ffffff; --wash: #f4f7fb; }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--wash); color: var(--ink); font: 16px/1.65 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    main { width: min(860px, calc(100% - 32px)); margin: 40px auto; }
    .document-header { padding: 36px; border-radius: 20px; background: linear-gradient(135deg, #172554, #3157d5); color: white; box-shadow: 0 18px 45px rgba(30, 58, 138, .18); }
    .eyebrow { margin: 0 0 8px; font-size: 12px; font-weight: 700; letter-spacing: .14em; text-transform: uppercase; opacity: .74; }
    h1 { margin: 0; font-size: clamp(28px, 5vw, 46px); line-height: 1.12; letter-spacing: -.03em; }
    .metadata { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-top: 28px; }
    .metadata div { padding: 12px 14px; border: 1px solid rgba(255,255,255,.22); border-radius: 12px; background: rgba(255,255,255,.08); }
    .metadata strong { display: block; margin-bottom: 2px; font-size: 11px; letter-spacing: .08em; text-transform: uppercase; opacity: .7; }
    .transcript-heading { margin: 38px 0 14px; font-size: 22px; }
    .segment { margin: 0 0 14px; padding: 20px 22px; border: 1px solid var(--line); border-radius: 14px; background: var(--paper); box-shadow: 0 5px 18px rgba(15, 23, 42, .035); break-inside: avoid; }
    .segment header { display: flex; align-items: baseline; justify-content: space-between; gap: 16px; margin-bottom: 8px; }
    .speaker { color: var(--accent); font-weight: 750; }
    .timestamp { color: var(--muted); font: 12px/1.4 ui-monospace, SFMono-Regular, Menlo, monospace; }
    .segment p { margin: 0; white-space: normal; }
    footer { margin: 30px 0 10px; color: var(--muted); font-size: 12px; text-align: center; }
    @media (max-width: 560px) { main { width: min(100% - 20px, 860px); margin: 10px auto 24px; } .document-header { padding: 25px 22px; border-radius: 14px; } .segment { padding: 17px; } }
    @media print { body { background: white; } main { width: 100%; margin: 0; } .document-header { color: #111827; background: white; border: 1px solid var(--line); box-shadow: none; } .metadata div { border-color: var(--line); background: white; } .segment { box-shadow: none; } }
  </style>
</head>
<body>
  <main>
    <header class="document-header">
      <p class="eyebrow">Fieldy conversation transcript</p>
      <h1>${escapeHtml(title)}</h1>
      <div class="metadata">
        <div><strong>Started</strong>${escapeHtml(conversation.startTime)}</div>
        <div><strong>Ended</strong>${escapeHtml(conversation.endTime || 'Unknown')}</div>
        <div><strong>Segments</strong>${transcriptions.length.toLocaleString()}</div>
        <div><strong>Conversation ID</strong>${escapeHtml(conversation.id)}</div>
      </div>
    </header>
    <h2 class="transcript-heading">Complete available transcript</h2>
    ${conversation.transcriptWarning ? `<p role="note">${escapeHtml(conversation.transcriptWarning)}</p>` : ''}
    ${segments || '<section class="segment"><p>No transcript segments were returned by Fieldy.</p></section>'}
    <footer>Generated privately by Furby Assistant on ${escapeHtml(generatedAt.toISOString())}</footer>
  </main>
</body>
</html>\n`;
}

export function writeFieldyTranscriptArtifact(
  mobileVaultRoot: string,
  conversation: FieldyConversation & { transcriptWarning?: string },
  transcriptions: FieldyTranscription[],
  generatedAt = new Date(),
) {
  const year = datePart(conversation.startTime).slice(0, 4);
  const directory = path.join(mobileVaultRoot, 'fieldy', 'transcripts', year);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  fs.chmodSync(directory, 0o700);
  const base = `${datePart(conversation.startTime)} - ${safeFilename(conversation.title || 'Untitled Fieldy conversation')} - ${safeFilename(conversation.id.slice(0, 8))}`;
  const filename = `${base}${fs.existsSync(path.join(directory, `${base}.html`)) ? ` - ${crypto.randomUUID()}` : ''}.html`;
  const artifactPath = path.join(directory, filename);
  fs.writeFileSync(
    artifactPath,
    createFieldyTranscriptHtml(conversation, transcriptions, generatedAt),
    {
      encoding: 'utf8',
      mode: 0o600,
    },
  );
  fs.chmodSync(artifactPath, 0o600);
  return { path: artifactPath, filename };
}
