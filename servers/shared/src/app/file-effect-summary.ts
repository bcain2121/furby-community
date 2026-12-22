import type Database from 'better-sqlite3';

/** Safe bounded metadata, never file content. The full receipts remain linked to their source run. */
export function fileEffectSummary(db: Database.Database, runId: string) {
  const counts = { committing: 0, completed: 0, failed: 0, uncertain: 0 };
  for (const row of db
    .prepare('SELECT status,count(*) AS n FROM app_file_effects WHERE run_id=? GROUP BY status')
    .all(runId) as { status: keyof typeof counts; n: number }[])
    if (row.status in counts) counts[row.status] = row.n;
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const rows = db
    .prepare(
      'SELECT id,resource_agent_id,path,status,content_hash,result_json,error FROM app_file_effects WHERE run_id=? ORDER BY rowid DESC LIMIT 8',
    )
    .all(runId) as {
    id: string;
    resource_agent_id: string;
    path: string;
    status: string;
    content_hash: string;
    result_json: string | null;
    error: string | null;
  }[];
  return {
    runId,
    counts,
    total,
    truncated: total > rows.length,
    operations: rows.map((row) => ({
      id: row.id,
      resourceAgentId: row.resource_agent_id,
      path: row.path.slice(0, 160),
      pathTruncated: row.path.length > 160,
      status: row.status,
      intendedHash: row.content_hash,
      bytes: row.result_json ? (JSON.parse(row.result_json).bytes ?? null) : null,
      error: row.error?.slice(0, 200) ?? null,
    })),
  };
}
