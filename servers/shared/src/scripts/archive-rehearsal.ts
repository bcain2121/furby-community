import { archiveVolume, checkArchiveRestore } from '../operations/archive-rehearsal.js';
const controller = new AbortController();
for (const name of ['SIGINT', 'SIGTERM'] as const) process.once(name, () => controller.abort());
try {
  const [bundle, held, manifest, uuid] = process.argv.slice(2);
  if (process.argv.length !== 6) throw Error();
  const volume = archiveVolume(bundle, uuid);
  const result = await checkArchiveRestore(bundle, held, manifest, controller.signal);
  if (archiveVolume(bundle, uuid) !== volume) throw Error();
  console.log(JSON.stringify(result));
} catch {
  console.error(
    'Archive rehearsal not verified. Check the mounted filesystem, reviewed manifest, held recovery and lineage. Keep all copies.',
  );
  process.exitCode = controller.signal.aborted ? 130 : 1;
}
