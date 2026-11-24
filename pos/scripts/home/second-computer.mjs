#!/usr/bin/env node
// One click to use the practice POS from a second computer or tablet on the home network
// (double-click "Start-Second-Computer.cmd").
//   node scripts/home/second-computer.mjs [--dry-run]
//   node scripts/home/second-computer.mjs --stop
// The practice hub (Start-Cassidys-POS.cmd) listens on this PC only. A browser on another
// machine gives a page what the POS needs (a secure context) only over https, so this starts
// the four development servers (POS 5173, back office 5174, kitchen 5176, driver 5177) on all
// network interfaces over https with a throwaway certificate; each proxies /v1 to the hub on
// this PC. The hub itself stays reachable from this PC only. For practice at home: the shop's
// hub is installed with its own certificate by scripts/hub/install.ps1.
// --dry-run does everything except write the certificate and start servers.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { pairingCode, readHealth } from './start.mjs';

export const HUB_PORT = 4000;
export const CERT_DAYS = 30;
/** A certificate with less than this left is made again (a day of testing must not end mid-way). */
export const RENEW_MARGIN_DAYS = 2;
const DAY_MS = 24 * 60 * 60 * 1000;

/** The servers, in the order they are listed to the person. */
export const APPS = [
  { app: 'pos', label: 'POS', port: 5173 },
  { app: 'admin', label: 'Back office', port: 5174 },
  { app: 'kds', label: 'Kitchen', port: 5176 },
  { app: 'driver', label: 'Driver', port: 5177 },
];

const USAGE = 'usage: second-computer.mjs [--dry-run] | --stop';

export function parseArgs(argv) {
  const options = { stop: false, dryRun: false };
  for (const arg of argv) {
    if (arg === '--stop') options.stop = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else throw new Error(USAGE);
  }
  if (options.stop && options.dryRun) throw new Error(USAGE);
  return options;
}

const VIRTUAL_NAME =
  /vethernet|hyper-v|wsl|virtualbox|vmware|docker|vpn|tap-|tun|tailscale|zerotier|loopback|bluetooth|virtual|vbox|npcap|wintun/i;

/** True for an address that is never this PC's place on the home network. */
export function isUnusableAddress(address) {
  return (
    !/^\d{1,3}(\.\d{1,3}){3}$/.test(address) ||
    address.startsWith('127.') ||
    address.startsWith('169.254.') ||
    address === '0.0.0.0'
  );
}

/**
 * Which address to give the other computer. Adapters look like
 * { name, description?, address, virtual?, up?, defaultRoute, metric? }.
 * Candidates are real, connected adapters with an ordinary IPv4 address; the one used is the
 * candidate with the default route (lowest metric when several have one). With no such
 * candidate there is no answer: guessing could hand out a wrong address.
 */
export function chooseAddress(adapters) {
  const candidates = adapters.filter(
    (a) =>
      a.up !== false &&
      a.virtual !== true &&
      !isUnusableAddress(a.address) &&
      !VIRTUAL_NAME.test(`${a.name ?? ''} ${a.description ?? ''}`),
  );
  const routed = candidates
    .filter((a) => a.defaultRoute)
    .sort((a, b) => (a.metric ?? 0) - (b.metric ?? 0));
  return { address: routed[0]?.address, candidates };
}

const ADAPTERS_SCRIPT = [
  "$route = Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue",
  '$nic = @{}; Get-NetAdapter -ErrorAction SilentlyContinue | ForEach-Object { $nic[[int]$_.ifIndex] = $_ }',
  "Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { $i = [int]$_.InterfaceIndex; $r = $route | Where-Object { $_.InterfaceIndex -eq $i } | Sort-Object { $_.RouteMetric } | Select-Object -First 1; $n = $nic[$i]; [pscustomobject]@{ name = $_.InterfaceAlias; description = if ($n) { $n.InterfaceDescription } else { '' }; address = $_.IPAddress; virtual = if ($n) { -not $n.HardwareInterface } else { $false }; up = if ($n) { $n.Status -eq 'Up' } else { $true }; defaultRoute = [bool]$r; metric = if ($r) { [int]($r.RouteMetric + $_.InterfaceMetric) } else { 0 } } } | ConvertTo-Json -Compress",
].join('; ');

/** The adapters of this PC. Windows asks PowerShell for the default route; elsewhere Node's list. */
export function readAdapters(platform = process.platform) {
  if (platform === 'win32') {
    const text = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', ADAPTERS_SCRIPT],
      { encoding: 'utf8', windowsHide: true },
    ).trim();
    const value = text === '' ? [] : JSON.parse(text);
    return Array.isArray(value) ? value : [value];
  }
  // No route table here: the first outward-facing address stands in for the default route.
  const found = [];
  for (const [name, list] of Object.entries(networkInterfaces()))
    for (const a of list ?? [])
      if (a.family === 'IPv4' && !a.internal)
        found.push({ name, address: a.address, defaultRoute: found.length === 0, metric: 0 });
  return found;
}

/**
 * Whether the certificate in the folder can be used again. `meta` is what was written beside
 * it ({ address, notAfter }), or nothing. Reused only for the same address, with the files
 * there, and with more than the margin left.
 */
export function certDecision({ meta, address, now, filesPresent = true }) {
  if (meta === undefined || meta === null || typeof meta.notAfter !== 'string')
    return { action: 'make', reason: 'none yet' };
  if (!filesPresent) return { action: 'make', reason: 'files missing' };
  if (meta.address !== address) return { action: 'make', reason: 'another address' };
  const left = Date.parse(meta.notAfter) - now.getTime();
  if (!Number.isFinite(left) || left < RENEW_MARGIN_DAYS * DAY_MS)
    return { action: 'make', reason: 'expired or nearly' };
  return { action: 'reuse', reason: 'still good' };
}

export const metaFor = (address, now) => ({
  address,
  notAfter: new Date(now.getTime() + CERT_DAYS * DAY_MS).toISOString(),
});

/** The openssl arguments: a self-signed certificate for the address, localhost and 127.0.0.1. */
export function opensslArgs(address, certFile, keyFile) {
  return [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-sha256',
    '-days',
    String(CERT_DAYS),
    '-subj',
    '/CN=Cassidys POS practice',
    '-addext',
    `subjectAltName=IP:${address},IP:127.0.0.1,DNS:localhost`,
    '-keyout',
    keyFile,
    '-out',
    certFile,
  ];
}

/** Where openssl may be, best first: on the PATH, then beside git.exe (Git for Windows). */
export function opensslCandidates({ pathDirs, gitExePaths = [], platform = process.platform }) {
  const exe = platform === 'win32' ? 'openssl.exe' : 'openssl';
  const sep = platform === 'win32' ? '\\' : '/';
  const joinPath = (dir, ...rest) => [dir.replace(/[\\/]+$/, ''), ...rest].join(sep);
  const found = pathDirs.filter((d) => d !== '').map((d) => joinPath(d, exe));
  for (const git of gitExePaths) {
    const dir = git.replace(/[\\/][^\\/]*$/, '');
    // git.exe is in <Git>\cmd or <Git>\bin (or a compiler folder under it): openssl is in
    // <Git>\usr\bin.
    const top = dir.replace(
      /[\\/](cmd|bin|mingw64[\\/]bin|ucrt64[\\/]bin|clangarm64[\\/]bin)$/i,
      '',
    );
    found.push(
      joinPath(dir, exe),
      joinPath(top, 'usr', 'bin', exe),
      joinPath(top, 'ucrt64', 'bin', exe),
    );
  }
  return [...new Set(found)];
}

/**
 * What to do about each port. `inUse` says whether something answers on it (by port number),
 * `own` which apps have a server from an earlier run of this script. Something else on a
 * port: refuse.
 */
export function portDecision({ inUse, own }) {
  const plan = APPS.map(({ app, port, label }) => {
    if (!inUse[port]) return { app, port, label, action: 'start' };
    if (own.includes(app)) return { app, port, label, action: 'keep' };
    return { app, port, label, action: 'busy' };
  });
  return { plan, busy: plan.filter((p) => p.action === 'busy').map((p) => p.port) };
}

/** Which app one of our own servers is, from its command line; else nothing. */
export function ownServerApp(process, root) {
  const command = (process.CommandLine ?? '').replaceAll('/', '\\').toLowerCase();
  const workspace = root.replaceAll('/', '\\').toLowerCase().replace(/\\$/, '');
  if (process.Name?.toLowerCase() !== 'node.exe') return undefined;
  // `--host` is what tells these from a development server started by hand.
  if (!/(^|\s)--host(\s|$)/.test(command)) return undefined;
  for (const { app } of APPS)
    if (command.includes(`${workspace}\\apps\\${app}\\node_modules\\vite\\bin\\vite.js`))
      return app;
  return undefined;
}

/** The processes --stop ends: only servers this script started, from this folder. */
export function stopTargets(processes, root) {
  return processes
    .map((p) => ({ pid: p.ProcessId, app: ownServerApp(p, root) }))
    .filter((p) => p.app !== undefined && Number.isSafeInteger(p.pid) && p.pid > 0);
}

/** How one server is started: node on that app's own vite, https, on every interface. */
export function serverLaunch(root, app, { cert, key, address, env }) {
  const dir = join(root, 'apps', app);
  const admin = APPS.find((a) => a.app === 'admin');
  return {
    cwd: dir,
    args: [
      join(dir, 'node_modules', 'vite', 'bin', 'vite.js'),
      '--host',
      '0.0.0.0',
      '--strictPort',
    ],
    env: {
      ...env,
      CASSIDYS_DEV_HTTPS_CERT: cert,
      CASSIDYS_DEV_HTTPS_KEY: key,
      // The hub stays on this PC; the servers talk to it here.
      CASSIDYS_HUB_URL: `http://127.0.0.1:${String(HUB_PORT)}`,
      // The POS's Back office tile must point at an address the other computer can reach.
      ...(app === 'pos' ? { VITE_ADMIN_URL: `https://${address}:${String(admin.port)}` } : {}),
    },
  };
}

export const addressOf = (address, port) => `https://${address}:${String(port)}/`;

/** What the person reads when it is on. `code` is a six-digit pairing code or nothing. */
export function instructions(address, code) {
  const pos = addressOf(address, 5173);
  const lines = ['', 'The practice POS can now be used from another computer or tablet.', ''];
  lines.push('On the other computer (on the same home network), type these addresses:');
  for (const { label, port } of APPS)
    lines.push(`  ${label.padEnd(12)} ${addressOf(address, port)}`);
  lines.push(
    '',
    'The first time you open each address, the browser warns that the connection is not',
    'private. That is expected: this PC made its own certificate for practice.',
    `  Chrome or Edge: press "Advanced", then "Proceed to ${address} (unsafe)".`,
    '  Firefox: press "Advanced...", then "Accept the Risk and Continue".',
    'You will see the warning once for each of the four addresses.',
    '',
  );
  if (code === undefined) {
    lines.push(
      'No pairing code could be made. Run "pnpm hub:pair" in the project folder to get one,',
      `then type the POS address with #pair=<the six digits> on the end: ${pos}`,
    );
  } else {
    lines.push(
      'To pair the POS by itself, open this address on the other computer:',
      `  ${pos}#pair=${code}`,
      'The code works once and lasts 10 minutes. For another one, run "pnpm hub:pair" in the',
      'project folder (or run this again). The same ending (#pair=<code>) works on the other',
      'three addresses, with a new code for each.',
    );
  }
  lines.push(
    '',
    'What this opens up: while it runs, anyone on your home network can open these sign-in',
    'screens. They still need a pairing code and a PIN to do anything. Turn it off when you finish.',
    '',
    'The four screens keep running after this window is closed.',
    'To turn them off, double-click Stop-Second-Computer.cmd, or run',
    '  node scripts/home/second-computer.mjs --stop',
    'That stops only these four screens. The hub (Start-Cassidys-POS.cmd) keeps running.',
  );
  return lines.join('\n');
}

const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const certDir = join(root, '.home-cert');
const say = (text) => {
  console.log(text);
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function hubIsOn() {
  try {
    const response = await fetch(`http://localhost:${String(HUB_PORT)}/v1/health`, {
      signal: AbortSignal.timeout(3000),
    });
    return readHealth(await response.text()).hub;
  } catch {
    return false;
  }
}

/** True when something accepts a connection on the port, on any address this PC answers on. */
function portAnswers(port, hosts) {
  const one = (host) =>
    new Promise((done) => {
      const socket = connect({ port, host, timeout: 1500 });
      socket.once('connect', () => {
        socket.destroy();
        done(true);
      });
      socket.once('timeout', () => {
        socket.destroy();
        done(false);
      });
      socket.once('error', () => {
        done(false);
      });
    });
  return Promise.all(hosts.map(one)).then((r) => r.some(Boolean));
}

function powershell(command) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
}

function inventory() {
  if (process.platform !== 'win32') return [];
  const text = powershell(
    'Get-CimInstance Win32_Process -Filter "Name = \'node.exe\'" | Select-Object ProcessId,Name,CommandLine | ConvertTo-Json -Compress',
  );
  const value = text === '' ? [] : JSON.parse(text);
  return Array.isArray(value) ? value : [value];
}

function findOpenssl() {
  const pathDirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':');
  const gitExePaths = [];
  const where = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['git'], {
    encoding: 'utf8',
  });
  if (where.status === 0) gitExePaths.push(...where.stdout.split(/\r?\n/).filter((l) => l !== ''));
  return opensslCandidates({ pathDirs, gitExePaths }).find((p) => existsSync(p));
}

function newPairingCode() {
  const result = spawnSync('pnpm hub:pair', { cwd: root, shell: true, encoding: 'utf8' });
  return result.status === 0 ? pairingCode(result.stdout) : undefined;
}

function readMeta(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return undefined;
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.stop) {
    if (process.platform !== 'win32') throw new Error('Stopping is done on Windows only.');
    const targets = stopTargets(inventory(), root);
    if (targets.length === 0) say('No second-computer screens are running.');
    else {
      powershell(`Stop-Process -Id ${targets.map((t) => String(t.pid)).join(',')}`);
      say(
        `Stopped ${String(targets.length)} screens (${targets.map((t) => t.app).join(', ')}). The hub is still on.`,
      );
    }
    return 0;
  }

  if (!(await hubIsOn())) {
    say(
      'The practice hub is not on. Double-click Start-Cassidys-POS.cmd first, then run this again.',
    );
    return 1;
  }

  const { address, candidates } = chooseAddress(readAdapters());
  if (address === undefined) {
    say("This PC's address on the home network could not be found (no connected adapter with a");
    say('default route). Check that this PC is on the Wi-Fi or cable of the home network.');
    return 1;
  }
  if (candidates.length > 1) {
    say('This PC has more than one network address:');
    for (const c of candidates)
      say(`  ${c.address}  (${c.name})${c.address === address ? '  <- used' : ''}`);
  }
  say(`Using ${address}, the address of this PC on the home network.`);

  const certFile = join(certDir, 'cert.pem');
  const keyFile = join(certDir, 'key.pem');
  const metaFile = join(certDir, 'meta.json');
  const now = new Date();
  const decision = certDecision({
    meta: readMeta(metaFile),
    address,
    now,
    filesPresent: existsSync(certFile) && existsSync(keyFile),
  });
  let openssl;
  if (decision.action === 'make') {
    openssl = findOpenssl();
    if (openssl === undefined) {
      say('openssl is missing, and it is needed to make the certificate. It comes with Git for');
      say('Windows (folder usr\\bin beside git.exe). Install Git for Windows, or put openssl on');
      say('the PATH, then run this again. Nothing was started.');
      return 1;
    }
  }

  const inUse = {};
  for (const { port } of APPS) inUse[port] = await portAnswers(port, ['127.0.0.1', '::1', address]);
  const { plan, busy } = portDecision({
    inUse,
    own: stopTargets(inventory(), root).map((t) => t.app),
  });
  if (busy.length > 0) {
    say(
      `${busy.length === 1 ? 'Port' : 'Ports'} ${busy.join(', ')} ${busy.length === 1 ? 'is' : 'are'} already used by something else. Nothing was started.`,
    );
    say('Close that program (or the screens you started by hand), then run this again.');
    return 1;
  }

  if (options.dryRun) {
    say(
      decision.action === 'make'
        ? `(dry run) certificate: would make one (${decision.reason}) with ${openssl}`
        : '(dry run) certificate: would reuse the one in .home-cert',
    );
    for (const p of plan)
      say(
        `(dry run) ${p.label}, port ${String(p.port)}: would ${p.action === 'keep' ? 'leave the running server' : 'start it'}`,
      );
  } else {
    if (decision.action === 'make') {
      mkdirSync(certDir, { recursive: true });
      const made = spawnSync(openssl, opensslArgs(address, certFile, keyFile), {
        encoding: 'utf8',
        windowsHide: true,
      });
      if (made.status !== 0) {
        say('openssl could not make the certificate:');
        say((made.stderr ?? '').trim());
        return 1;
      }
      writeFileSync(metaFile, JSON.stringify(metaFor(address, now)));
      say('Made a certificate for this address (good for 30 days).');
    } else say('Using the certificate made earlier.');
    mkdirSync(join(root, 'logs'), { recursive: true });
    for (const p of plan) {
      if (p.action === 'keep') {
        say(`${p.label} is already on (port ${String(p.port)}).`);
        continue;
      }
      const launch = serverLaunch(root, p.app, {
        cert: certFile,
        key: keyFile,
        address,
        env: process.env,
      });
      const out = openSync(join(root, 'logs', `second-computer-${p.app}.log`), 'a');
      spawn(process.execPath, launch.args, {
        cwd: launch.cwd,
        env: launch.env,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', out, out],
      }).unref();
    }
    for (const p of plan) {
      let up = false;
      for (let i = 0; i < 40 && !up; i++) {
        up = await portAnswers(p.port, ['127.0.0.1', '::1']);
        if (!up) await sleep(500);
      }
      if (!up) {
        say(`${p.label} did not start. Its log: logs\\second-computer-${p.app}.log`);
        return 1;
      }
    }
  }
  say(instructions(address, newPairingCode()));
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
