import fs from 'node:fs';
import path from 'node:path';

// A closed shell (even an empty process group) doesn't prove that a detached
// descendant finished. Check the entire Linux service leaf, not just the direct
// children. Never inspect command lines, environments, windows or user input.
type Service = { launcher: number; manager: number; worker: number; vnc: number; bridge: number };

export function onlyDesktopProcesses(service: Service, members: string, streaming: boolean,
  parent: (pid: number) => number): boolean {
  const required = new Set(Object.values(service));
  if (required.size !== 5 || [...required].some(pid => !Number.isSafeInteger(pid) || pid <= 0)) return false;
  if (!/^(?:[1-9][0-9]*\n){5,6}$/u.test(members)) return false;
  const actual = members.trimEnd().split('\n').map(Number);
  if (new Set(actual).size !== actual.length || [...required].some(pid => !actual.includes(pid))) return false;
  // Debian websockify forks a single handler for the authorized stream. No
  // extra process is allowed at admission, reconnect or automation release.
  return actual.every(pid => required.has(pid) ||
    (streaming && Number.isSafeInteger(pid) && parent(pid) === service.bridge));
}

function parentOf(pid: number) {
  const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
  return Number(/^PPid:\s*([1-9][0-9]*)$/mu.exec(status)?.[1]);
}

// The manager and launcher predate any work dispatched by this worker.
// Capture their identities once; reparenting must not establish new authority.
export function desktopProcessGuard(vnc: number, bridge: number) {
  const manager = process.ppid;
  const service = { launcher: parentOf(manager), manager, worker: process.pid, vnc, bridge };
  const membership = () => fs.readFileSync('/proc/self/cgroup', 'utf8');
  const initial = membership();
  const group = /^0::(\/[^\n\0]*)\n$/u.exec(initial)?.[1];
  if (!group || group.split('/').some(part => part === '..' || part === '.')) throw Error('Missing desktop process boundary');
  const dir = path.join('/sys/fs/cgroup', group);
  const pin = fs.statSync(dir, { bigint: true });
  if (fs.statfsSync(dir).type !== 0x63677270) throw Error('Missing unified process boundary');
  return (streaming: boolean) => {
    try {
      const current = fs.statSync(dir, { bigint: true });
      if (current.dev !== pin.dev || current.ino !== pin.ino || process.ppid !== manager ||
          parentOf(manager) !== service.launcher || membership() !== initial) return false;
      const leaf = () => /^nr_descendants 0$/mu.test(fs.readFileSync(path.join(dir, 'cgroup.stat'), 'utf8'));
      const read = () => fs.readFileSync(path.join(dir, 'cgroup.procs'), 'utf8');
      return leaf() && onlyDesktopProcesses(service, read(), streaming, parentOf) && leaf();
    } catch { return false; }
  };
}
