import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { DebugHistory } from '../app/debug-history.js';

/** Offline owner export. Opens the existing DB read-only; never initializes AppStore, dotenv, Pi or a transport. */
export function exportOwnerHistory(
  root: string,
  output: string,
  agentId?: string,
  environment: NodeJS.ProcessEnv = {},
) {
  const absoluteRoot = path.resolve(root);
  const database = path.join(absoluteRoot, '.data', 'furby-assistant.db');
  for (const file of [absoluteRoot, path.dirname(database), database]) {
    const stat = fs.lstatSync(file);
    if (stat.isSymbolicLink()) throw Error('History source must not use symbolic links');
  }
  const target = path.resolve(output);
  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
  if (fs.lstatSync(parent).isSymbolicLink())
    throw Error('Export directory must not be a symbolic link');
  const temporary = path.join(
    parent,
    '.' + path.basename(target) + '.partial-' + crypto.randomUUID(),
  );
  let descriptor: number | undefined;
  let db: Database.Database | undefined;
  try {
    db = new Database(database, { readonly: true, fileMustExist: true });
    const installation = (
      db.prepare('SELECT id FROM app_installation LIMIT 1').get() as { id: string } | undefined
    )?.id;
    if (!installation) throw Error('This database has no app installation');
    const history = new DebugHistory(db, absoluteRoot, installation);
    descriptor = fs.openSync(
      temporary,
      fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | fs.constants.O_NOFOLLOW,
      0o600,
    );
    const hash = crypto.createHash('sha256');
    let bytes = 0;
    let entries = 0;
    const counts = { message: 0, guidance: 0, stop: 0 };
    let withheld = 0;
    let before: string | undefined;
    let first = true;
    const line = (value: unknown) => {
      const data = Buffer.from(JSON.stringify(value) + '\n');
      fs.writeFileSync(descriptor!, data);
      hash.update(data);
      bytes += data.length;
    };
    do {
      const page = history.page({ agentId, before }, environment);
      if (first) {
        line({
          type: 'manifest',
          format: 'furby-owner-history-v1',
          installationId: installation,
          agentId: agentId ?? null,
          exportedAt: new Date().toISOString(),
          order: 'newest-first',
          containsPrivateConversationText: true,
          coverage: page.coverage,
          statusSemantics:
            'Execution/control status observed per page; input source boundary is fixed. Phone-only attempts are exported by the phone.',
          redaction: page.redaction,
        });
        first = false;
      }
      for (const entry of page.entries) {
        line({ type: 'server-input', observedAt: page.observedAt, ...entry });
        entries++;
        counts[entry.kind]++;
        if (entry.textWithheld) withheld++;
      }
      before = page.nextBefore ?? undefined;
    } while (before);
    line({ type: 'complete', entries, byKind: counts, textWithheld: withheld });
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor);
    descriptor = undefined;
    // Link publishes a complete private file without ever overwriting an existing export.
    fs.linkSync(temporary, target);
    fs.unlinkSync(temporary);
    return {
      output: target,
      entries,
      byKind: counts,
      textWithheld: withheld,
      bytes,
      sha256: hash.digest('hex'),
    };
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    db?.close();
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const fields = new Map<string, string>();
    for (let i = 0; i < args.length; i += 2) {
      if (
        !['--root', '--output', '--agent'].includes(args[i]) ||
        !args[i + 1] ||
        fields.has(args[i])
      )
        throw Error('Use --root PATH --output PATH [--agent UUID]');
      fields.set(args[i], args[i + 1]);
    }
    const root = fields.get('--root') ?? path.resolve('.data/development');
    const output =
      fields.get('--output') ??
      path.resolve(
        '.data/diagnostics',
        'owner-history-' + new Date().toISOString().replace(/[:.]/g, '-') + '.jsonl',
      );
    console.log(
      JSON.stringify(exportOwnerHistory(root, output, fields.get('--agent'), process.env)),
    );
  } catch (error) {
    console.error(error instanceof Error ? error.message : 'Owner history export failed');
    process.exitCode = 1;
  }
}
