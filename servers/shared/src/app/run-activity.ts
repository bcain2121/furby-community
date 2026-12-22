import type { AppStore } from './store.js';

function toolActivityLabel(toolName: string): string {
  const lower = toolName.toLowerCase();
  if (lower.includes('gmail') || lower.includes('email')) return 'Checking Gmail…';
  if (lower.includes('prepare_message_draft') || lower.includes('message_draft'))
    return 'Drafting message…';
  if (lower.includes('calendar') || lower.includes('schedule')) return 'Checking schedule…';
  if (lower.includes('web_search') || lower.includes('search_web') || lower.includes('tavily') || lower.includes('exa'))
    return 'Searching the web…';
  if (lower.includes('browser') || lower.includes('playwright') || lower.includes('fetch') || lower.includes('url'))
    return 'Browsing webpage…';
  if (lower.includes('pdf')) return 'Creating PDF…';
  if (lower.includes('image') || lower.includes('draw') || lower.includes('photo'))
    return 'Creating image…';
  if (lower.includes('video') || lower.includes('movie') || lower.includes('clip'))
    return 'Creating video…';
  if (lower.includes('artifact') || lower.includes('write') || lower.includes('save'))
    return 'Saving file…';
  if (lower.includes('read') || lower.includes('file') || lower.includes('grep') || lower.includes('glob'))
    return 'Reading files…';
  if (lower.includes('bash') || lower.includes('exec') || lower.includes('shell') || lower.includes('command'))
    return 'Running command…';
  if (lower.includes('memory') || lower.includes('learn')) return 'Updating memory…';
  if (lower.includes('extension')) return 'Updating extension…';
  if (lower.includes('minion') || lower.includes('delegate') || lower.includes('task'))
    return 'Coordinating Minion…';
  if (lower.includes('ask_choices') || lower.includes('question')) return 'Preparing question…';
  return 'Working…';
}

/** Restore only a current run's saved public activity after a phone reconnect. */
export function activeRunProgress(store: AppStore): Record<string, string> {
  const rows = store.db
    .prepare(
      `SELECT e.run_id,e.data_json FROM app_events e
    JOIN (SELECT run_id,max(seq) AS seq FROM app_events WHERE type='run.progress' GROUP BY run_id) latest ON latest.seq=e.seq
    JOIN app_runs r ON r.id=e.run_id WHERE r.status='running'`,
    )
    .all() as { run_id: string; data_json: string }[];
  const explicit = new Map<string, string>();
  for (const row of rows) {
    try {
      const { label } = JSON.parse(row.data_json);
      if (typeof label === 'string' && label.length > 0 && label.length <= 80) {
        explicit.set(row.run_id, label);
      }
    } catch {}
  }
  const toolRows = store.db
    .prepare(
      `SELECT e.run_id,e.data_json FROM app_events e
    JOIN (SELECT run_id,max(seq) AS seq FROM app_events WHERE type='run.tool' GROUP BY run_id) latest ON latest.seq=e.seq
    JOIN app_runs r ON r.id=e.run_id WHERE r.status='running'`,
    )
    .all() as { run_id: string; data_json: string }[];
  for (const row of toolRows) {
    if (explicit.has(row.run_id)) continue;
    try {
      const { name, phase } = JSON.parse(row.data_json);
      if (typeof name === 'string' && phase === 'start') {
        explicit.set(row.run_id, toolActivityLabel(name));
      }
    } catch {}
  }
  return Object.fromEntries(explicit);
}
