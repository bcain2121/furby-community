import fs from 'node:fs';
import path from 'node:path';
import { recoveryOrigin } from './recovery-runtime.js';
import { transferRuntimeOrigin } from './planned-transfer-runtime.js';

export const recoveryHoldPath = (root: string) => path.join(root, '.data', 'recovery-hold.json');
/** A partial or standby restore cannot initialize a runtime or execute saved work. */
export function assertNoRecoveryHold(root: string) {
  const file = recoveryHoldPath(root);
  try {
    fs.lstatSync(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      recoveryOrigin(root);
      transferRuntimeOrigin(root);
      return;
    }
    throw Error('Recovery state could not be inspected');
  }
  throw Error(
    'This recovered installation is held for offline review. No runtime, queued work or delivery was started.',
  );
}
