// The one-click home start: what it decides to do, and what it starts the hub with.
import { strict as assert } from 'node:assert';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { isWorkspaceHub } from '../dev/hub-processes.mjs';
import {
  BUILD_ARGS,
  hubLaunch,
  pairingCode,
  parseArgs,
  posUrl,
  readHealth,
  screenUrl,
  shortcutScript,
  stepsFor,
} from './start.mjs';

const root = 'C:\\Dev\\cassidys-pos';

test('a hub that is on and serves the screens is left running: fresh screens, a code, the browser', () => {
  assert.deepEqual(stepsFor({ hub: true, screens: true }), ['build', 'pair', 'open']);
});

test('a developer hub (no screens) is stopped and replaced by one that serves them', () => {
  assert.deepEqual(stepsFor({ hub: true, screens: false }), [
    'stop-old-hub',
    'database',
    'build',
    'migrate',
    'start-hub',
    'wait',
    'pair',
    'open',
  ]);
});

test('with nothing running it starts everything, in order, and stops nothing', () => {
  assert.deepEqual(stepsFor({ hub: false, screens: false }), [
    'database',
    'build',
    'migrate',
    'start-hub',
    'wait',
    'pair',
    'open',
  ]);
});

test('--no-open leaves the browser shut (a second run from a script)', () => {
  assert.deepEqual(stepsFor({ hub: true, screens: true }, { open: false }), ['build']);
  const quiet = stepsFor({ hub: false, screens: false }, { open: false });
  assert.equal(quiet.includes('open'), false);
  // No browser, so no pairing code is made for nobody.
  assert.equal(quiet.includes('pair'), false);
});

test('the hub is started as the shop runs it: one program that serves the screens', () => {
  const launch = hubLaunch(root, 4000, { PATH: 'x', APPS_ROOT: 'elsewhere', PORT: '9' });
  assert.equal(launch.cwd, join(root, 'apps', 'api'));
  // The screens come from this folder's builds, on the port the launcher will open.
  assert.equal(launch.env.APPS_ROOT, root);
  assert.equal(launch.env.PORT, '4000');
  assert.equal(launch.env.PATH, 'x');
  // The settings file is read by Node itself; the launcher never opens it.
  assert.ok(launch.args.includes('--env-file-if-exists=../../.env'));
  assert.deepEqual(launch.args.slice(-3), [
    '--import',
    'tsx',
    join(root, 'apps', 'api', 'src', 'server.ts'),
  ]);
});

test('the hub it starts is one the Stop shortcut (hub-processes --stop) can find', () => {
  const launch = hubLaunch(root, 4000, {});
  const CommandLine = ['"C:\\Program Files\\nodejs\\node.exe"', ...launch.args].join(' ');
  assert.equal(isWorkspaceHub({ Name: 'node.exe', CommandLine }, root), true);
});

test('the address to open is the hub itself, at the POS', () => {
  assert.equal(posUrl(4000), 'http://localhost:4000/pos/');
  assert.equal(posUrl(4010), 'http://localhost:4010/pos/');
});

test('the pairing code rides after the #, which a browser never sends to a server', () => {
  assert.equal(posUrl(4000, '123456'), 'http://localhost:4000/pos/#pair=123456');
  assert.equal(new URL(posUrl(4000, '123456')).search, '');
});

test('the other screens open the same way, each at its own address', () => {
  assert.equal(screenUrl(4000, 'kds', '123456'), 'http://localhost:4000/kds/#pair=123456');
  assert.equal(screenUrl(4000, 'admin'), 'http://localhost:4000/admin/');
  assert.equal(screenUrl(4000, 'driver', '000001'), 'http://localhost:4000/driver/#pair=000001');
});

test('the code is read from what hub:pair prints, and only a six-digit one', () => {
  const printed =
    '\n> cassidys-pos@0.0.1 hub:pair\n> tsx src/cli.ts pair\n\nPairing code 042917 (valid 10 minutes). On the new terminal: POST /v1/devices/register { pairingCode, name }.\n';
  assert.equal(pairingCode(printed), '042917');
  assert.equal(pairingCode('No location with slug loc_main; run db:seed'), undefined);
  assert.equal(pairingCode('Pairing code 1234567 (valid'), undefined);
  assert.equal(pairingCode(undefined), undefined);
});

test('the desktop shortcut starts the launcher minimized from this folder', () => {
  const script = shortcutScript("C:\\Dev\\o'brien pos");
  assert.ok(script.includes("GetFolderPath('Desktop')"));
  assert.ok(script.includes("'Cassidy''s POS.lnk'"));
  // A quote in the folder name cannot end the PowerShell string.
  assert.ok(script.includes("TargetPath = 'C:\\Dev\\o''brien pos\\Start-Cassidys-POS.cmd'"));
  assert.ok(script.includes('WindowStyle = 7'));
});

test('only our own hub with its database up counts as on', () => {
  const ok = { status: 'ok', service: 'cassidys-hub-api', checks: { database: 'ok' } };
  assert.deepEqual(readHealth(JSON.stringify(ok)), { hub: true, database: true });
  assert.deepEqual(readHealth(JSON.stringify({ ...ok, checks: { database: 'down' } })), {
    hub: true,
    database: false,
  });
  // Something else on the port, or not an answer at all.
  assert.deepEqual(readHealth(JSON.stringify({ status: 'ok', service: 'other' })), {
    hub: false,
    database: false,
  });
  assert.deepEqual(readHealth('<html>'), { hub: false, database: false });
  assert.deepEqual(readHealth(undefined), { hub: false, database: false });
});

test('arguments: a port, --stop, --no-open; anything else is refused', () => {
  assert.deepEqual(parseArgs([]), {
    port: 4000,
    stop: false,
    open: true,
    shortcut: false,
    screen: 'pos',
  });
  assert.equal(parseArgs(['--screen', 'kds']).screen, 'kds');
  assert.throws(() => parseArgs(['--screen', 'ordering']), /screen/);
  assert.throws(() => parseArgs(['--screen']), /screen/);
  assert.equal(parseArgs(['--shortcut']).shortcut, true);
  assert.deepEqual(parseArgs(['--port', '4010', '--no-open']), {
    port: 4010,
    stop: false,
    open: false,
    shortcut: false,
    screen: 'pos',
  });
  assert.equal(parseArgs(['--stop']).stop, true);
  assert.throws(() => parseArgs(['--port', 'abc']), /port/);
  assert.throws(() => parseArgs(['--port', '80']), /port/);
  assert.throws(() => parseArgs(['--reset']), /usage/);
});

test('it builds exactly the four screens the hub serves', () => {
  const filters = BUILD_ARGS.filter((a) => a.startsWith('--filter=')).map((a) => a.slice(9));
  assert.deepEqual(filters, [
    '@cassidys/app-pos',
    '@cassidys/app-kds',
    '@cassidys/app-admin',
    '@cassidys/app-driver',
  ]);
});

test('the launcher never resets the database and never reads the settings file', () => {
  const source = readFileSync(fileURLToPath(new URL('./start.mjs', import.meta.url)), 'utf8');
  assert.equal(/db:reset/.test(source), false);
  assert.equal(/readFileSync\([^)]*\.env/.test(source), false);
});
