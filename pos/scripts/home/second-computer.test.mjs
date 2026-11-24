// The second-computer launcher: which address it gives out, when it reuses the certificate,
// when it refuses a port, what it prints, and which processes --stop may end.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  APPS,
  CERT_DAYS,
  certDecision,
  chooseAddress,
  instructions,
  metaFor,
  opensslArgs,
  opensslCandidates,
  parseArgs,
  portDecision,
  serverLaunch,
  stopTargets,
} from './second-computer.mjs';

const root = 'C:\\Dev\\cassidys-pos';
const wifi = { name: 'Wi-Fi', address: '192.168.1.20', defaultRoute: true, metric: 55 };

test('the address is the default-route adapter, never a virtual, loopback or link-local one', () => {
  const adapters = [
    { name: 'vEthernet (WSL)', address: '172.20.0.1', defaultRoute: true, metric: 1 },
    { name: 'Loopback', address: '127.0.0.1', defaultRoute: true, metric: 1 },
    { name: 'Ethernet 2', address: '169.254.7.7', defaultRoute: true, metric: 1 },
    { name: 'Ethernet', address: '192.168.192.10', defaultRoute: false, metric: 0 },
    { name: 'Ethernet 3', address: '10.8.0.2', virtual: true, defaultRoute: true, metric: 1 },
    { name: 'Ethernet 4', address: '10.9.0.2', up: false, defaultRoute: true, metric: 1 },
    wifi,
  ];
  const chosen = chooseAddress(adapters);
  assert.equal(chosen.address, '192.168.1.20');
  // The ones that could be on the home network are listed; the virtual ones are not.
  assert.deepEqual(
    chosen.candidates.map((c) => c.address),
    ['192.168.192.10', '192.168.1.20'],
  );
});

test('two adapters with a default route: the lower metric wins; none with one: no answer', () => {
  const cable = { name: 'Ethernet', address: '192.168.1.30', defaultRoute: true, metric: 25 };
  assert.equal(chooseAddress([wifi, cable]).address, '192.168.1.30');
  const offRoute = { ...wifi, defaultRoute: false };
  assert.equal(chooseAddress([offRoute]).address, undefined);
  assert.equal(chooseAddress([]).address, undefined);
});

test('an adapter named like a VPN or virtual machine is not used even without a flag', () => {
  const vpn = {
    name: 'Ethernet',
    description: 'Tailscale Tunnel',
    address: '100.64.0.2',
    defaultRoute: true,
  };
  assert.equal(chooseAddress([vpn]).address, undefined);
  assert.equal(chooseAddress([{ ...wifi, address: 'fe80::1' }]).address, undefined);
});

const now = new Date('2026-11-24T10:00:00Z');
const days = (n) => new Date(now.getTime() + n * 24 * 60 * 60 * 1000).toISOString();

test('a certificate is reused only for the same address, with files, and not nearly expired', () => {
  const good = { address: '192.168.1.20', notAfter: days(20) };
  assert.equal(certDecision({ meta: good, address: '192.168.1.20', now }).action, 'reuse');
  assert.equal(certDecision({ meta: undefined, address: '192.168.1.20', now }).action, 'make');
  assert.equal(certDecision({ meta: good, address: '192.168.1.21', now }).action, 'make');
  assert.equal(
    certDecision({ meta: good, address: '192.168.1.20', now, filesPresent: false }).action,
    'make',
  );
  const expired = { address: '192.168.1.20', notAfter: days(-1) };
  assert.equal(certDecision({ meta: expired, address: '192.168.1.20', now }).action, 'make');
  const nearly = { address: '192.168.1.20', notAfter: days(1) };
  assert.equal(certDecision({ meta: nearly, address: '192.168.1.20', now }).action, 'make');
  assert.equal(
    certDecision({ meta: { address: '192.168.1.20', notAfter: 'x' }, address: '192.168.1.20', now })
      .action,
    'make',
  );
});

test('a new certificate is noted as good for 30 days; openssl is asked for the address and localhost', () => {
  assert.equal(CERT_DAYS, 30);
  assert.deepEqual(metaFor('192.168.1.20', now), { address: '192.168.1.20', notAfter: days(30) });
  const args = opensslArgs('192.168.1.20', 'c.pem', 'k.pem');
  assert.ok(args.includes('subjectAltName=IP:192.168.1.20,IP:127.0.0.1,DNS:localhost'));
  assert.equal(args[args.indexOf('-days') + 1], '30');
  assert.equal(args[args.indexOf('-keyout') + 1], 'k.pem');
  assert.equal(args[args.indexOf('-out') + 1], 'c.pem');
});

test('openssl is looked for on the PATH first, then beside git.exe (usr\\bin)', () => {
  const found = opensslCandidates({
    pathDirs: ['C:\\Windows', ''],
    gitExePaths: ['C:\\Program Files\\Git\\cmd\\git.exe'],
    platform: 'win32',
  });
  assert.equal(found[0], 'C:\\Windows\\openssl.exe');
  assert.ok(found.includes('C:\\Program Files\\Git\\usr\\bin\\openssl.exe'));
  assert.ok(found.includes('C:\\Program Files\\Git\\cmd\\openssl.exe'));
  assert.equal(found.includes('\\openssl.exe'), false);
});

test('a port used by something else stops it, naming the port; our own server is kept', () => {
  const free = portDecision({ inUse: {}, own: [] });
  assert.deepEqual(free.busy, []);
  assert.deepEqual(
    free.plan.map((p) => p.action),
    ['start', 'start', 'start', 'start'],
  );
  const mixed = portDecision({
    inUse: { 5173: true, 5174: true, 5177: true },
    own: ['pos', 'driver'],
  });
  assert.deepEqual(mixed.busy, [5174]);
  assert.deepEqual(
    mixed.plan.map((p) => `${p.port}:${p.action}`),
    ['5173:keep', '5174:busy', '5176:start', '5177:keep'],
  );
  assert.deepEqual(
    APPS.map((a) => a.port),
    [5173, 5174, 5176, 5177],
  );
});

test('the exact words for address 192.168.1.20 and code 123456', () => {
  assert.equal(
    instructions('192.168.1.20', '123456'),
    `
The practice POS can now be used from another computer or tablet.

On the other computer (on the same home network), type these addresses:
  POS          https://192.168.1.20:5173/
  Back office  https://192.168.1.20:5174/
  Kitchen      https://192.168.1.20:5176/
  Driver       https://192.168.1.20:5177/

The first time you open each address, the browser warns that the connection is not
private. That is expected: this PC made its own certificate for practice.
  Chrome or Edge: press "Advanced", then "Proceed to 192.168.1.20 (unsafe)".
  Firefox: press "Advanced...", then "Accept the Risk and Continue".
You will see the warning once for each of the four addresses.

To pair the POS by itself, open this address on the other computer:
  https://192.168.1.20:5173/#pair=123456
The code works once and lasts 10 minutes. For another one, run "pnpm hub:pair" in the
project folder (or run this again). The same ending (#pair=<code>) works on the other
three addresses, with a new code for each.

What this opens up: while it runs, anyone on your home network can open these sign-in
screens. They still need a pairing code and a PIN to do anything. Turn it off when you finish.

The four screens keep running after this window is closed.
To turn them off, double-click Stop-Second-Computer.cmd, or run
  node scripts/home/second-computer.mjs --stop
That stops only these four screens. The hub (Start-Cassidys-POS.cmd) keeps running.`,
  );
});

test('without a code it says how to get one, and never prints "undefined"', () => {
  const text = instructions('192.168.1.20', undefined);
  assert.ok(text.includes('No pairing code could be made.'));
  assert.ok(text.includes('https://192.168.1.20:5173/'));
  assert.equal(text.includes('undefined'), false);
  assert.equal(text.includes('#pair=123456'), false);
});

test('arguments: nothing, --dry-run or --stop; anything else is refused', () => {
  assert.deepEqual(parseArgs([]), { stop: false, dryRun: false });
  assert.deepEqual(parseArgs(['--dry-run']), { stop: false, dryRun: true });
  assert.deepEqual(parseArgs(['--stop']), { stop: true, dryRun: false });
  assert.throws(() => parseArgs(['--port', '1']), /usage/);
  assert.throws(() => parseArgs(['--stop', '--dry-run']), /usage/);
});

const vite = (app, extra = '') => ({
  ProcessId: 100 + app.length,
  Name: 'node.exe',
  CommandLine: `"C:\\Program Files\\nodejs\\node.exe" ${root}\\apps\\${app}\\node_modules\\vite\\bin\\vite.js ${extra}`,
});

test('--stop ends only our own servers: https ones from this folder, not a hand-started vite', () => {
  const processes = [
    vite('pos', '--host 0.0.0.0 --strictPort'),
    vite('admin', '--host 0.0.0.0 --strictPort'),
    vite('kds'), // started by hand (no --host)
    { ProcessId: 7, Name: 'node.exe', CommandLine: `node ${root}\\apps\\api\\src\\server.ts` },
    {
      ProcessId: 8,
      Name: 'node.exe',
      CommandLine: 'node C:\\Other\\apps\\pos\\node_modules\\vite\\bin\\vite.js --host 0.0.0.0',
    },
    {
      ProcessId: 9,
      Name: 'chrome.exe',
      CommandLine: `${root}\\apps\\pos\\node_modules\\vite\\bin\\vite.js --host`,
    },
    {
      ProcessId: 0,
      Name: 'node.exe',
      CommandLine: `${root}\\apps\\pos\\node_modules\\vite\\bin\\vite.js --host`,
    },
  ];
  assert.deepEqual(stopTargets(processes, root), [
    { pid: 103, app: 'pos' },
    { pid: 105, app: 'admin' },
  ]);
  assert.deepEqual(stopTargets([], root), []);
});

test('each server gets https, the hub on this PC, and only the POS knows the back office address', () => {
  const opts = { cert: 'c.pem', key: 'k.pem', address: '192.168.1.20', env: { PATH: 'x' } };
  const pos = serverLaunch(root, 'pos', opts);
  assert.equal(pos.env.VITE_ADMIN_URL, 'https://192.168.1.20:5174');
  assert.equal(pos.env.CASSIDYS_DEV_HTTPS_CERT, 'c.pem');
  assert.equal(pos.env.CASSIDYS_DEV_HTTPS_KEY, 'k.pem');
  assert.equal(pos.env.CASSIDYS_HUB_URL, 'http://127.0.0.1:4000');
  assert.equal(pos.env.PATH, 'x');
  assert.deepEqual(pos.args.slice(1), ['--host', '0.0.0.0', '--strictPort']);
  assert.equal(serverLaunch(root, 'kds', opts).env.VITE_ADMIN_URL, undefined);
  // What it starts is what --stop can find.
  const CommandLine = ['node', ...pos.args].join(' ');
  assert.equal(stopTargets([{ ProcessId: 5, Name: 'node.exe', CommandLine }], root)[0]?.app, 'pos');
});
