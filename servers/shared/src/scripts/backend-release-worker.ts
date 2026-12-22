import fs from 'node:fs';
import { bindServiceControl } from '../operations/service-control-channel.js';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { verifyBackendRelease, BackendReleaseFailure } from '../operations/backend-release.js';
import {
  inspectBackendState,
  assertBackendGeneration,
  readBackendGeneration,
} from '../operations/backend-state-compatibility.js';
import { directory, separate } from '../operations/app-snapshot-files.js';
import { acquireProcessLock } from '../operations/process-lock.js';
import { assertNoRecoveryHold } from '../operations/recovery-hold.js';
import { assertSelectedLaunch } from '../operations/backend-selection.js';
import { boundOwnerDesktop } from '../operations/owner-desktop-binding.js';

let release: (() => void) | undefined,
  app: { port: number; stop: () => Promise<void> } | undefined,
  stopping = false;
const controller = new AbortController();
let stage = 'arguments';
let identity: {
  releaseId?: string;
  sourceCommit?: string;
  manifestSha256?: string;
  selectionRevision?: number | null;
} = {};
async function stop() {
  if (stopping) return;
  stopping = true;
  controller.abort();
  try {
    if (app) await app.stop();
    release?.();
    release = undefined;
  } catch {
    process.exitCode = 1;
    if (process.connected) process.disconnect();
    process.exit(1);
  } finally {
    if (process.connected) process.disconnect();
  }
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void stop());
try {
  const [codeValue, rootValue, installValue, portValue, watchValue, ...extra] =
    process.argv.slice(2);
  if (extra.length || !codeValue || !rootValue || !installValue) throw Error('Arguments');
  const port = z.coerce.number().int().min(0).max(65535).parse(portValue);
  const code = directory(codeValue),
    root = directory(rootValue),
    installRoot = fs.realpathSync(directory(installValue));
  separate(code, root);
  const relative = path.relative(installRoot, fs.realpathSync(root));
  if (
    installRoot === path.parse(installRoot).root ||
    relative === '..' ||
    relative.startsWith('..' + path.sep) ||
    path.isAbsolute(relative)
  )
    throw Error('Select a bounded installation folder containing the data root');
  stage = 'control-channel';
  const control = await bindServiceControl();
  stage = 'package-verification';
  const verified = await verifyBackendRelease(code, controller.signal);
  identity = {
    releaseId: verified.manifest.id,
    sourceCommit: verified.manifest.sourceCommit,
    manifestSha256: verified.manifestSha256,
  };
  if (stopping) throw Error('Stopped before startup');
  stage = 'recovery-hold';
  assertNoRecoveryHold(root);
  stage = 'state-generation';
  assertBackendGeneration(root);
  stage = 'process-ownership';
  release = acquireProcessLock(root);
  process.once('exit', () => release?.());
  stage = 'state-compatibility';
  const state = inspectBackendState(root, verified.manifest);
  stage = 'selected-scope';
  const selection = assertSelectedLaunch(
    root,
    code,
    verified.manifest,
    verified.manifestSha256,
    installRoot,
    port,
    watchValue === 'true',
  );
  identity.selectionRevision = selection?.revision ?? null;
  const ownerBinding = boundOwnerDesktop({
    platform: process.platform, port, selected: selection !== null,
    installationId: state.installationId, manifestSha256: verified.manifestSha256,
    generation: verified.manifest.runtime.stateGeneration,
  }, process.env);
  stage = 'runtime-startup';
  const module = await import(
    pathToFileURL(path.join(code, verified.manifest.runtime.entryPoint)).href
  );
  if (typeof module.startAppServer !== 'function') throw Error('Unsupported entry point');
  let sharedTelegram;
  if (process.env.FURBY_SHARED_TELEGRAM_ENABLED === 'true') {
    const { config, validateRuntimeConfig } = await import('../config/env.js');
    if (validateRuntimeConfig('shared').length)
      throw Error('Shared channel configuration is invalid');
    const { Bot } = await import('grammy');
    sharedTelegram = {
      bot: new Bot(config.telegramBotToken),
      ownerTelegramId: config.telegramUserId,
      coalesceMs: config.telegramCoalesceMs,
    };
  }
  app = await module.startAppServer({
    // Never fall back to the job-linked viewer on a mismatched owner opt-in.
    desktopHost: ownerBinding ?? (process.env.FURBY_OWNER_DESKTOP_BINDING ? undefined : true),
    root,
    host: '127.0.0.1',
    port: port === 0 && control?.rebindPort ? control.rebindPort : port,
    installRoot,
    watchIntakeEnabled: watchValue === 'true',
    ...(sharedTelegram ? { sharedTelegram } : {}),
    ...(control
      ? {
          runtimeControl: {
            ...control.host,
            restart: async (id: string, drain: () => Promise<void>) => {
              let draining = false;
              try {
                await control.host.restart(id, async () => {
                  draining = true;
                  stopping = true;
                  await drain();
                  release?.();
                  release = undefined;
                });
              } catch (error) {
                process.exitCode = 1;
                if (process.connected) process.disconnect();
                if (draining) process.exit(1);
                throw error;
              }
            },
          },
        }
      : {}),
    runtimeBuild: {
      releaseId: verified.manifest.id,
      sourceCommit: verified.manifest.sourceCommit,
      manifestSha256: verified.manifestSha256,
      stateGeneration: verified.manifest.runtime.stateGeneration,
    },
  });
  if (stopping) {
    await app!.stop();
    release?.();
    release = undefined;
    throw Error('Stopped during startup');
  }
  stage = 'control-listening';
  await control?.listening(app!.port);
  console.log(
    JSON.stringify({
      operation: 'backend-started',
      releaseId: verified.manifest.id,
      sourceCommit: verified.manifest.sourceCommit,
      manifestSha256: verified.manifestSha256,
      installationId: state.installationId,
      port: app!.port,
      stateGeneration:
        readBackendGeneration(root)?.minimumReaderGeneration ?? state.stateGeneration,
      selectionRevision: selection?.revision ?? null,
    }),
  );
} catch (error) {
  try {
    await app?.stop();
  } catch {
    /* Never emit configuration or provider errors. */
  }
  release?.();
  console.error(
    JSON.stringify({
      operation: 'backend-start-refused',
      reason: stage,
      ...identity,
      error: error instanceof BackendReleaseFailure ? error.stage : 'backend-start-refused',
      message:
        'No state database was replaced. Inspect package integrity, data compatibility and process ownership.',
    }),
  );
  process.exitCode = 1;
  if (process.connected) process.disconnect();
}
