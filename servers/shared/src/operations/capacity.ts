import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { linuxFreeSpaceReserve } from '../platform/disk-budget.js';
import { GMAIL_ACTION_LIMITS } from '../app/gmail-draft-contracts.js';
import { WATCH_LIMITS } from '../app/watch-contracts.js';
import { SCHEDULE_LIMITS } from '../app/schedule-contracts.js';

const day = 86_400_000,
  GiB = 1024 ** 3;
const limits = {
  gmail_drafts: GMAIL_ACTION_LIMITS.drafts,
  gmail_draft_revisions: GMAIL_ACTION_LIMITS.revisions,
  gmail_reviews: GMAIL_ACTION_LIMITS.reviews,
  gmail_actions: GMAIL_ACTION_LIMITS.actions,
  gmail_checks: GMAIL_ACTION_LIMITS.checks,
  watch_receipts: WATCH_LIMITS.receipts,
  watch_candidates: WATCH_LIMITS.candidates,
  watch_requests: WATCH_LIMITS.requests,
  watch_revisions: WATCH_LIMITS.revisions,
  watch_reviews: WATCH_LIMITS.reviews,
  watches: WATCH_LIMITS.definitions,
  schedule_occurrences: SCHEDULE_LIMITS.occurrences,
  schedule_requests: SCHEDULE_LIMITS.requests,
  schedule_revisions: SCHEDULE_LIMITS.revisions,
  schedule_reviews: SCHEDULE_LIMITS.reviews,
  schedules: SCHEDULE_LIMITS.definitions,
};
export function usage(used: number, limit: number, pastWeek: number | null) {
  if (
    !Number.isSafeInteger(used) ||
    used < 0 ||
    !Number.isSafeInteger(limit) ||
    limit <= 0 ||
    (pastWeek !== null && (!Number.isSafeInteger(pastWeek) || pastWeek < 0))
  )
    throw Error('Invalid capacity measurement');
  const remaining = Math.max(0, limit - used);
  const threshold = [100, 95, 85, 70].find((t) => 100 * used >= limit * t) ?? 0;
  return {
    used,
    limit,
    remaining,
    threshold,
    pastWeek,
    estimatedDays: !remaining ? 0 : pastWeek ? Math.floor((7 * remaining) / pastWeek) : null,
  };
}
export function automationCapacity(db: Database.Database, now: number) {
  const since = new Date(now - 7 * day).toISOString(),
    until = new Date(now).toISOString();
  const resources: Record<string, ReturnType<typeof usage>> = {};
  // A bare AppStore before GmailActions initialization has no action tables.
  const mailTables = new Set(
    (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name GLOB 'app_gmail_*'")
        .all() as { name: string }[]
    ).map((row) => row.name),
  );
  const unavailable: string[] = [];
  for (const [key, limit] of Object.entries(limits)) {
    if (key.startsWith('gmail_') && !mailTables.has('app_' + key)) {
      unavailable.push(key);
      continue;
    }
    // Fixed table names only. Control request journals do not have timestamps.
    const dated = key !== 'watch_reviews' && !key.endsWith('_requests');
    const row = db
      .prepare(
        `SELECT count(*) n,${dated ? 'count(*) FILTER (WHERE created_at BETWEEN ? AND ?)' : 'NULL'} recent FROM app_${key}`,
      )
      .get(...(dated ? [since, until] : [])) as { n: number; recent: number | null };
    resources[key] = usage(row.n, limit, row.recent);
  }
  for (const [key, extra] of [
    ['schedule_requests', SCHEDULE_LIMITS.terminalRequests],
    ['watch_requests', WATCH_LIMITS.terminalRequests],
  ] as const) {
    const item = resources[key];
    resources[key + '_reserve'] = usage(Math.max(0, item.used - item.limit), extra, null);
  }
  const bytes = db
    .prepare(
      `SELECT coalesce(sum(length(CAST(observation_json AS BLOB))),0) n,
 coalesce(sum(length(CAST(observation_json AS BLOB))) FILTER (WHERE observed_at BETWEEN ? AND ?),0) recent FROM app_watch_candidates`,
    )
    .get(since, until) as { n: number; recent: number };
  resources.observationBytes = usage(bytes.n, WATCH_LIMITS.observationBytes, bytes.recent);
  const coverage = db
    .prepare(
      `SELECT count(*) FILTER(WHERE status='active') active,
 count(*) FILTER(WHERE status='gap' OR gap_since IS NOT NULL) gaps,
 count(*) FILTER(WHERE status='needs_review') needsReview,
 count(*) FILTER(WHERE status='active' AND last_checked_at IS NULL) awaitingFirstCheck,
 min(last_checked_at) FILTER(WHERE status='active' AND strftime('%Y-%m-%dT%H:%M:%fZ',last_checked_at)=last_checked_at AND last_checked_at<=?) oldestActiveCheck,
 count(*) FILTER(WHERE status='active' AND (next_at IS NULL OR strftime('%Y-%m-%dT%H:%M:%fZ',next_at) IS NOT next_at OR next_at<?)) overdue,
 count(*) FILTER(WHERE status='active' AND last_checked_at IS NOT NULL AND (strftime('%Y-%m-%dT%H:%M:%fZ',last_checked_at) IS NOT last_checked_at OR last_checked_at>?)) invalidChecks,
 count(*) FILTER(WHERE status='active' AND failures>0) retrying
 FROM app_watches WHERE status!='archived'`,
    )
    .get(until, new Date(now - 15 * 60000).toISOString(), until) as {
    active: number;
    gaps: number;
    needsReview: number;
    awaitingFirstCheck: number;
    invalidChecks: number;
    retrying: number;
    oldestActiveCheck: string | null;
    overdue: number;
  };
  const schedules = db
    .prepare(
      `SELECT count(*) FILTER(WHERE status='needs_review') needsReview,count(*) FILTER(WHERE status='active' AND next_at<?) overdue FROM app_schedules`,
    )
    .get(new Date(now - 15 * 60000).toISOString()) as { needsReview: number; overdue: number };
  return { resources, coverage, schedules, unavailable };
}
export function freeBytes(root: string) {
  const stat = fs.statfsSync(path.join(root, '.data'), { bigint: true });
  return Number(stat.bavail * stat.bsize);
}
type Sample = { at: number; free: number };
export function storageCapacity(free: number, at: number, baseline?: Sample) {
  if (!Number.isSafeInteger(free) || free < 0) throw Error('Invalid available bytes');
  const reserve = Number(linuxFreeSpaceReserve),
    headroom = free - reserve;
  // Only the net change on this filesystem is measured. Never project from file sizes.
  const elapsed = baseline ? at - baseline.at : 0;
  const days =
    headroom <= 0
      ? 0
      : baseline && elapsed >= 6 * 3600000 && elapsed <= 2 * day && baseline.free > free
        ? Math.floor((headroom * elapsed) / day / (baseline.free - free))
        : null;
  const level =
    headroom <= 0
      ? 'reserve'
      : headroom <= GiB || (days !== null && days <= 3)
        ? 'critical'
        : headroom <= 2 * GiB || (days !== null && days <= 14)
          ? 'warning'
          : 'normal';
  return {
    freeBytes: free,
    reserveBytes: reserve,
    headroomBytes: headroom,
    estimatedDaysToReserve: days,
    level,
  };
}
export function capacityMonitor(
  root: string,
  db: Database.Database,
  emit: (key: string, values: Record<string, unknown>) => void,
  clock = Date.now,
  available = freeBytes,
) {
  let samples: Sample[] = [];
  const last = new Map<string, { level: string; at: number }>();
  function poll() {
    const at = clock();
    const report = (key: string, level: string, values: Record<string, unknown>) => {
      const prior = last.get(key);
      if (!level) {
        last.delete(key);
        return;
      }
      if (prior?.level === level && at >= prior.at && at - prior.at < day) return;
      try {
        emit(key, values);
      } catch {
        return;
      }
      last.set(key, { level, at });
    };
    try {
      const free = available(root);
      samples = samples.filter((s) => s.at < at && s.at >= at - day).slice(-96);
      const disk = storageCapacity(free, at, samples[0]);
      samples.push({ free, at });
      report('storage', disk.level === 'normal' ? '' : disk.level, disk);
      last.delete('disk-unavailable');
    } catch {
      report('disk-unavailable', 'unknown', {});
    }
    try {
      const { resources, coverage, schedules, unavailable } = automationCapacity(db, at);
      report('mail-unavailable', unavailable.length ? 'unknown' : '', {
        missing: unavailable.length,
      });
      for (const [key, item] of Object.entries(resources)) {
        const soon = item.estimatedDays !== null && item.estimatedDays <= 14;
        report(key, item.threshold || soon ? `${item.threshold}:${soon}` : '', item);
      }
      report(
        'watch-coverage',
        coverage.gaps ||
          coverage.overdue ||
          coverage.needsReview ||
          coverage.invalidChecks ||
          coverage.retrying
          ? 'review'
          : '',
        coverage,
      );
      report(
        'schedule-coverage',
        schedules.overdue || schedules.needsReview ? 'review' : '',
        schedules,
      );
      last.delete('automation-unavailable');
    } catch {
      report('automation-unavailable', 'unknown', {});
    }
  }
  return poll;
}
