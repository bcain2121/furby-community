import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';
import dns from 'node:dns';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';

// Applied after the trusted TypeScript loader has initialized, before the fixture server starts.
// Defense in depth for this deterministic developer process, not an OS security sandbox.
const denied = () => {
  throw Error('Live network and subprocess effects are disabled in the offline fixture.');
};
const lookup = dns.lookup,
  promiseLookup = dns.promises.lookup;
globalThis.fetch = denied;
net.Socket.prototype.connect = denied;
net.connect = denied;
net.createConnection = denied;
tls.connect = denied;
dgram.createSocket = denied;
for (const name of [
  'lookup',
  'lookupService',
  'resolve',
  'resolve4',
  'resolve6',
  'resolveAny',
  'resolveCaa',
  'resolveCname',
  'resolveMx',
  'resolveNaptr',
  'resolveNs',
  'resolvePtr',
  'resolveSoa',
  'resolveSrv',
  'resolveTxt',
  'reverse',
]) {
  if (name in dns) dns[name] = denied;
  if (name in dns.promises) dns.promises[name] = denied;
}
// Node's listener calls lookup even for a numeric address. These literals do not require DNS.
dns.lookup = (host, ...args) =>
  host === '127.0.0.1' || host === '::1' ? lookup(host, ...args) : denied();
dns.promises.lookup = (host, ...args) =>
  host === '127.0.0.1' || host === '::1' ? promiseLookup(host, ...args) : denied();
for (const type of [dns.Resolver, dns.promises.Resolver])
  for (const name of Object.getOwnPropertyNames(type.prototype))
    if (name.startsWith('resolve') || name === 'reverse') type.prototype[name] = denied;
for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'])
  childProcess[name] = denied;
syncBuiltinESMExports();
