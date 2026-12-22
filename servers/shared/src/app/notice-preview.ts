import { hasRemovedContent } from './deleted-context.js';
import { redactText } from '../observability/logger.js';
import type { AppStore, AppAgent } from './store.js';
import { attentionAvailableSql } from './attention.js';
import type { NoticePreview } from './notification-policy-contracts.js';

function cleanSnippet(raw: string, maxChars = 280): string {
  const stripped = redactText(raw)
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/```[\s\S]*?```/gu, ' [code] ')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/^#{1,6}\s+/gmu, '')
    .replace(/[*_~]+/gu, '')
    .replace(/[\x00-\x1f\x7f]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (stripped.length <= maxChars) return stripped;
  return stripped.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…';
}

interface AttentionRow {
  seq: number;
  source_key: string;
  kind: string;
  id: string;
  agent_id: string;
  category: string;
}

function summarizeAttentionRow(
  store: AppStore,
  row: AttentionRow,
  senderName: string,
): { subtitle: string; body: string; line: string } {
  const db = store.db;
  if (row.kind === 'run' && hasRemovedContent(db, row.id))
    return { subtitle: senderName, body: 'Message removed.', line: 'Message removed.' };
  if (row.source_key.startsWith('task-question:')) {
    const qId = row.source_key.slice('task-question:'.length);
    const q = db.prepare('SELECT payload FROM app_chat_questions WHERE id=?').get(qId) as
      | { payload: string }
      | undefined;
    if (q) {
      try {
        const parsed = JSON.parse(q.payload) as {
          question?: string;
          options?: { label?: string }[];
        };
        const prompt = cleanSnippet(parsed.question ?? 'Needs your decision', 200);
        const opts = (parsed.options ?? [])
          .map((o) => cleanSnippet(o.label ?? '', 40))
          .filter(Boolean)
          .slice(0, 4);
        const body = opts.length ? `${prompt} (${opts.join(' · ')})` : prompt;
        return {
          subtitle: `${senderName} · Question`,
          body: cleanSnippet(body, 280),
          line: cleanSnippet(`Question: ${prompt}`, 120),
        };
      } catch {}
    }
    return {
      subtitle: `${senderName} · Question`,
      body: 'Waiting for your answer in chat.',
      line: 'Question waiting for your answer',
    };
  }
  if (row.source_key.startsWith('composio-request:')) {
    const cId = row.source_key.slice('composio-request:'.length);
    const c = db
      .prepare('SELECT toolkit, title FROM app_composio_actions WHERE id=?')
      .get(cId) as { toolkit: string; title: string } | undefined;
    const detail = cleanSnippet(c?.title || c?.toolkit || 'Connected action', 200);
    return {
      subtitle: `${senderName} · Approval needed`,
      body: `Approve ${detail}`,
      line: cleanSnippet(`Approve: ${detail}`, 120),
    };
  }
  if (row.source_key.startsWith('directory-request:')) {
    const dId = row.source_key.slice('directory-request:'.length);
    const d = db
      .prepare('SELECT tool, targets_json FROM app_directory_requests WHERE id=?')
      .get(dId) as { tool: string; targets_json: string } | undefined;
    let targetText = '';
    if (d?.targets_json) {
      try {
        const targets = JSON.parse(d.targets_json) as { path?: string }[] | string[];
        const first = Array.isArray(targets) ? targets[0] : undefined;
        targetText =
          typeof first === 'string'
            ? first
            : first && typeof first === 'object' && typeof first.path === 'string'
              ? first.path
              : '';
      } catch {}
    }
    const body = cleanSnippet(
      targetText ? `Allow ${d?.tool ?? 'file'} access to ${targetText}` : 'File permission needed',
      240,
    );
    return {
      subtitle: `${senderName} · File permission`,
      body,
      line: cleanSnippet(body, 120),
    };
  }
  if (row.kind === 'gmail-draft') {
    const draft = db
      .prepare(
        `SELECT r.content_json FROM app_gmail_drafts d
         JOIN app_gmail_draft_revisions r ON r.draft_id=d.id AND r.revision=d.revision
         WHERE d.id=?`,
      )
      .get(row.id) as { content_json: string } | undefined;
    if (draft) {
      try {
        const c = JSON.parse(draft.content_json) as {
          channelLabel?: string;
          to?: string[];
          subject?: string;
          body?: string;
        };
        const label = cleanSnippet(c.channelLabel || 'Message', 30);
        const to = (c.to ?? []).slice(0, 2).join(', ');
        const subject = c.subject ? cleanSnippet(c.subject, 80) : '';
        const snippet = c.body ? cleanSnippet(c.body, 180) : '';
        const head = [to ? `To ${to}` : '', subject].filter(Boolean).join(' · ');
        const body = cleanSnippet([head, snippet].filter(Boolean).join(' — '), 280);
        return {
          subtitle: `${senderName} · ${label} draft ready`,
          body: body || `${label} draft ready to review and send.`,
          line: cleanSnippet(`${label} draft: ${subject || snippet || to}`, 120),
        };
      } catch {}
    }
    return {
      subtitle: `${senderName} · Draft ready`,
      body: 'Message draft is ready to review and send.',
      line: 'Message draft ready to review',
    };
  }
  if (row.kind === 'watch') {
    const w = db
      .prepare('SELECT fields_json, status, reason FROM app_watches WHERE id=?')
      .get(row.id) as { fields_json: string; status: string; reason: string | null } | undefined;
    let name = 'Saved check';
    if (w?.fields_json) {
      try {
        const f = JSON.parse(w.fields_json) as { name?: string; title?: string; label?: string };
        name = cleanSnippet(f.name || f.title || f.label || name, 80) || name;
      } catch {}
    }
    const detail = w?.reason ? cleanSnippet(w.reason, 180) : 'Needs your review.';
    return {
      subtitle: `${senderName} · Check alert`,
      body: cleanSnippet(`${name} — ${detail}`, 280),
      line: cleanSnippet(`${name}: ${detail}`, 120),
    };
  }
  const run = db
    .prepare('SELECT status, output, error FROM app_runs WHERE id=?')
    .get(row.id) as { status: string; output: string | null; error: string | null } | undefined;
  if (run) {
    if (run.status === 'failed' || run.status === 'interrupted') {
      const err = cleanSnippet(run.error || 'Stopped before finishing. Open to retry or inspect.', 240);
      return {
        subtitle: `${senderName} · Stopped`,
        body: err,
        line: cleanSnippet(`Issue: ${err}`, 120),
      };
    }
    const msg = db
      .prepare(
        "SELECT content FROM app_messages WHERE run_id=? AND role='assistant' ORDER BY created_at DESC LIMIT 1",
      )
      .get(row.id) as { content: string } | undefined;
    const text = cleanSnippet(msg?.content || run.output || '', 280);
    if (text) {
      return {
        subtitle: senderName,
        body: text,
        line: cleanSnippet(text, 120),
      };
    }
  }
  return {
    subtitle: senderName,
    body: 'Finished working and saved an update.',
    line: 'Saved update ready',
  };
}

function extractLook(agent: AppAgent) {
  const look = agent.appearance;
  if (!look || typeof look !== 'object') return undefined;
  return {
    mode: look.mode === 'image' ? ('image' as const) : ('character' as const),
    shape: String(look.shape || 'corn'),
    color: String(look.color || '#F4A66A'),
    face: String(look.face || 'quiet'),
    glasses: String(look.glasses || 'none'),
  };
}

export function resolveNoticeBatchPreview(
  store: AppStore,
  batchId: string,
  display: AppAgent,
  availableCount: number,
  mode: 'immediate' | 'digest',
  showPreviews: boolean,
  now: number,
): NoticePreview | null {
  if (!showPreviews || availableCount <= 0) return null;
  const senderName = display.name.replace(/[\x00-\x1f]/gu, ' ').trim() || 'Furby';
  const rows = store.db
    .prepare(
      `SELECT a.seq, a.source_key, a.kind, a.id, a.agent_id, a.category
       FROM app_notice_items i
       JOIN app_attention a ON a.seq=i.attention_seq
       WHERE i.batch_id=? AND (${attentionAvailableSql('a', now)})
       ORDER BY a.seq DESC LIMIT 5`,
    )
    .all(batchId) as AttentionRow[];
  if (!rows.length) return null;
  const summaries = rows.map((row) => summarizeAttentionRow(store, row, senderName));
  const newest = summaries[0];
  const headline =
    availableCount === 1
      ? newest.subtitle
      : mode === 'digest'
        ? `${senderName} · ${availableCount} digest updates`
        : `${senderName} · ${availableCount} updates`;
  const lines = summaries.map((s) => s.line).filter(Boolean).slice(0, 5);
  if (availableCount > lines.length) {
    lines.push(`+${availableCount - lines.length} more in ${senderName}`);
  }
  const body =
    availableCount === 1
      ? newest.body
      : lines.slice(0, 3).join(' • ') || newest.body;
  return {
    senderName,
    senderLook: extractLook(display),
    headline,
    body,
    lines,
  };
}

export function resolveSingleAttentionPreview(
  store: AppStore,
  seq: number,
  now: number,
): NoticePreview | null {
  const policy = store.notificationPolicy.get();
  if (!policy.fields.showPreviews) return null;
  const row = store.db
    .prepare(
      `SELECT seq, source_key, kind, id, agent_id, category
       FROM app_attention
       WHERE seq=? AND (${attentionAvailableSql('app_attention', now)})`,
    )
    .get(seq) as AttentionRow | undefined;
  if (!row) return null;
  const main = store.agents().find((a) => a.role === 'companion')!;
  const display =
    policy.fields.attribution === 'source' ? store.agent(row.agent_id) : main;
  const senderName = display.name.replace(/[\x00-\x1f]/gu, ' ').trim() || 'Furby';
  const summary = summarizeAttentionRow(store, row, senderName);
  return {
    senderName,
    senderLook: extractLook(display),
    headline: summary.subtitle,
    body: summary.body,
    lines: [summary.line],
  };
}
