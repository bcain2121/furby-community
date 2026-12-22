import path from 'node:path';

/** Optional installation-local native helpers live outside canonical owner state. */
export function browserRuntimePaths(
  root: string,
  home?: string,
  platform: string = process.platform,
) {
  const helper = home ? path.resolve(root, home) : undefined;
  const runtime = helper ? path.join(helper, 'runtime') : path.join(root, '.data/browser-runtime');
  // platformdirs observes XDG_CACHE_HOME on Linux. macOS retains its existing
  // shared engine location; do not replace another app's browser on Linux.
  const cacheHome =
    platform === 'linux'
      ? helper
        ? path.join(helper, 'cache')
        : path.join(root, '.data/browser-engine')
      : undefined;
  return {
    runtime,
    python: path.join(runtime, 'bin/python'),
    cacheHome,
    engineShared: cacheHome === undefined,
  };
}
export function browserWorkerEnvironment(
  paths: ReturnType<typeof browserRuntimePaths>,
  isolatedHome?: string,
) {
  return {
    PATH: '/usr/bin:/bin',
    HOME: isolatedHome ?? process.env.HOME ?? '',
    LANG: 'en_US.UTF-8',
    ...(paths.cacheHome ? { XDG_CACHE_HOME: paths.cacheHome } : {}),
  };
}
