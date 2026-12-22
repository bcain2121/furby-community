import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyNativeRetention, reportNativeRetention } from '../operations/native-retention.js';
import { privateWrite, separate, sha256 } from '../operations/app-snapshot-files.js';

export async function nativeRetentionCommand(args: string[]) {
  if (args.length === 3 && args[0] === 'report') {
    separate(args[1], args[2]);
    const report = reportNativeRetention(args[1]),
      raw = JSON.stringify(report, null, 2) + '\n';
    privateWrite(args[2], raw);
    return {
      operation: 'report',
      inventory: report.inventory,
      candidates: report.items.length,
      logicalBytes: report.logicalBytes,
      allocatedBytes: report.allocatedBytes,
      protected: report.protected,
      reviewSha256: sha256(raw),
      applied: false,
    };
  }
  if (args.length === 5 && args[0] === 'apply')
    return {
      operation: 'apply',
      ...(await applyNativeRetention({
        root: args[1],
        review: args[2],
        reviewSha256: args[3],
        backup: args[4],
      })),
    };
  throw Error('Invalid retention command');
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    console.log(JSON.stringify(await nativeRetentionCommand(process.argv.slice(2))));
  } catch {
    console.error(
      JSON.stringify({
        error: 'native-retention-refused',
        message:
          'No automatic retry. Inspect the exact review and current state. Usage: sessions:app -- report ROOT NEW_PRIVATE_REVIEW | apply ROOT REVIEW REVIEW_SHA256 VERIFIED_BACKUP. Apply requires the server stopped; owner history is retained.',
      }),
    );
    process.exitCode = 1;
  }
}
