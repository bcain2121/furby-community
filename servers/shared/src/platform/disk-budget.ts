import fs from 'node:fs';

export const linuxFreeSpaceReserve = 3n * 1024n ** 3n;
export type DiskAllocation = { kind: 'package' | 'data' | 'helpers' | 'temporary'; bytes: bigint };

/** Peak additional bytes, including simultaneous archive/extraction/helper copies. */
export function diskBudget(
  available: bigint,
  allocations: DiskAllocation[],
  reserve = linuxFreeSpaceReserve,
) {
  if (
    available < 0n ||
    reserve < 0n ||
    allocations.length === 0 ||
    allocations.some((a) => a.bytes < 0n)
  )
    throw Error('Invalid staging disk estimate');
  const required = allocations.reduce((n, a) => n + a.bytes, 0n),
    after = available - required;
  return {
    availableBytes: available.toString(),
    requiredBytes: required.toString(),
    reserveBytes: reserve.toString(),
    afterBytes: after.toString(),
    allowed: after >= reserve,
  };
}

/** Read-only and performed before creating staging output on this filesystem. */
export function requireDiskBudget(
  existingParent: string,
  allocations: DiskAllocation[],
  reserve = linuxFreeSpaceReserve,
) {
  const stat = fs.statfsSync(existingParent, { bigint: true });
  const result = diskBudget(stat.bavail * stat.bsize, allocations, reserve);
  if (!result.allowed)
    throw Error('Insufficient free space for staging and the retained free-space reserve');
  return result;
}
