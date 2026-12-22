import fs from 'node:fs';
import crypto from 'node:crypto';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { NativeWorkerCompletion } from '../app/native-checkpoints.js';

/** Hash a bounded, stable native file without allocating the entire document in the host. */
export function workerNativeCompletion(manager: SessionManager): NativeWorkerCompletion {
  const file = manager.getSessionFile();
  if (!file) throw Error('Execution host requires an actual native attempt file');
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n || before.size > 64n * 1024n * 1024n)
      throw Error('Execution host native file exceeds its limit');
    const buffer = Buffer.allocUnsafe(64 * 1024),
      hash = crypto.createHash('sha256');
    let offset = 0;
    while (offset < Number(before.size)) {
      const count = fs.readSync(
        fd,
        buffer,
        0,
        Math.min(buffer.length, Number(before.size) - offset),
        offset,
      );
      if (!count) throw Error('Execution host native file changed');
      hash.update(buffer.subarray(0, count));
      offset += count;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    if (
      after.size !== before.size ||
      after.nlink !== before.nlink ||
      after.mtimeNs !== before.mtimeNs ||
      after.ctimeNs !== before.ctimeNs
    )
      throw Error('Execution host native file changed');
    return {
      sessionId: manager.getSessionId(),
      leafId: manager.getLeafId(),
      sha256: hash.digest('hex'),
    };
  } finally {
    fs.closeSync(fd);
  }
}
