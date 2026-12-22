import type Database from 'better-sqlite3';

export function renewClaim(
  db: Database.Database,
  table: 'research_jobs' | 'fieldy_jobs',
  id: string,
  token: string,
  seconds: number,
  now = new Date(),
) {
  return (
    db
      .prepare(
        `UPDATE ${table} SET claim_expires_at=? WHERE id=? AND claim_token=? AND status IN ('claimed','running','cancel_requested')`,
      )
      .run(new Date(now.getTime() + seconds * 1000).toISOString(), id, token).changes === 1
  );
}
export function keepClaimAlive(
  factory: () => Database.Database,
  table: 'research_jobs' | 'fieldy_jobs',
  id: string,
  token: string,
  seconds: number,
  lost: () => void,
) {
  const timer = setInterval(
    () => {
      let db: Database.Database | undefined;
      try {
        db = factory();
        if (!renewClaim(db, table, id, token, seconds)) lost();
      } catch {
        lost();
      } finally {
        db?.close();
      }
    },
    Math.min(30_000, Math.max(1_000, (seconds * 1000) / 3)),
  );
  timer.unref();
  return () => clearInterval(timer);
}
