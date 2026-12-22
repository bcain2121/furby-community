import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { AppStore } from '../app/store.js';
import { verifyBackendRelease } from '../operations/backend-release.js';
import { workerNodeArgs } from '../runtime/worker-module.js';

const [source, compiled, countValue = '3', ...extra] = process.argv.slice(2),
  count = Number(countValue);
if (!source || !compiled || extra.length || !Number.isInteger(count) || count < 1 || count > 5)
  throw Error('Use SOURCE_PACKAGE COMPILED_PACKAGE [1..5 samples each].');
const sourceInfo = await verifyBackendRelease(source),
  compiledInfo = await verifyBackendRelease(compiled);
if (
  sourceInfo.manifest.sourceCommit !== compiledInfo.manifest.sourceCommit ||
  sourceInfo.manifest.runtime.entryPoint !== 'src/app/server.ts' ||
  compiledInfo.manifest.runtime.entryPoint !== 'src/app/server.js'
)
  throw Error('Compare source/compiled packages from the same commit.');
const temporary = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'furby-startup-measure-')));
const results: { kind: string; milliseconds: number }[] = [];
try {
  for (let n = 0; n < count; n++)
    for (const [kind, code, manifest] of [
      ['source', source, sourceInfo.manifest],
      ['compiled', compiled, compiledInfo.manifest],
    ] as const) {
      const root = path.join(temporary, `${kind}-${n}`);
      fs.mkdirSync(root, { mode: 0o700 });
      fs.writeFileSync(path.join(root, '.env'), '# Isolated state\n', { mode: 0o600 });
      const store = new AppStore(root, 'fixture/model');
      const installation = store.installationId;
      store.close();
      const worker = path.resolve(
        code,
        'src/scripts/backend-release' +
          (manifest.runtime.entryPoint.endsWith('.js') ? '.js' : '.ts'),
      );
      const startedAt = performance.now();
      const child = spawn(
        process.execPath,
        [...workerNodeArgs(worker), worker, 'run', path.resolve(code), root, root, '0', 'false'],
        {
          cwd: path.resolve(code),
          env: { ...process.env, FURBY_ROOT_DIR: root },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const exited = new Promise<number | null>((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      let output = '';
      child.stderr.resume();
      try {
        const ready = await new Promise<{ port: number; installationId: string }>(
          (resolve, reject) => {
            const timer = setTimeout(
              () => reject(Error('Disposable package startup timed out')),
              45_000,
            );
            child.once('error', (error) => {
              clearTimeout(timer);
              reject(error);
            });
            child.once('close', () => {
              clearTimeout(timer);
              reject(Error('Disposable package exited before readiness'));
            });
            child.stdout.on('data', (chunk) => {
              output += chunk;
              if (output.length > 64 * 1024) {
                clearTimeout(timer);
                reject(Error('Startup output exceeded its bound'));
                return;
              }
              const lines = output.split('\n');
              output = lines.pop()!;
              for (const line of lines) {
                if (!line.startsWith('{')) continue;
                const value = JSON.parse(line);
                if (value.operation === 'backend-started') {
                  clearTimeout(timer);
                  resolve(value);
                }
              }
            });
          },
        );
        if (ready.installationId !== installation) throw Error('Disposable installation changed');
        const response = await fetch('http://127.0.0.1:' + ready.port + '/health', {
          signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) throw Error('Disposable health failed');
        await response.arrayBuffer();
        results.push({ kind, milliseconds: performance.now() - startedAt });
      } finally {
        child.kill('SIGTERM');
        if ((await exited) !== 0) throw Error('Disposable package did not stop cleanly');
      }
    }
  console.log(
    JSON.stringify(
      {
        operation: 'backend-startup-measurement',
        sourceCommit: sourceInfo.manifest.sourceCommit,
        node: process.versions.node,
        conditions:
          'Alternating fresh processes and equally initialized disposable roots; OS disk caches not flushed; includes integrity verification and first HTTP health.',
        samples: results,
      },
      null,
      2,
    ),
  );
} finally {
  fs.rmSync(temporary, { recursive: true, force: true });
}
