/** Platform policy for native server packages. Windows remains a deferred port. */
export const serverPackagePlatforms = ['darwin', 'linux'] as const;
export const serverPackageArchitectures = ['arm64', 'x64'] as const;
export type HostRuntime = { platform: string; arch: string; node: string; nodeAbi: string };
export type PackageHost = Pick<HostRuntime, 'platform' | 'arch' | 'nodeAbi'>;

export function hostRuntime(): HostRuntime {
  return {
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
    nodeAbi: process.versions.modules,
  };
}

/** A manifest describes its actual native build; it never permits a foreign ABI. */
export function requirePackageHost(manifest?: PackageHost, actual: HostRuntime = hostRuntime()) {
  const version = /^(\d+)\.(\d+)\.(\d+)$/u.exec(actual.node);
  const supportedNode =
    !!version &&
    (Number(version[1]) > 22 ||
      (Number(version[1]) === 22 &&
        (Number(version[2]) > 22 || (Number(version[2]) === 22 && Number(version[3]) >= 3))));
  if (
    !serverPackagePlatforms.some((p) => p === actual.platform) ||
    !serverPackageArchitectures.some((a) => a === actual.arch) ||
    !supportedNode ||
    (manifest &&
      (manifest.platform !== actual.platform ||
        manifest.arch !== actual.arch ||
        manifest.nodeAbi !== actual.nodeAbi))
  )
    throw Error(
      'This backend package requires its compatible supported Node/platform/architecture/ABI',
    );
  return actual;
}

/** Descriptor-relative private-file workers are supported only on native POSIX hosts. */
export function nativeFileWorker(actual: Pick<HostRuntime, 'platform'> = hostRuntime()) {
  if (!serverPackagePlatforms.some((p) => p === actual.platform))
    throw Error('Native private-file operations are not supported on this host');
  return {
    executable: '/usr/bin/python3',
    environment: { PATH: '/usr/bin:/bin', LANG: 'en_US.UTF-8' },
  };
}
