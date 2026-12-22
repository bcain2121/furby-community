import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import Database from 'better-sqlite3';
import { directory } from './app-snapshot-files.js';
import { selectedLaunch, assertSelectedLaunch } from './backend-selection.js';
import { verifyBackendRelease } from './backend-release.js';
import { inspectBackendState } from './backend-state-compatibility.js';

/** Local owner console only. Use the selected code's store, never start another gateway. */
export async function manageBackendDevices(
  rootValue: string,
  action: 'devices' | 'approve' | 'revoke' | 'open-pairing' | 'close-pairing' | 'pairing-window',
  value?: string,
  signal?: AbortSignal,
) {
  if (action === 'approve')
    z.string()
      .regex(/^[a-f\d]{10}$/iu)
      .parse(value);
  else if (action === 'revoke') z.uuid().parse(value);
  else if (
    !['devices', 'open-pairing', 'close-pairing', 'pairing-window'].includes(action) ||
    value !== undefined
  )
    throw Error('Unknown device control');
  const root = directory(rootValue),
    selected = selectedLaunch(root),
    verified = await verifyBackendRelease(selected.candidate.root, signal);
  const binding = assertSelectedLaunch(
    root,
    selected.candidate.root,
    verified.manifest,
    verified.manifestSha256,
    selected.launch.installRoot,
    selected.launch.port,
    selected.launch.sourceIntake,
  );
  const facts = inspectBackendState(root, verified.manifest);
  if (!binding || facts.installationId !== binding.installationId || signal?.aborted)
    throw Error('Selected installation changed');
  const module = await import(
    pathToFileURL(
      path.join(
        selected.candidate.root,
        verified.manifest.runtime.entryPoint.endsWith('.js')
          ? 'src/app/store.js'
          : 'src/app/store.ts',
      ),
    ).href
  );
  const Store: typeof import('../app/store.js').AppStore = module.AppStore;
  if (typeof Store !== 'function' || signal?.aborted)
    throw Error('Selected package does not support device controls');
  const db = new Database(path.join(root, '.data/furby-assistant.db'), {
    readonly: true,
    fileMustExist: true,
  });
  let model: string;
  try {
    const owners = db.prepare("SELECT model FROM app_agents WHERE role='companion'").all() as {
      model: string;
    }[];
    if (owners.length !== 1 || typeof owners[0].model !== 'string' || !owners[0].model)
      throw Error('Existing Companion is unavailable');
    model = owners[0].model;
  } finally {
    db.close();
  }
  // An existing identity is required; the control never seeds or chooses a model.
  const store = new Store(root, model, { installRoot: selected.launch.installRoot });
  try {
    const current = assertSelectedLaunch(
      root,
      selected.candidate.root,
      verified.manifest,
      verified.manifestSha256,
      selected.launch.installRoot,
      selected.launch.port,
      selected.launch.sourceIntake,
    );
    if (
      store.installationId !== binding.installationId ||
      current?.reviewId !== binding.reviewId ||
      signal?.aborted
    )
      throw Error('Installation changed before control');
    if (['open-pairing', 'close-pairing', 'pairing-window'].includes(action)) {
      if (
        typeof store.pairingWindow !== 'function' ||
        typeof store.openPairingWindow !== 'function' ||
        typeof store.closePairingWindow !== 'function'
      )
        throw Error('Update the selected backend before using pairing windows.');
      let window = action === 'open-pairing' ? store.openPairingWindow() : store.pairingWindow();
      if (action === 'close-pairing' && window.windowId)
        window = store.closePairingWindow(window.windowId);
      return { operation: action, window, started: false };
    }
    if (action === 'approve') {
      const device = store.approve(value!);
      return { operation: action, device: { id: device.id, name: device.name }, started: false };
    }
    if (action === 'revoke') {
      store.revoke(value!);
      return { operation: action, deviceId: value, revoked: true, started: false };
    }
    return { operation: action, devices: store.devices(), started: false };
  } finally {
    store.close();
  }
}
