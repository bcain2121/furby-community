import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { source, supportedNode } from './app-launcher.mjs';
import { prepareFixtureRoot } from './fixture-root.mjs';

const args = process.argv.slice(2);
let raw = path.join(source, '.data', 'offline-fixture'),
  port = 3211,
  approve,
  windowAction;
for (let n = 0; n < args.length; n++) {
  if (args[n] === '--root' && args[n + 1]) raw = args[++n];
  else if (args[n] === '--port' && /^\d{1,5}$/.test(args[n + 1] ?? '')) port = Number(args[++n]);
  else if (args[n] === '--approve' && /^[a-fA-F0-9]{10}$/.test(args[n + 1] ?? ''))
    approve = args[++n];
  else if (['--open-pairing', '--close-pairing', '--pairing-window'].includes(args[n]))
    windowAction = args[n];
  else if (args[n] === '--help') {
    console.log(
      'Offline fixture: npm run fixture:app -- [--root EMPTY_OR_FIXTURE_DIRECTORY] [--port 3211] [--open-pairing | --close-pairing | --pairing-window | --approve CODE]\nNo models, accounts or live integrations are used. State and a fake home stay under the fixture root.',
    );
    process.exit(0);
  } else
    throw Error(
      'Use --root DIRECTORY, --port PORT or a pairing action (--open-pairing, --close-pairing, --pairing-window, --approve CODE).',
    );
}
if (port < 0 || port > 65535) throw Error('Use a port from 0 through 65535.');
const root = prepareFixtureRoot(raw),
  base = Object.fromEntries(
    ['PATH', 'TMPDIR', 'TERM', 'LANG']
      .filter((key) => process.env[key])
      .map((key) => [key, process.env[key]]),
  );
const child = spawn(
  supportedNode(),
  [
    ...(fs.existsSync(path.join(source, 'src/scripts/offline-fixture.js'))
      ? ['src/scripts/offline-fixture.js']
      : ['--import', 'tsx/esm', 'src/scripts/offline-fixture.ts']),
    ...(approve ? ['--approve', approve] : windowAction ? [windowAction] : []),
  ],
  {
    cwd: source,
    stdio: 'inherit',
    env: {
      ...base,
      HOME: root.home,
      FURBY_FIXTURE_CONTAINER: root.container,
      FURBY_OFFLINE_FIXTURE: '1',
      FURBY_ROOT_DIR: root.state,
      FURBY_INSTANCE: 'development',
      FURBY_APP_ENABLED: 'true',
      FURBY_TELEGRAM_ENABLED: 'false',
      FURBY_A2A_ENABLED: 'false',
      FURBY_FIELDY_ENABLED: 'false',
      FURBY_APP_HOST: '127.0.0.1',
      FURBY_APP_PORT: String(port),
      FURBY_APP_GMAIL_WATCH_ENABLED: 'false',
      PI_AGENT_DIR: root.agent,
      PI_AUTH_PATH: path.join(root.agent, 'auth.json'),
      PI_MODELS_PATH: path.join(root.agent, 'models.json'),
      DEFAULT_MODEL: 'fixture/offline',
      ASSISTANT_NAME: 'Fixture Companion',
      ASSISTANT_OWNER_NAME: 'Fixture Owner',
    },
  },
);
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'])
  process.on(signal, () => {
    stopping = true;
    child.kill(signal);
  });
child.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on('exit', (code) => {
  process.exitCode = stopping ? 0 : (code ?? 1);
});
