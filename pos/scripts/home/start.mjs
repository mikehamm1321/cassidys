#!/usr/bin/env node
// One click to turn the POS on at home (double-click "Start-Cassidys-POS.cmd").
//   node scripts/home/start.mjs [--port 4000] [--no-open] [--screen pos|kds|admin|driver]
//   node scripts/home/start.mjs --stop
//   node scripts/home/start.mjs --shortcut     puts "Cassidy's POS" on the desktop
// It runs this folder the way the shop's hub runs: ONE program (the hub) that serves the
// POS, the kitchen screen, the back office and the driver app from one address. It starts
// the database container, builds the screens (seconds when nothing changed), applies new
// migrations, starts the hub in the background and opens the POS in the browser. It asks
// nothing: the POS is opened with a one-time pairing code after the # of its address, so a
// browser the hub has not seen pairs by itself and shows the sign-in screen.
// A hub that is already on and serving the screens is left alone. A developer hub (no
// screens) from this folder is stopped and replaced. It never resets the database and
// never reads the settings file (.env): Node hands that to the hub itself.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import { join, resolve, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_PORT = 4000;
export const BUILD_ARGS = [
  'exec',
  'turbo',
  'run',
  'build',
  '--filter=@cassidys/app-pos',
  '--filter=@cassidys/app-kds',
  '--filter=@cassidys/app-admin',
  '--filter=@cassidys/app-driver',
];

/** The screens the hub serves, by the folder in their address. */
export const SCREENS = ['pos', 'kds', 'admin', 'driver'];

export function parseArgs(argv) {
  const options = { port: DEFAULT_PORT, stop: false, open: true, shortcut: false, screen: 'pos' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--stop') options.stop = true;
    else if (arg === '--no-open') options.open = false;
    else if (arg === '--shortcut') options.shortcut = true;
    else if (arg === '--screen') {
      const screen = argv[++i];
      if (!SCREENS.includes(screen))
        throw new Error(`the screen must be one of ${SCREENS.join(', ')}`);
      options.screen = screen;
    } else if (arg === '--port') {
      const port = Number(argv[++i]);
      if (!Number.isInteger(port) || port < 1024 || port > 65535)
        throw new Error('the port must be a number from 1024 to 65535');
      options.port = port;
    } else
      throw new Error(
        'usage: start.mjs [--port <number>] [--no-open] [--screen <name>] | --stop | --shortcut',
      );
  }
  return options;
}

export const hubUrl = (port) => `http://localhost:${String(port)}`;
/** A screen, with a pairing code after the # when there is one (never sent to a server). */
export const screenUrl = (port, screen, code) =>
  `${hubUrl(port)}/${screen}/${code === undefined ? '' : `#pair=${code}`}`;
export const posUrl = (port, code) => screenUrl(port, 'pos', code);

/** The six digits in what `pnpm hub:pair` prints, or nothing. */
export function pairingCode(text) {
  return /Pairing code (\d{6})\b/.exec(text ?? '')?.[1];
}

export const SHORTCUT_NAME = "Cassidy's POS.lnk";
/**
 * The PowerShell that puts the shortcut on the desktop: starts minimized, asks nothing.
 * The shortcut is a Windows thing, so its path is joined the Windows way whatever system
 * builds the text (the check on GitHub runs on Linux and failed on a forward slash).
 */
export function shortcutScript(folder) {
  const quoted = (text) => `'${text.replaceAll("'", "''")}'`;
  return [
    "$desktop = [Environment]::GetFolderPath('Desktop')",
    `$link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path $desktop ${quoted(SHORTCUT_NAME)}))`,
    `$link.TargetPath = ${quoted(win32.join(folder, 'Start-Cassidys-POS.cmd'))}`,
    `$link.WorkingDirectory = ${quoted(folder)}`,
    '$link.WindowStyle = 7',
    "$link.Description = 'Turns the POS on and opens it'",
    '$link.Save()',
    '$link.FullName',
  ].join('; ');
}

/** What the hub's health answer says. Anything that is not our hub counts as "not on". */
export function readHealth(text) {
  try {
    const body = JSON.parse(text ?? '');
    if (body?.service !== 'cassidys-hub-api') return { hub: false, database: false };
    return { hub: true, database: body.checks?.database === 'ok' };
  } catch {
    return { hub: false, database: false };
  }
}

/** The steps for what was found running. */
export function stepsFor(found, options = { open: true }) {
  const open = options.open === false ? [] : ['pair', 'open'];
  // The screens are files the running hub reads: a rebuild alone brings it up to date.
  if (found.hub && found.screens) return ['build', ...open];
  return [
    ...(found.hub ? ['stop-old-hub'] : []),
    'database',
    'build',
    'migrate',
    'start-hub',
    'wait',
    ...open,
  ];
}

/** How the hub is started: as `pnpm --filter @cassidys/app-api start`, plus the screens. */
export function hubLaunch(root, port, env) {
  const cwd = join(root, 'apps', 'api');
  return {
    cwd,
    args: [
      '--env-file-if-exists=../../.env',
      '--env-file-if-exists=../../.env.stripe-sandbox',
      '--import',
      'tsx',
      // The full path, so the Stop shortcut can tell this hub from other programs.
      join(cwd, 'src', 'server.ts'),
    ],
    // What is set here wins over the settings file.
    env: { ...env, APPS_ROOT: root, PORT: String(port) },
  };
}

async function get(url) {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
    return { status: response.status, text: await response.text() };
  } catch {
    return { status: 0, text: undefined };
  }
}
async function look(port) {
  const health = await get(`${hubUrl(port)}/v1/health`);
  const state = readHealth(health.text);
  const screens = state.hub ? (await get(posUrl(port))).status === 200 : false;
  return { ...state, screens };
}

const root = resolve(fileURLToPath(new URL('../../', import.meta.url)));
const say = (text) => {
  console.log(text);
};
// pnpm and docker are .cmd shims on Windows, which need a shell: one fixed command line,
// never anything typed by a person.
const run = (command, args, quiet = false) =>
  spawnSync([command, ...args].join(' '), {
    cwd: root,
    shell: true,
    stdio: quiet ? 'ignore' : 'inherit',
  }).status === 0;

function stopHub() {
  const script = join(root, 'scripts', 'dev', 'hub-processes.mjs');
  return spawnSync(process.execPath, [script, '--stop'], { stdio: 'inherit' }).status === 0;
}

/** A fresh one-time pairing code from the hub's own tool; nothing when it cannot give one. */
function newPairingCode() {
  const result = spawnSync('pnpm hub:pair', { cwd: root, shell: true, encoding: 'utf8' });
  return result.status === 0 ? pairingCode(result.stdout) : undefined;
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.stop) {
    stopHub();
    say('The hub is off. The database is left running (it holds the orders).');
    return 0;
  }
  if (options.shortcut) {
    const made = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', shortcutScript(root)],
      { encoding: 'utf8' },
    ).trim();
    say(`Shortcut made: ${made}`);
    return 0;
  }
  const log = join(root, 'logs', 'home-hub.log');
  let code;
  const found = await look(options.port);
  const steps = stepsFor(found, options);
  if (found.hub && found.screens) say('The hub is already on.');
  for (const step of steps) {
    if (step === 'stop-old-hub') {
      say('A developer hub is running without the screens. Replacing it...');
      stopHub();
      await sleep(1500);
    } else if (step === 'database') {
      say('Starting the database...');
      // Fine if it is already up, and fine if this PC runs PostgreSQL without Docker:
      // the hub's own check below is what decides.
      run('docker', ['start', 'cassidys-postgres'], true);
    } else if (step === 'build') {
      say('Getting the screens ready (quick when nothing changed)...');
      if (!run('pnpm', BUILD_ARGS)) {
        say('The screens could not be built. The lines above say why.');
        return 1;
      }
    } else if (step === 'migrate') {
      say('Checking the database is up to date...');
      if (!run('pnpm', ['db:migrate'])) {
        say('The database did not answer. Is Docker Desktop running? Start it and try again.');
        return 1;
      }
    } else if (step === 'start-hub') {
      say('Starting the hub...');
      mkdirSync(join(root, 'logs'), { recursive: true });
      const out = openSync(log, 'a');
      const launch = hubLaunch(root, options.port, process.env);
      spawn(process.execPath, launch.args, {
        cwd: launch.cwd,
        env: launch.env,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', out, out],
      }).unref();
    } else if (step === 'wait') {
      let state = { hub: false, database: false, screens: false };
      for (let i = 0; i < 60 && !(state.hub && state.screens); i++) {
        await sleep(1000);
        state = await look(options.port);
      }
      if (!state.hub || !state.screens) {
        say(`The hub did not come up in a minute. Its log: ${log}`);
        return 1;
      }
      if (!state.database) say('The hub is on, but its database is not answering yet.');
    } else if (step === 'pair') {
      // Without a code the POS still opens; an unpaired browser then asks for one.
      code = newPairingCode();
    } else if (step === 'open') {
      if (process.platform === 'win32')
        spawn('cmd.exe', ['/d', '/c', 'start', '', screenUrl(options.port, options.screen, code)], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        }).unref();
    }
  }
  const base = hubUrl(options.port);
  say('');
  say("Cassidy's POS is on. It keeps running after this window is closed.");
  say(`  POS          ${base}/pos/`);
  say(`  Kitchen      ${base}/kds/`);
  say(`  Back office  ${base}/admin/`);
  say(`  Driver       ${base}/driver/`);
  say('To turn the hub off: Stop-Cassidys-POS.cmd in the project folder.');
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
