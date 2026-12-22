import { Bot } from 'grammy';
import { config, validateRuntimeConfig } from '../config/env.js';
import { acquireProcessLock } from '../operations/process-lock.js';
import { startAppServer } from './server.js';
import { AppStore } from './store.js';
import { assertNoRecoveryHold } from '../operations/recovery-hold.js';

assertNoRecoveryHold(config.rootDir);

const shared = config.sharedTelegramEnabled && config.telegramEnabled;
const issues = validateRuntimeConfig(shared ? 'shared' : 'app');
if (issues.length) throw new Error(issues.join('\n'));
const action = process.argv[2];
if (action) {
  const store = new AppStore(config.rootDir, config.defaultModel);
  try {
    if (action === '--approve-local') {
      const code = (await import('node:fs')).readFileSync(0, 'utf8').trim();
      if (!/^[a-f0-9]{10}$/i.test(code)) throw Error('Invalid pairing code');
      store.approve(code);
      console.log('Device approved.');
    } else if (action === '--open-pairing')
      console.log(JSON.stringify(store.openPairingWindow(), null, 2));
    else if (action === '--close-pairing') {
      const window = store.pairingWindow();
      if (window.windowId) store.closePairingWindow(window.windowId);
      console.log('Pairing is closed. Existing approved devices retain access.');
    } else if (action === '--pairing-window')
      console.log(JSON.stringify(store.pairingWindow(), null, 2));
    else if (action === '--devices') console.log(JSON.stringify(store.devices(), null, 2));
    else if (action === '--revoke' && process.argv[3]) {
      store.revoke(process.argv[3]);
      console.log('Device access revoked.');
    } else
      throw Error(
        'Use --open-pairing, --close-pairing, --pairing-window, --approve CODE, --devices or --revoke DEVICE_ID',
      );
  } finally {
    store.close();
  }
  process.exit(0);
}
const release = acquireProcessLock(config.rootDir);
process.once('exit', release);
assertNoRecoveryHold(config.rootDir);
const app = await startAppServer({
  root: config.rootDir,
  host: config.appHost,
  port: config.appPort,
  ...(shared
    ? {
        sharedTelegram: {
          bot: new Bot(config.telegramBotToken),
          ownerTelegramId: config.telegramUserId,
          coalesceMs: config.telegramCoalesceMs,
        },
      }
    : {}),
});
console.log(`[furby-app] ${config.instance} listening at http://${config.appHost}:${app.port}`);
console.log(
  shared
    ? '[furby-app] Shared Telegram uses the canonical app conversation. Legacy jobs, A2A and Fieldy are not started.'
    : '[furby-app] Telegram, A2A and Fieldy polling are disabled. Reviewed app schedules remain active; Gmail watch intake follows its explicit operator setting.',
);
let stopping = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await app.stop();
    release();
  });
