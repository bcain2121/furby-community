import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';

process.umask(0o077);
const cmd = process.argv[2];
const fail = message => { console.error(message); process.exit(1); };
if (process.argv.length !== 3 || !['check','health','start','open','approve','close'].includes(cmd)) fail('Use the scripts in README.md.');
const base = path.join(path.dirname(fileURLToPath(import.meta.url)), 'servers/shared');
const data = path.join(base, '.data');
const root = path.join(data, 'development');
const home = path.join(data, 'community-home');
const marker = path.join(data, '.community-v1');
const port = process.env.FURBY_DEV_PORT ?? '3210';
if (!/^\d{4,5}$/.test(port) || Number(port) < 1024 || Number(port) > 65535) fail('Choose a port from 1024 to 65535.');
const url = `http://127.0.0.1:${port}`;
const [major,minor,patch] = process.versions.node.split('.').map(Number);
console.log(`Furby preview | ${process.platform} ${process.arch} | Node ${process.versions.node} | ${url}`);
if (!['linux','darwin'].includes(process.platform) || !['arm64','x64'].includes(process.arch)) fail('No native preview server on this host. See AGENTS.md.');
if (process.getuid() === 0) fail('Use a regular user, not root.');
if (!(major === 24 || (major === 22 && (minor > 22 || (minor === 22 && patch >= 3))))) fail('Use Node 24 LTS or Node 22.22.3+ in the 22.x series.');
try { fs.accessSync('/usr/bin/python3', fs.constants.X_OK); } catch { fail('This preview requires /usr/bin/python3.'); }
if (cmd === 'check' || cmd === 'start') {
  const probe = createServer();
  await new Promise(resolve => {
    probe.once('error', () => fail('Loopback port unavailable. Do not stop other services. Choose a different FURBY_DEV_PORT.'));
    probe.listen(Number(port), '127.0.0.1', () => probe.close(resolve));
  });
  if (cmd === 'check') {
    console.log('Server prerequisites and loopback port OK. Native clients have additional requirements.');
    process.exit(0);
  }
}
if (cmd === 'health') {
  const response = await fetch(`${url}/health`, {redirect:'error', signal:AbortSignal.timeout(4000)}).catch(() => null);
  const h = response?.ok ? await response.json().catch(() => null) : null;
  if (h?.status !== 'ok' || h.protocol !== 1 || h.telegram !== false || h.executionMode) fail('Expected live local app API not found. Check the server terminal and port.');
  console.log('Local Furby API healthy, protocol 1; Telegram disabled. No model call made.');
  process.exit(0);
}
function privatePath(p, directory) {
  const stat = fs.lstatSync(p,{throwIfNoEntry:false});
  if (!stat || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) || stat.uid !== process.getuid() || (stat.mode & 0o077)) fail('Unrecognized or unsafe local state. Stop and use a fresh checkout; do not delete existing data.');
}
if (!fs.existsSync(path.join(base,'node_modules/tsx/package.json'))) fail('Run npm run setup:server first.');
if (cmd === 'start' && !fs.lstatSync(data,{throwIfNoEntry:false})) {
  fs.mkdirSync(data,{mode:0o700});
  for (const p of [root,home]) fs.mkdirSync(p,{mode:0o700});
  fs.writeFileSync(path.join(root,'.env'), '# Local preview. Configure provider access in the paired app.\n', {flag:'wx',mode:0o600});
  fs.writeFileSync(marker, 'community-v1\n', {flag:'wx',mode:0o600});
}
for (const p of [data,root,home]) privatePath(p,true);
for (const p of [marker,path.join(root,'.env')]) privatePath(p,false);
if (fs.readFileSync(marker,'utf8') !== 'community-v1\n') fail('Not a community data directory.');
if (cmd !== 'start') {
  privatePath(path.join(root,'.data'),true);
  privatePath(path.join(root,'.data/furby-assistant.db'),false);
}
const action = {start:[],open:['--open-pairing'],close:['--close-pairing'],approve:['--approve-local']}[cmd];
// Use a private Pi home, not the installing agent's auth, models or skills.
const child = spawn(process.execPath, ['scripts/dev-server.mjs', ...action], {
  cwd:base, stdio:'inherit', env:{PATH:process.env.PATH, HOME:home, LANG:process.env.LANG ?? 'en_US.UTF-8', FURBY_DEV_PORT:port}
});
for (const signal of ['SIGINT','SIGTERM']) process.once(signal, () => child.kill(signal));
child.once('error', () => fail('Unable to launch the local server.'));
child.once('exit', code => { process.exitCode = code ?? 1; });
