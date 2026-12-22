import { config } from '../config/env.js';
import { startAppServer } from '../app/server.js';
import { AppStore } from '../app/store.js';
import { FIXTURE_MODEL } from '../app/offline-fixture.js';
import { acquireProcessLock } from '../operations/process-lock.js';
import { assertFixtureRoot, bindFixtureInstallation } from '../../scripts/fixture-root.mjs';

// Static imports initialize the trusted TS/native dependencies, not native Pi sessions.
await import('../../scripts/fixture-effects-guard.mjs');
assertFixtureRoot(config.rootDir);
const action = process.argv[2];
if (action) {
  if (!['--approve', '--open-pairing', '--close-pairing', '--pairing-window'].includes(action))
    throw Error('Use a pairing action.');
  const store = new AppStore(config.rootDir, FIXTURE_MODEL, { installRoot: config.rootDir });
  try {
    bindFixtureInstallation(config.rootDir, store.installationId);
    if (action === '--approve') {
      store.approve(process.argv[3] ?? '');
      console.log('[offline-fixture] Fixture phone approved. No live authority was granted.');
    } else if (action === '--open-pairing') console.log(JSON.stringify(store.openPairingWindow()));
    else if (action === '--close-pairing') {
      const window = store.pairingWindow();
      if (window.windowId) store.closePairingWindow(window.windowId);
      console.log('Pairing closed.');
    } else console.log(JSON.stringify(store.pairingWindow()));
  } finally {
    store.close();
  }
} else {
  const release = acquireProcessLock(config.rootDir);
  process.once('exit', release);
  const app = await startAppServer({
    root: config.rootDir,
    host: '127.0.0.1',
    port: config.appPort,
    offlineFixture: true,
    watchIntakeEnabled: false,
  });
  console.log(
    JSON.stringify({
      event: 'offline-fixture.ready',
      origin: `http://127.0.0.1:${app.port}`,
      installationId: app.store.installationId,
      executionMode: 'fixture',
    }),
  );
  console.log(
    '[offline-fixture] NO LLM, provider credentials, tools, external services or notifications. Use only synthetic test content. Ctrl-C stops this fixture.',
  );
  let stopping = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const)
    process.on(signal, async () => {
      if (stopping) return;
      stopping = true;
      await app.stop();
      release();
    });
}
