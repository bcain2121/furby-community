import { config } from './config/env.js';
import { assertNoRecoveryHold } from './operations/recovery-hold.js';
import { assertRecoveryTransport } from './operations/recovery-runtime.js';
import { assertBackendGeneration } from './operations/backend-state-compatibility.js';
import { assertSelectedCode } from './operations/backend-selection.js';

assertNoRecoveryHold(config.rootDir);
assertBackendGeneration(config.rootDir);
assertSelectedCode(config.rootDir, config.codeRootDir);
assertRecoveryTransport(config.rootDir, config.appEnabled && !config.telegramEnabled);

if (config.sharedTelegramEnabled && (!config.appEnabled || !config.telegramEnabled))
  throw Error('Shared Telegram requires both transports enabled explicitly.');
if (config.appEnabled && config.telegramEnabled && !config.sharedTelegramEnabled)
  throw Error('Combined startup requires explicit FURBY_SHARED_TELEGRAM_ENABLED=true.');

if (config.appEnabled) {
  await import('./app/main.js');
} else if (config.telegramEnabled && !config.appEnabled) {
  await import('./telegram-main.js');
} else {
  throw new Error(
    'Enable the app, Telegram, or the explicitly configured shared app/Telegram mode.',
  );
}
