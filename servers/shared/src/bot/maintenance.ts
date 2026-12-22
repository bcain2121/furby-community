import type Database from 'better-sqlite3';

/** Owner-authenticated operational controls. Returns plain text, rendered by the transport. */
export function maintenanceCommand(
  db: Database.Database,
  userId: number,
  text: string,
): string | undefined {
  const [command, action = 'list', prefix = ''] = text.trim().replace(/^!/, '/').split(/\s+/u);
  if (command === '/health') {
    const sections = [
      ['Research', 'research_jobs'],
      ['Fieldy', 'fieldy_jobs'],
      ['Outbound', 'outbound_deliveries'],
    ];
    const lines = sections.map(
      ([label, table]) =>
        `${label}: ${
          db
            .prepare(`SELECT status,count(*) count FROM ${table} GROUP BY status`)
            .all()
            .map((row: any) => `${row.status}=${row.count}`)
            .join(', ') || 'none'
        }`,
    );
    const last = db
      .prepare("SELECT value FROM fieldy_sync_state WHERE key='last_successful_poll_at'")
      .get() as { value: string } | undefined;
    const oldest = db
      .prepare("SELECT min(created_at) value FROM fieldy_jobs WHERE status='queued'")
      .get() as { value: string | null };
    return [
      ...lines,
      `Last Fieldy poll: ${last?.value ?? 'never'}`,
      `Oldest queued Fieldy: ${oldest.value ?? 'none'}`,
    ].join('\n');
  }
  if (command === '/delivery') {
    if (action === 'retry') {
      if (prefix.length < 8) return 'Use /delivery retry <at least 8 ID characters>.';
      const rows = db
        .prepare(
          "SELECT id FROM outbound_deliveries WHERE chat_id=? AND id LIKE ? AND status IN ('retry','needs_attention')",
        )
        .all(userId, `${prefix}%`) as { id: string }[];
      if (rows.length !== 1)
        return 'Delivery ID is missing or ambiguous, or delivery is already active/sent.';
      db.prepare(
        "UPDATE outbound_deliveries SET status='pending',attempts=0,next_attempt_at=?,last_error=NULL WHERE id=?",
      ).run(new Date().toISOString(), rows[0].id);
      return 'Delivery retry queued. Confirmed message chunks will not be resent.';
    }
    return (
      db
        .prepare(
          "SELECT id,source,stage,status,next_part,attempts FROM outbound_deliveries WHERE chat_id=? AND status!='sent' ORDER BY created_at LIMIT 30",
        )
        .all(userId)
        .map(
          (r: any) =>
            `${r.id.slice(0, 8)} ${r.source}/${r.stage}: ${r.status}; confirmed parts=${r.next_part}; attempts=${r.attempts}`,
        )
        .join('\n') || 'No pending deliveries.'
    );
  }
  if (command === '/fieldy') {
    if (action === 'retry' || action === 'reprocess') {
      if (prefix.length < 8) return `Use /fieldy ${action} <at least 8 ID characters>.`;
      const rows = db
        .prepare(
          'SELECT * FROM fieldy_jobs WHERE telegram_chat_id=? AND (id LIKE ? OR fieldy_conversation_id LIKE ?)',
        )
        .all(userId, `${prefix}%`, `${prefix}%`) as any[];
      if (rows.length !== 1) return 'Fieldy ID is missing or ambiguous.';
      const job = rows[0];
      const allowed = action === 'retry' ? ['failed', 'needs_attention'] : ['succeeded'];
      if (!allowed.includes(job.status)) return `Cannot ${action} a ${job.status} recording.`;
      if (
        db
          .prepare(
            "SELECT 1 FROM outbound_deliveries WHERE source='fieldy' AND source_id=? AND status!='sent'",
          )
          .get(job.id)
      )
        return 'Resolve pending deliveries before reprocessing this recording.';
      let metadata: Record<string, unknown> = {};
      try {
        metadata = JSON.parse(job.metadata_json);
      } catch {}
      delete metadata.transcriptReadiness;
      db.prepare(
        `UPDATE fieldy_jobs SET status='queued',attempt_count=0,next_check_at=NULL,started_at=NULL,finished_at=NULL,error_text=NULL,
        document_delivery_status='pending',delivery_status='pending',metadata_json=? WHERE id=?`,
      ).run(JSON.stringify(metadata), job.id);
      return 'Recording queued. Previous transcript artifacts will be preserved; reprocessing will produce a new delivery.';
    }
    return (
      db
        .prepare(
          'SELECT id,title,status,next_check_at FROM fieldy_jobs WHERE telegram_chat_id=? ORDER BY created_at DESC LIMIT 20',
        )
        .all(userId)
        .map(
          (r: any) =>
            `${r.id.slice(0, 8)} ${r.status}: ${r.title ?? 'Waiting for transcript'}${r.next_check_at ? ` (next check ${r.next_check_at})` : ''}`,
        )
        .join('\n') || 'No Fieldy recordings.'
    );
  }
  return undefined;
}
