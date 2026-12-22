import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import type { SnapshotManifest, SnapshotEntry } from './app-snapshot-contracts.js';
import { SNAPSHOT_EXCLUDES } from './app-snapshot-contracts.js';
import { snapshotFiles, cleanEntries, sha256 } from './app-snapshot-files.js';
import { databaseFacts, internalPath } from './app-snapshot-database.js';
import { BACKEND_CONTROL_PATHS } from './backend-switch-contracts.js';

export const RECOVERY_CONTROL = [
  '.data/recovery-hold.json',
  '.data/recovery-origin.json',
  '.data/recovery-reviews',
  ...BACKEND_CONTROL_PATHS,
];
export const quoteIdentifier = (name: string) => '"' + name.replaceAll('"', '""') + '"';
const pointerColumns: Record<string, string[]> = {
  app_threads: ['session_path'],
  app_context_heads: ['path'],
  app_native_attempts: ['attempt_path', 'snapshot_path'],
};
const value = (input: unknown): unknown =>
  Buffer.isBuffer(input)
    ? ['blob', input.toString('base64')]
    : typeof input === 'bigint'
      ? ['integer', input.toString()]
      : input === null
        ? ['null']
        : typeof input === 'number'
          ? ['real', input]
          : ['text', input];
/** Hash typed rows, row ordering/IDs, sequences and schema, independently of WAL/page layout. */
export function logicalDatabaseSha256(
  db: Database.Database,
  roots: Pick<SnapshotManifest, 'sourceRoot' | 'sourcePhysicalRoot'>,
) {
  const facts = databaseFacts(db),
    hash = crypto.createHash('sha256');
  hash.update(facts.schemaSha256 + '\n');
  const tables = db
    .prepare(
      "SELECT name,sql FROM sqlite_master WHERE type='table' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name",
    )
    .all() as { name: string; sql: string }[];
  for (const table of tables) {
    const columns = (
      db.pragma('table_xinfo(' + quoteIdentifier(table.name) + ')') as {
        name: string;
        pk: number;
        hidden: number;
      }[]
    ).filter((c) => c.hidden !== 1);
    const rowid = !/\bWITHOUT\s+ROWID\b/iu.test(table.sql),
      names = columns.map((c) => c.name),
      order = rowid
        ? '_rowid_'
        : columns
            .filter((c) => c.pk)
            .sort((a, b) => a.pk - b.pk)
            .map((c) => quoteIdentifier(c.name))
            .join(',');
    if (!order) throw Error('Database row ordering is unsupported');
    hash.update(JSON.stringify([table.name, names, rowid]) + '\n');
    const statement = db
      .prepare(
        'SELECT ' +
          (rowid ? '_rowid_,' : '') +
          names.map(quoteIdentifier).join(',') +
          ' FROM ' +
          quoteIdentifier(table.name) +
          ' ORDER BY ' +
          order,
      )
      .raw()
      .safeIntegers();
    for (const raw of statement.iterate() as Iterable<unknown[]>) {
      const row = [...raw];
      for (const column of pointerColumns[table.name] ?? []) {
        const i = names.indexOf(column) + (rowid ? 1 : 0);
        if (row[i] !== null && row[i] !== '') row[i] = internalPath(roots, String(row[i]));
      }
      // This field seals the other receipt fields and all canonical state, without hashing itself.
      if (table.name === 'app_recovery_activations' || table.name === 'app_transfer_activations')
        row[names.indexOf('state_sha256') + (rowid ? 1 : 0)] = '';
      hash.update(JSON.stringify(row.map(value)) + '\n');
    }
  }
  return hash.digest('hex');
}
function operational(name: string) {
  return (
    RECOVERY_CONTROL.some((control) => name === control || name.startsWith(control + '/')) ||
    SNAPSHOT_EXCLUDES.includes(name as any)
  );
}
export function portableEntries(entries: SnapshotEntry[]) {
  return entries
    .filter((e) => !operational(e.path))
    .map((entry) => {
      if (entry.kind === 'directory')
        return { path: entry.path, kind: entry.kind, mode: entry.mode };
      if (entry.kind === 'symlink')
        return { path: entry.path, kind: entry.kind, target: entry.target };
      if (entry.kind === 'hardlink')
        return { path: entry.path, kind: entry.kind, linkTo: entry.linkTo };
      return {
        path: entry.path,
        kind: entry.kind,
        mode: entry.mode,
        mtimeNs: entry.mtimeNs,
        bytes: entry.bytes,
        sha256: entry.sha256,
      };
    })
    .sort((a, b) => a.path.localeCompare(b.path));
}
export async function fileStateSha256(root: string, signal?: AbortSignal) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'furby-recovery-state-'));
  fs.chmodSync(temporary, 0o700);
  try {
    return sha256(
      JSON.stringify(
        portableEntries(
          cleanEntries(
            (
              await snapshotFiles(
                {
                  operation: 'inventory',
                  source: root,
                  exclude: [...SNAPSHOT_EXCLUDES, ...RECOVERY_CONTROL],
                },
                path.join(temporary, 'inventory.json'),
                signal,
              )
            ).entries,
          ),
        ),
      ),
    );
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}
export function stateSha256(database: string, files: string) {
  return sha256(JSON.stringify({ database, files }));
}
