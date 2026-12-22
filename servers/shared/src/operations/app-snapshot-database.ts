import Database from 'better-sqlite3';
import path from 'node:path';
import crypto from 'node:crypto';
import type { SnapshotManifest, SnapshotEntry } from './app-snapshot-contracts.js';
import { sha256, readPrivate } from './app-snapshot-files.js';

const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';
export const hasTable = (db: Database.Database, name: string) =>
  !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
export function databaseFacts(db: Database.Database) {
  db.pragma('trusted_schema=OFF');
  if (
    db.pragma('integrity_check(1)', { simple: true }) !== 'ok' ||
    db.prepare('SELECT 1 FROM pragma_foreign_key_check LIMIT 1').get()
  )
    throw Error('Snapshot database integrity check failed');
  if (!hasTable(db, 'app_installation'))
    throw Error('This is not an initialized Furby app installation');
  const installations = db.prepare('SELECT id,owner_id FROM app_installation').all() as {
    id: string;
    owner_id: string;
  }[];
  if (installations.length !== 1) throw Error('Snapshot installation identity is ambiguous');
  const schema = db
    .prepare(
      "SELECT type,name,tbl_name,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name",
    )
    .all();
  if (schema.length > 2048) throw Error('Snapshot database schema exceeds the inspection limit');
  // Virtual indexes are captured by SQLite backup/schema hash; querying an old
  // external-content index can require a newer compatibility migration.
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL TABLE%' ORDER BY name",
    )
    .all() as { name: string }[];
  const rows = Object.fromEntries(
    tables.map(({ name }) => [
      name,
      (db.prepare('SELECT count(*) AS n FROM ' + quote(name)).get() as { n: number }).n,
    ]),
  );
  return {
    installationId: installations[0].id,
    ownerId: installations[0].owner_id,
    schemaSha256: sha256(JSON.stringify(schema)),
    rows,
  };
}
export function internalPath(
  manifest: Pick<SnapshotManifest, 'sourceRoot' | 'sourcePhysicalRoot'>,
  filename: string,
) {
  for (const root of [manifest.sourceRoot, manifest.sourcePhysicalRoot]) {
    const relative = path.relative(root, filename);
    if (
      relative &&
      relative !== '..' &&
      !relative.startsWith('..' + path.sep) &&
      !path.isAbsolute(relative)
    )
      return relative.split(path.sep).join('/');
  }
  throw Error('Snapshot native context points outside its installation');
}
export function verifyDatabaseFiles(
  db: Database.Database,
  manifest: Pick<SnapshotManifest, 'sourceRoot' | 'sourcePhysicalRoot' | 'installationId'>,
  entries: Map<string, SnapshotEntry>,
  payload: string,
) {
  const file = (relative: string) => {
    const entry = entries.get(relative);
    if (entry?.kind === 'file') return entry;
    if (entry?.kind === 'hardlink') {
      const anchor = entries.get(entry.linkTo);
      if (anchor?.kind === 'file') return anchor;
    }
    throw Error('Snapshot is missing a referenced runtime file');
  };
  const hasDeleted = hasTable(db, 'app_deleted_minions');
  if (hasTable(db, 'app_context_heads'))
    for (const row of db
      .prepare(
        'SELECT path,digest FROM app_context_heads' +
          (hasDeleted
            ? " WHERE NOT (path='' AND EXISTS(SELECT 1 FROM app_threads t JOIN app_deleted_minions d ON d.agent_id=t.agent_id WHERE t.id=app_context_heads.thread_id))"
            : ''),
      )
      .all() as {
      path: string;
      digest: string;
    }[]) {
      const checkpoint = file(internalPath(manifest, row.path));
      if (checkpoint.sha256 !== row.digest || checkpoint.links !== 1)
        throw Error('Snapshot native checkpoint digest or custody does not match');
    }
  if (hasTable(db, 'app_threads'))
    for (const row of db
      .prepare('SELECT session_path FROM app_threads WHERE session_path IS NOT NULL')
      .all() as { session_path: string }[])
      file(internalPath(manifest, row.session_path));
  if (hasTable(db, 'app_native_attempts'))
    for (const row of db
      .prepare(
        'SELECT state,attempt_path,snapshot_path,digest FROM app_native_attempts' +
          (hasDeleted
            ? " WHERE NOT (attempt_path='' AND snapshot_path='' AND EXISTS(SELECT 1 FROM app_runs r JOIN app_deleted_minions d ON d.agent_id=r.agent_id WHERE r.id=app_native_attempts.run_id))"
            : ''),
      )
      .all() as {
      state: string;
      attempt_path: string;
      snapshot_path: string;
      digest: string | null;
    }[]) {
      file(internalPath(manifest, row.attempt_path));
      if (
        ['prepared', 'published'].includes(row.state) &&
        row.digest &&
        file(internalPath(manifest, row.snapshot_path)).sha256 !== row.digest
      )
        throw Error('Snapshot prepared checkpoint does not match');
    }
  if (hasTable(db, 'app_artifact_versions'))
    for (const row of db
      .prepare(
        'SELECT id,bytes,sha256,preview_bytes,preview_sha256 FROM app_artifact_versions' +
          (hasDeleted
            ? ' WHERE NOT EXISTS(SELECT 1 FROM app_artifacts a JOIN app_deleted_minions d ON d.agent_id=a.agent_id WHERE a.id=app_artifact_versions.artifact_id)'
            : ''),
      )
      .all() as {
      id: string;
      bytes: number;
      sha256: string;
      preview_bytes: number;
      preview_sha256: string | null;
    }[]) {
      const original = file('.data/artifacts/' + row.id + '.blob');
      if (original.bytes !== row.bytes || original.sha256 !== row.sha256)
        throw Error('Snapshot registered file digest does not match');
      if (row.preview_bytes) {
        const preview = file('.data/artifacts/' + row.id + '.png');
        if (preview.bytes !== row.preview_bytes || preview.sha256 !== row.preview_sha256)
          throw Error('Snapshot file preview does not match');
      }
    }
  if (hasTable(db, 'app_appearance_images'))
    for (const row of db
      .prepare(
        'SELECT id FROM app_appearance_images' +
          (hasDeleted
            ? ' WHERE NOT EXISTS(SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=app_appearance_images.agent_id)'
            : ''),
      )
      .all() as { id: string }[])
      for (const variant of ['original', 'avatar'])
        file('.data/appearance-images/' + row.id + '-' + variant + '.png');
  if (hasTable(db, 'app_voice_jobs'))
    for (const row of db
      .prepare(
        "SELECT id,bytes,sha256 FROM app_voice_jobs j WHERE (status IN ('queued','transcribing','failed','interrupted')" +
          (hasTable(db, 'app_voice_messages')
            ? " OR (status!='cancelled' AND EXISTS(SELECT 1 FROM app_voice_messages m WHERE m.voice_id=j.id)))"
            : ')') +
          (hasDeleted
            ? ' AND NOT EXISTS(SELECT 1 FROM app_deleted_minions d WHERE d.agent_id=j.agent_id)'
            : ''),
      )
      .all() as { id: string; bytes: number; sha256: string }[]) {
      const recording = file('.data/voice/' + row.id + '.wav');
      if (recording.bytes !== row.bytes || recording.sha256 !== row.sha256)
        throw Error('Snapshot retained recording does not match');
    }
  if (hasTable(db, 'app_environment_entries')) {
    const saved = db
      .prepare(
        "SELECT id,agent_id,name,revision,sealed FROM app_environment_entries WHERE status='saved'",
      )
      .all() as { id: string; agent_id: string; name: string; revision: number; sealed: Buffer }[];
    const custody =
      saved.length > 0 ||
      (hasTable(db, 'app_environment_receipts') &&
        !!db.prepare('SELECT 1 FROM app_environment_receipts LIMIT 1').get());
    if (custody) {
      const keyEntry = file('.data/environment-key');
      if (
        entries.get('.data/environment-key')?.kind !== 'file' ||
        keyEntry.bytes !== 32 ||
        keyEntry.links !== 1 ||
        keyEntry.mode & 0o077
      )
        throw Error('Snapshot protected-key custody is invalid');
      const key = readPrivate(path.join(payload, keyEntry.path), 32);
      try {
        for (const entry of saved) {
          if (!Buffer.isBuffer(entry.sealed) || entry.sealed.length < 29) throw Error();
          const cipher = crypto.createDecipheriv('aes-256-gcm', key, entry.sealed.subarray(0, 12));
          cipher.setAAD(
            Buffer.from(
              `${manifest.installationId}:${entry.agent_id}:${entry.id}:${entry.name}:${entry.revision}`,
            ),
          );
          cipher.setAuthTag(entry.sealed.subarray(12, 28));
          const value = Buffer.concat([cipher.update(entry.sealed.subarray(28)), cipher.final()]);
          value.fill(0);
        }
      } catch {
        throw Error('Snapshot protected key does not match its encrypted values');
      } finally {
        key.fill(0);
      }
    }
  }
}
/** Only app-owned native pointer columns relocate; original Pi/session/vault bytes are never rewritten. */
export function relocateNativePointers(
  db: Database.Database,
  manifest: Pick<SnapshotManifest, 'sourceRoot' | 'sourcePhysicalRoot'>,
  target: string,
) {
  const changes: { table: string; column: string; count: number }[] = [];
  for (const [table, columns] of [
    ['app_threads', ['session_path']],
    ['app_context_heads', ['path']],
    ['app_native_attempts', ['attempt_path', 'snapshot_path']],
  ] as const) {
    if (!hasTable(db, table)) continue;
    for (const column of columns) {
      const rows = db
        .prepare(
          `SELECT rowid AS n,${quote(column)} AS value FROM ${quote(table)} WHERE ${quote(column)} IS NOT NULL AND ${quote(column)} != ''`,
        )
        .all() as { n: number; value: string }[];
      const update = db.prepare(`UPDATE ${quote(table)} SET ${quote(column)}=? WHERE rowid=?`);
      for (const row of rows)
        update.run(path.join(target, internalPath(manifest, row.value)), row.n);
      changes.push({ table, column, count: rows.length });
    }
  }
  return changes;
}
