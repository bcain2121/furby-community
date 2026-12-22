import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import Database from 'better-sqlite3';
import { inspectHeldRecovery, verifyAppSnapshot } from './app-snapshot.js';
import { recoveryHoldSchema } from './app-snapshot-contracts.js';
import { readPrivate, separate, sha256 } from './app-snapshot-files.js';
import { recoveryHoldPath } from './recovery-hold.js';
import { expectedState } from './recovery-adoption.js';
import { logicalDatabaseSha256, fileStateSha256, stateSha256 } from './recovery-state.js';
import { reportCapacity } from './native-retention.js';

function physical(value: string) {
  const stat = fs.lstatSync(value);
  if (
    !path.isAbsolute(value) ||
    fs.realpathSync(value) !== value ||
    !stat.isDirectory() ||
    stat.mode & 0o077 ||
    stat.uid !== process.getuid?.()
  )
    throw Error('Expected an owned private physical directory');
  return `${stat.dev}:${stat.ino}`;
}
// The CLI requires the operator's independently recorded filesystem UUID. Never
// create a missing mount point or silently fall back to the system disk.
export function archiveVolume(bundle: string, uuid: string) {
  const identity = physical(bundle);
  if (
    process.platform !== 'linux' ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(uuid) ||
    fs.statSync('/').dev === fs.statSync(bundle).dev
  )
    throw Error('Separate archive filesystem required');
  const actual = execFileSync(
    '/usr/bin/findmnt',
    ['--noheadings', '--raw', '--output', 'UUID', '--target', bundle],
    { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] },
  ).trim();
  if (actual !== uuid) throw Error('Archive volume mismatch');
  return identity;
}

/** Compare an already verified archive with a separately restored, still-held
 * standby. No app store, process lock, adoption review, or source access. */
export async function checkArchiveRestore(
  bundle: string,
  held: string,
  manifestSha256: string,
  signal?: AbortSignal,
) {
  const bundleId = physical(bundle),
    targetId = physical(held);
  separate(bundle, held);
  signal?.throwIfAborted();
  const data = path.join(held, '.data');
  if (fs.realpathSync(data) !== data) throw Error('Unexpected data path');
  const database = path.join(data, 'furby-assistant.db'),
    stat = fs.lstatSync(database);
  if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.uid !== process.getuid?.())
    throw Error('Unexpected standby database');
  if (!/^[a-f0-9]{64}$/u.test(manifestSha256)) throw Error('Missing archive identity');
  const holdFile = recoveryHoldPath(held);
  const initial = readPrivate(holdFile, 65536);
  const hold = recoveryHoldSchema.parse(JSON.parse(initial.toString('utf8')));
  if (
    hold.phase !== 'held' ||
    hold.sourceManifestSha256 !== manifestSha256 ||
    hold.targetRoot !== held
  )
    throw Error('Wrong or unfinished recovery');
  const check = inspectHeldRecovery(held);
  const verified = await verifyAppSnapshot(bundle, signal);
  if (
    verified.manifestSha256 !== manifestSha256 ||
    verified.manifest.id !== check.sourceSnapshotId ||
    verified.manifest.installationId !== check.installationId
  )
    throw Error('Wrong archive');
  const expected = await expectedState(verified.manifest, bundle);
  const db = new Database(database, {
    readonly: true,
    fileMustExist: true,
    timeout: 500,
  });
  let logical: string;
  try {
    db.pragma('trusted_schema=OFF');
    db.pragma('query_only=ON');
    db.pragma('temp_store=MEMORY');
    logical = logicalDatabaseSha256(db, { sourceRoot: held, sourcePhysicalRoot: held });
  } finally {
    db.close();
  }
  const files = await fileStateSha256(held, signal);
  if (stateSha256(logical, files) !== expected) throw Error('Restored canonical data differs');
  const { snapshots, inventory, automation } = reportCapacity(held);
  if (
    snapshots.unclassified ||
    inventory.parentReferences ||
    inventory.immutableFiles !== snapshots.current.count + snapshots.historical.count
  )
    throw Error('Manual snapshot lineage review required');
  signal?.throwIfAborted();
  if (
    physical(bundle) !== bundleId ||
    physical(held) !== targetId ||
    !initial.equals(readPrivate(holdFile, 65536)) ||
    sha256(readPrivate(path.join(bundle, 'manifest.json'))) !== manifestSha256 ||
    inspectHeldRecovery(held).recoveryId !== check.recoveryId
  )
    throw Error('Archive or standby changed');
  return {
    format: 'furby-archive-rehearsal/v1',
    manifestSha256,
    held: true,
    snapshots,
    watchReceipts: automation.resources.watch_receipts.used,
    scheduleOccurrences: automation.resources.schedule_occurrences.used,
    scope:
      'Point-in-time restore only. Not a comparison to current live data or permission to move, remove or activate anything.',
  };
}
