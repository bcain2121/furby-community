import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { BACKEND_RELEASE_LIMITS } from './backend-release-contracts.js';
export class BackendCompileFailure extends Error {
  constructor(
    readonly reason: 'compiler' | 'output' | 'asset',
    readonly codes: string[] = [],
  ) {
    super('Captured compilation refused');
  }
}

/** Compile only the captured commit with its captured compiler, never checkout files. */
export async function compileBackend(root: string, temporary: string, signal?: AbortSignal) {
  const emitted = path.join(temporary, 'emitted');
  const archivedTime = fs.statSync(path.join(root, 'tsconfig.backend.json')).mtime;
  await new Promise<void>((resolve, reject) =>
    execFile(
      process.execPath,
      [
        path.join(root, 'node_modules/typescript/lib/tsc.js'),
        '-p',
        path.join(root, 'tsconfig.backend.json'),
        '--outDir',
        emitted,
      ],
      {
        cwd: root,
        env: { PATH: '/usr/bin:/bin' },
        timeout: BACKEND_RELEASE_LIMITS.commandMs,
        maxBuffer: 4096,
        signal,
      },
      (error, stdout) =>
        error
          ? reject(
              new BackendCompileFailure(
                'compiler',
                [...new Set(stdout.match(/TS\d{4,5}/gu) ?? [])].slice(0, 8),
              ),
            )
          : resolve(),
    ),
  );
  function merge(source: string, target: string) {
    for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
      const file = path.join(source, entry.name),
        destination = path.join(target, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(destination, { recursive: true, mode: 0o700 });
        merge(file, destination);
      } else if (entry.isFile() && entry.name.endsWith('.js')) {
        fs.copyFileSync(file, destination);
        fs.utimesSync(destination, archivedTime, archivedTime);
      } else if (
        entry.isFile() &&
        entry.name.endsWith('.json') &&
        fs.existsSync(destination) &&
        JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))) ===
          JSON.stringify(JSON.parse(fs.readFileSync(destination, 'utf8')))
      ) {
        /* Keep the unchanged archived runtime asset. */
      } else throw new BackendCompileFailure(entry.name.endsWith('.json') ? 'asset' : 'output');
    }
  }
  merge(emitted, path.join(root, 'src'));
  function removeSource(directory: string) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) removeSource(file);
      else if (entry.isFile() && entry.name.endsWith('.ts')) fs.unlinkSync(file);
    }
  }
  removeSource(path.join(root, 'src'));
}
