import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { backendSelectionSchema, type BackendSelection } from './backend-switch-contracts.js';
import { readPrivate, sha256 } from './app-snapshot-files.js';
import type { BackendRelease } from './backend-release-contracts.js';

export const backendSelectionPath = (root: string) =>
  path.join(root, '.data/backend-selection.json');
export function readBackendSelection(root: string) {
  const file = backendSelectionPath(root);
  try {
    fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw Error('Backend selection could not be inspected');
  }
  const bytes = readPrivate(file, 65536);
  return {
    selection: backendSelectionSchema.parse(JSON.parse(bytes.toString('utf8'))),
    sha256: sha256(bytes),
  };
}
export function assertSelectedCode(root: string, codeRoot: string, installationId?: string) {
  const saved = readBackendSelection(root)?.selection;
  if (!saved) return;
  if (
    saved.physicalRoot !== fs.realpathSync(root) ||
    (installationId && saved.installationId !== installationId) ||
    saved.candidate.physicalRoot !== fs.realpathSync(codeRoot)
  )
    throw Error(
      'Use the reviewed backend selection for this installation; a recovered root needs a fresh code review',
    );
}
export const appModuleCodeRoot = (moduleUrl: string) =>
  path.resolve(path.dirname(fileURLToPath(moduleUrl)), '../..');
export function assertSelectedLaunch(
  root: string,
  codeRoot: string,
  manifest: BackendRelease,
  digest: string,
  installRoot: string,
  port: number,
  sourceIntake: boolean,
) {
  const saved = readBackendSelection(root)?.selection;
  if (!saved) return null;
  assertSelectedCode(root, codeRoot);
  if (
    saved.candidate.releaseId !== manifest.id ||
    saved.candidate.sourceCommit !== manifest.sourceCommit ||
    saved.candidate.manifestSha256 !== digest ||
    saved.launch.installRoot !== fs.realpathSync(installRoot) ||
    saved.launch.port !== port ||
    saved.launch.sourceIntake !== sourceIntake
  )
    throw Error('This launch differs from the reviewed backend selection');
  return saved;
}
export function selectedLaunch(root: string): BackendSelection {
  const saved = readBackendSelection(root)?.selection;
  if (!saved || saved.physicalRoot !== fs.realpathSync(root))
    throw Error('Select a backend for this data root first');
  return saved;
}
