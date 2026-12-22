import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import {
  createAppSnapshot,
  verifyAppSnapshot,
  restoreAppSnapshot,
  SnapshotFailure,
} from '../operations/app-snapshot.js';
import {
  prepareRecoveryReview,
  activateRecovery,
  cancelRecoveryReview,
  inspectRecoveryState,
} from '../operations/recovery-adoption.js';

function codeInfo() {
  try {
    const cwd = fileURLToPath(new URL('../../', import.meta.url)),
      env = Object.fromEntries(
        ['PATH', 'HOME', 'LANG']
          .filter((key) => process.env[key])
          .map((key) => [key, process.env[key]]),
      );
    const revision = execFileSync('git', ['--no-optional-locks', 'rev-parse', 'HEAD'], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const dirty = !!execFileSync('git', ['--no-optional-locks', 'status', '--porcelain'], {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return { revision, dirty };
  } catch {
    return { revision: null, dirty: null };
  }
}
export async function appStateCommand(args: string[], signal?: AbortSignal) {
  const [action, source, output, ...extra] = args;
  if (action === 'review' && args.length === 5 && ['--current', '--missing'].includes(args[3]))
    return {
      operation: 'review',
      ...(await prepareRecoveryReview({
        root: source,
        bundle: output,
        ...(args[3] === '--current' ? { currentRoot: args[4] } : { missingSource: args[4] }),
        signal,
      })),
    };
  if (['activate', 'cancel-review'].includes(action) && args.length === 4) {
    const input = { root: source, reviewId: output, reviewSha256: args[3], signal };
    return {
      operation: action,
      ...(await (action === 'activate' ? activateRecovery(input) : cancelRecoveryReview(input))),
    };
  }
  if (
    extra.length ||
    !source ||
    !['backup', 'verify', 'restore', 'inspect'].includes(action) ||
    (['backup', 'restore'].includes(action) ? !output : !!output)
  )
    throw new SnapshotFailure('arguments');
  if (action === 'backup')
    return {
      operation: 'backup',
      ...(await createAppSnapshot({ root: source, output, code: codeInfo(), signal })),
    };
  if (action === 'verify')
    return { operation: 'verify', ...(await verifyAppSnapshot(source, signal)).summary };
  if (action === 'restore') {
    const { target: _, ...result } = await restoreAppSnapshot({ bundle: source, output, signal });
    return { operation: 'restore', ...result };
  }
  return { operation: 'inspect', ...inspectRecoveryState(source) };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const controller = new AbortController(),
    stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    console.log(JSON.stringify(await appStateCommand(process.argv.slice(2), controller.signal)));
  } catch (error) {
    console.error(
      JSON.stringify({
        error:
          error instanceof SnapshotFailure ? 'snapshot-' + error.stage : 'snapshot-command-failed',
        message:
          'Recovery startup stays held on failure; an activation commit may need receipt recovery. No existing destination database was replaced. Usage: state:app -- backup SOURCE NEW_BUNDLE | verify BUNDLE | restore BUNDLE NEW_ROOT | inspect ROOT | review HELD_ROOT BUNDLE --current CURRENT_ROOT (or --missing MISSING_ROOT) | activate HELD_ROOT REVIEW_ID REVIEW_SHA256 | cancel-review HELD_ROOT REVIEW_ID REVIEW_SHA256',
      }),
    );
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
  }
}
