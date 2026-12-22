import { reportCapacity } from '../operations/native-retention.js';
try {
  if (process.argv.length !== 3) throw Error();
  console.log(JSON.stringify(reportCapacity(process.argv[2]), null, 2));
} catch {
  console.error(
    'Capacity unavailable. Supply one absolute physical installation state root with a readable private database and session tree.',
  );
  process.exitCode = 1;
}
