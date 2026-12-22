import fs from 'node:fs';
import path from 'node:path';

const markerName = 'fixture.json';
function directory(target) {
  if (!fs.existsSync(target)) fs.mkdirSync(target, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(target);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw Error('Fixture directories must be private ordinary directories.');
  fs.chmodSync(target, 0o700);
}
function marker(container) {
  const file = path.join(container, markerName);
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 2048)
    throw Error('Invalid fixture marker.');
  const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (
    value.kind !== 'furby-offline-fixture-v1' ||
    value.container !== container ||
    (value.installationId !== null && !/^[a-f0-9-]{36}$/.test(value.installationId))
  )
    throw Error('Fixture identity does not match this directory.');
  return value;
}
export function prepareFixtureRoot(raw) {
  const requested = path.resolve(raw);
  if (fs.existsSync(requested)) {
    if (fs.lstatSync(requested).isSymbolicLink())
      throw Error('Fixture root must not be a symlink.');
    if (!fs.existsSync(path.join(requested, markerName)) && fs.readdirSync(requested).length)
      throw Error('Refusing existing non-fixture data. Choose a new empty fixture directory.');
  }
  directory(requested);
  const container = fs.realpathSync(requested),
    file = path.join(container, markerName);
  if (!fs.existsSync(file))
    fs.writeFileSync(
      file,
      JSON.stringify({ kind: 'furby-offline-fixture-v1', container, installationId: null }) + '\n',
      { mode: 0o600, flag: 'wx' },
    );
  marker(container);
  const state = path.join(container, 'state'),
    home = path.join(container, 'home'),
    agent = path.join(home, '.pi', 'agent');
  for (const dir of [state, home, path.join(home, '.pi'), agent]) directory(dir);
  const env = path.join(state, '.env');
  if (!fs.existsSync(env))
    fs.writeFileSync(env, '# Offline fixture state; never import real configuration.\n', {
      mode: 0o600,
      flag: 'wx',
    });
  if (fs.lstatSync(env).isSymbolicLink())
    throw Error('Fixture configuration must not be a symlink.');
  return { container, state, home, agent };
}
export function assertFixtureRoot(state) {
  const container = process.env.FURBY_FIXTURE_CONTAINER;
  if (!container || process.env.FURBY_OFFLINE_FIXTURE !== '1')
    throw Error('Use the isolated fixture launcher.');
  const expected = {
    container,
    state: path.join(container, 'state'),
    home: path.join(container, 'home'),
    agent: path.join(container, 'home', '.pi', 'agent'),
  };
  marker(container);
  for (const value of [
    container,
    expected.state,
    expected.home,
    path.dirname(expected.agent),
    expected.agent,
  ]) {
    const stat = fs.lstatSync(value);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync(value) !== value)
      throw Error('Fixture directories changed.');
  }
  if (
    path.resolve(state) !== expected.state ||
    process.env.HOME !== expected.home ||
    process.env.PI_AGENT_DIR !== expected.agent ||
    process.env.PI_AUTH_PATH !== path.join(expected.agent, 'auth.json')
  )
    throw Error('Fixture home/auth isolation is not active.');
  return expected;
}
export function bindFixtureInstallation(state, installationId) {
  const { container } = assertFixtureRoot(state),
    file = path.join(container, markerName),
    value = marker(container);
  if (value.installationId !== null && value.installationId !== installationId)
    throw Error('Fixture installation changed. Choose a new fixture root.');
  if (value.installationId === null) {
    const staged = file + '.next';
    fs.writeFileSync(staged, JSON.stringify({ ...value, installationId }) + '\n', {
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(staged, file);
  }
}
