import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectServerDependencies } from '../operations/server-doctor.js';

try {
  if (process.argv.length > 3) throw Error('arguments');
  const result = await inspectServerDependencies(
    fileURLToPath(new URL('../../', import.meta.url)),
    process.argv[2] ? path.resolve(process.argv[2]) : undefined,
  );
  console.log(JSON.stringify(result, null, 2));
  if (!result.core.ready) process.exitCode = 1;
} catch {
  console.error(
    JSON.stringify({
      error: 'server-inventory-unavailable',
      message: 'Use server-doctor with an optional existing data root. No state was initialized.',
    }),
  );
  process.exitCode = 1;
}
