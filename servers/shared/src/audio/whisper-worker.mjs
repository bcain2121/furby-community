import { spawn } from 'node:child_process';

// Fixed local decoder. An independent deadline and IPC disconnect handler also cover parent death.
const [binary, model, input, output] = process.argv.slice(2);
if (!binary || !model || !input || !output || !process.send || !process.connected) process.exit(2);
let stopped = false;
let finished = false;
let hardStop;
const child = spawn(
  binary,
  [
    '-m',
    model,
    '-f',
    input,
    '-otxt',
    '-of',
    output,
    '-nt',
    '-np',
    '--no-gpu',
    '-t',
    '2',
    '-l',
    'en',
  ],
  {
    stdio: ['ignore', 'ignore', 'ignore'],
    env: Object.fromEntries(
      ['PATH', 'TMPDIR', 'LANG']
        .filter((key) => process.env[key])
        .map((key) => [key, process.env[key]]),
    ),
  },
);
function stop() {
  if (finished) return;
  stopped = true;
  child.kill('SIGTERM');
  hardStop ??= setTimeout(() => child.kill('SIGKILL'), 1000);
}
const deadline = setTimeout(stop, 600_000);
process.on('disconnect', stop);
process.on('message', (message) => {
  if (message === 'cancel') stop();
});
process.on('SIGTERM', stop);
process.on('SIGINT', stop);
if (!process.connected) stop();
child.once('error', () => {
  finished = true;
  clearTimeout(deadline);
  clearTimeout(hardStop);
  if (process.connected) process.send({ ok: false }, () => process.exit(1));
  else process.exit(1);
});
child.once('close', (code) => {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  clearTimeout(hardStop);
  if (process.connected)
    process.send({ ok: code === 0 && !stopped }, () =>
      process.exit(code === 0 && !stopped ? 0 : 1),
    );
  else process.exit(1);
});
