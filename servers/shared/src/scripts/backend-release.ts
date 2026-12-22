import fs from 'node:fs';
import { workerModule } from '../runtime/worker-module.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { superviseService } from '../operations/service-supervisor.js';
import {
  createBackendRelease,
  verifyBackendRelease,
  BackendReleaseFailure,
} from '../operations/backend-release.js';
import {
  prepareBackendSwitch,
  applyBackendSwitch,
  cancelBackendSwitch,
  backendSelectionStatus,
} from '../operations/backend-switch.js';
import { selectedLaunch } from '../operations/backend-selection.js';
import { manageBackendDevices } from '../operations/backend-devices.js';
import { backendLaunchEnvironment } from '../operations/backend-launch-profile.js';

const parsePort = (value = '3210') => {
  if (!/^\d{1,5}$/u.test(value) || Number(value) > 65535)
    throw new BackendReleaseFailure('arguments');
  return Number(value);
};
const intake = (value = 'false') => {
  if (!['true', 'false'].includes(value)) throw new BackendReleaseFailure('arguments');
  return value === 'true';
};
export async function backendPackageCommand(args: string[], signal?: AbortSignal) {
  const [operation, source, revision, output, ...extra] = args;
  if (
    ['devices', 'open-pairing', 'close-pairing', 'pairing-window'].includes(operation) &&
    source &&
    args.length === 2
  )
    return manageBackendDevices(
      source,
      operation as 'devices' | 'open-pairing' | 'close-pairing' | 'pairing-window',
      undefined,
      signal,
    );
  if (
    (operation === 'approve' || operation === 'revoke') &&
    source &&
    revision &&
    args.length === 3
  )
    return manageBackendDevices(source, operation, revision, signal);
  if (
    ['build', 'build-source'].includes(operation) &&
    source &&
    revision &&
    output &&
    !extra.length
  )
    return {
      operation,
      ...(await createBackendRelease({
        repo: source,
        ref: revision,
        output,
        compile: operation !== 'build-source',
        signal,
      })),
    };
  if (operation === 'verify' && source && args.length === 2)
    return { operation, ...(await verifyBackendRelease(source, signal)).summary };
  if (operation === 'review' && source && revision && output && args.length <= 6)
    return {
      operation,
      ...(await prepareBackendSwitch({
        root: source,
        candidate: revision,
        installRoot: output,
        port: parsePort(args[4]),
        sourceIntake: intake(args[5]),
        signal,
      })),
    };
  if (operation === 'select' && args.length === 4)
    return {
      operation,
      ...(await applyBackendSwitch({
        root: source,
        reviewId: revision,
        reviewSha256: output,
        signal,
      })),
    };
  if (operation === 'cancel-switch' && args.length === 4)
    return {
      operation,
      ...(await cancelBackendSwitch({ root: source, reviewId: revision, reviewSha256: output })),
    };
  if (operation === 'status' && source && args.length === 2)
    return { operation, ...backendSelectionStatus(source) };
  throw new BackendReleaseFailure('arguments');
}
if (
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
) {
  let args = process.argv.slice(2),
    profileFile: string | undefined,
    sharedTelegram = false;
  const controller = new AbortController(),
    abort = () => controller.abort();
  try {
    if (args[0] === 'run-installed') {
      if ((args.length !== 3 && args.length !== 4) || (args[3] && args[3] !== 'shared-telegram'))
        throw new BackendReleaseFailure('arguments');
      profileFile = path.resolve(args[2]);
      sharedTelegram = args[3] === 'shared-telegram';
      args = ['run-selected', args[1]];
    }
    if (args[0] === 'run-selected') {
      if (args.length !== 2) throw new BackendReleaseFailure('arguments');
      const selected = selectedLaunch(path.resolve(args[1]));
      args = [
        'run',
        selected.candidate.root,
        args[1],
        selected.launch.installRoot,
        String(selected.launch.port),
        String(selected.launch.sourceIntake),
      ];
    }
    if (args[0] === 'run') {
      const [_, code, root, installRoot, port = '3210', watch = 'false', ...extra] = args;
      if (!code || !root || !installRoot || extra.length)
        throw new BackendReleaseFailure('arguments');
      parsePort(port);
      intake(watch);
      const environment = backendLaunchEnvironment({
        root,
        port,
        watch,
        profileFile,
        sharedTelegram,
      });
      process.exitCode = await superviseService(
        workerModule('./backend-release-worker.ts', import.meta.url),
        [path.resolve(code), path.resolve(root), path.resolve(installRoot), port, watch],
        environment,
        parsePort(port),
      );
    } else {
      process.once('SIGINT', abort);
      process.once('SIGTERM', abort);
      console.log(JSON.stringify(await backendPackageCommand(args, controller.signal)));
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        error: error instanceof BackendReleaseFailure ? error.stage : 'backend-package-failed',
        message:
          'No state database was replaced. Use build REPO COMMIT NEW_OUTPUT | verify PACKAGE | review ROOT PACKAGE INSTALL_ROOT [PORT] [true|false source intake] | select ROOT REVIEW_ID SHA256 | cancel-switch ROOT REVIEW_ID SHA256 | status ROOT | devices ROOT | open-pairing ROOT | close-pairing ROOT | pairing-window ROOT | approve ROOT CODE | revoke ROOT DEVICE_ID | run-selected ROOT | run-installed ROOT PRIVATE_HOST_ENV [shared-telegram] | run PACKAGE ROOT INSTALL_ROOT [PORT] [true|false source intake].',
      }),
    );
    process.exitCode = controller.signal.aborted ? 130 : 1;
  } finally {
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
  }
}
