import { fileURLToPath } from 'node:url';

/** Preserve relative layout in emitted releases; source development still uses the TS loader. */
export function workerModule(relative: string, from: string): string {
  const target = from.endsWith('.js') ? relative.replace(/\.ts$/u, '.js') : relative;
  return fileURLToPath(new URL(target, from));
}
export function workerNodeArgs(file: string, limits: string[] = []): string[] {
  return [
    ...limits,
    ...(/\.[cm]?ts$/u.test(file) ? ['--import', import.meta.resolve('tsx/esm')] : []),
  ];
}
