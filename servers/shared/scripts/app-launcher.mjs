import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

export const source = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspace = path.resolve(source, '../..');
export const repository =
  fs.existsSync(path.join(workspace, 'servers/shared/package.json')) &&
  fs.realpathSync(path.join(workspace, 'servers/shared')) === fs.realpathSync(source)
    ? workspace
    : source;
/** Consolidated checkouts keep downloaded tools at repo root; retain the older server-local fallback. */
export function developmentNodePaths(platform = process.platform, arch = process.arch) {
  const folder = 'node-v22.23.4-' + platform + '-' + arch;
  return [
    ...new Set(
      [repository, source].map((root) =>
        path.join(root, '.data', 'toolchains', folder, 'bin', 'node'),
      ),
    ),
  ];
}
/** All app launches share the same isolated environment and supported Node selection. */
export function supportedNode() {
  const [major, minor, patch] = process.versions.node.split('.').map(Number),
    bundled = developmentNodePaths().find((file) => fs.existsSync(file));
  const runtime =
    major > 22 || (major === 22 && (minor > 22 || (minor === 22 && patch >= 3)))
      ? process.execPath
      : bundled;
  if (!runtime || !fs.existsSync(runtime))
    throw Error('Use Node >=22.22.3 (pinned development version: 22.23.4).');
  return runtime;
}
export function launchApp({ root, port = '3210', args = [], watchIntake }) {
  const base = Object.fromEntries(
      ['PATH', 'HOME', 'TMPDIR', 'TERM', 'LANG']
        .filter((key) => process.env[key])
        .map((key) => [key, process.env[key]]),
    ),
    runtime = supportedNode();
  const child = spawn(
    runtime,
    [
      ...(fs.existsSync(path.join(source, 'src/index.js'))
        ? ['src/index.js']
        : ['--import', 'tsx/esm', 'src/index.ts']),
      ...args,
    ],
    {
      cwd: source,
      stdio: 'inherit',
      env: {
        ...base,
        FURBY_ROOT_DIR: root,
        FURBY_INSTANCE: 'development',
        FURBY_APP_ENABLED: 'true',
        FURBY_TELEGRAM_ENABLED: 'false',
        FURBY_APP_HOST: '127.0.0.1',
        FURBY_APP_PORT: String(port),
        FURBY_A2A_ENABLED: 'false',
        FURBY_FIELDY_ENABLED: 'false',
        ...(watchIntake === undefined
          ? {}
          : { FURBY_APP_GMAIL_WATCH_ENABLED: String(watchIntake) }),
      },
    },
  );
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => child.kill(signal));
  child.on('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.on('exit', (code) => {
    process.exitCode = code ?? 1;
  });
  return child;
}
