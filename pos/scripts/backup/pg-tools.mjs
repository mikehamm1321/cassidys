#!/usr/bin/env node
// Where are pg_dump, pg_restore and psql? The backup scripts and the hub installer ask here.
// Order: PG_BIN; PATH; on Windows the PostgreSQL service's own bin folder, then the newest
// C:\Program Files\PostgreSQL\<version>\bin; the dev Docker container only off production.
// A clean Windows PC has none of these on PATH (the PostgreSQL installer does not add them,
// and the scheduled tasks run as SYSTEM), so the folder search is what makes backups work.
//
//   node scripts/backup/pg-tools.mjs --print-bin [--native-only]
// prints the folder that holds all three (the installer writes it to .env as PG_BIN).
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

export const PG_TOOLS = ['pg_dump', 'pg_restore', 'psql'];

/** The program in a Windows service command line (`"C:\x\pg_ctl.exe" runservice ...`). */
export function exeFromServicePath(commandLine) {
  if (typeof commandLine !== 'string' || commandLine.trim() === '') return undefined;
  const s = commandLine.trim();
  if (s.startsWith('"')) {
    const end = s.indexOf('"', 1);
    return end > 1 ? s.slice(1, end) : undefined;
  }
  const m = /^(.*?\.exe)(\s|$)/i.exec(s);
  return m ? m[1] : s.split(/\s+/)[0];
}

const versionKey = (name) => (/^\d+(\.\d+)*$/.test(name) ? name.split('.').map(Number) : undefined);
function newerFirst(a, b) {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (b[i] ?? 0) - (a[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/**
 * Find the PostgreSQL client tools. Everything outside is injected: `env`, `platform`,
 * `exists(path)`, `listDir(path)` (names, [] when missing), `servicePaths()` (command lines of
 * the PostgreSQL Windows services) and `dockerRunning(container)`.
 * Returns { kind: 'native', tools, bin, source, warning? } or { kind: 'docker', container,
 * warning? }; throws an error that lists every place tried.
 */
export function findPgTools({
  env,
  platform,
  exists,
  listDir,
  servicePaths,
  dockerRunning,
  container = env.PG_CONTAINER ?? 'cassidys-postgres',
  nativeOnly = false,
}) {
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const exe = windows ? '.exe' : '';
  const tried = [];
  let warning;
  const toolsIn = (dir) => {
    const tools = Object.fromEntries(PG_TOOLS.map((t) => [t, path.join(dir, `${t}${exe}`)]));
    return Object.values(tools).every((p) => exists(p)) ? tools : undefined;
  };
  const found = (dir, source) => {
    const tools = toolsIn(dir);
    return tools && { kind: 'native', tools, bin: dir, source, ...(warning ? { warning } : {}) };
  };

  const pgBin = env.PG_BIN?.trim();
  if (pgBin) {
    const r = found(pgBin, 'PG_BIN');
    if (r) return r;
    tried.push(`PG_BIN=${pgBin}`);
    warning = `PG_BIN=${pgBin} does not hold pg_dump, pg_restore and psql: searching instead (fix PG_BIN in .env)`;
  }

  // PATH: each tool may sit in a different folder; all three must be found.
  const pathValue = env.PATH ?? env.Path ?? '';
  const dirs = pathValue.split(windows ? ';' : ':').filter(Boolean);
  const onPath = {};
  for (const t of PG_TOOLS) {
    const dir = dirs.find((d) => exists(path.join(d, `${t}${exe}`)));
    if (dir !== undefined) onPath[t] = path.join(dir, `${t}${exe}`);
  }
  if (PG_TOOLS.every((t) => onPath[t] !== undefined))
    return {
      kind: 'native',
      tools: onPath,
      bin: path.dirname(onPath.pg_dump),
      source: 'PATH',
      ...(warning ? { warning } : {}),
    };
  tried.push('PATH');

  if (windows) {
    for (const line of servicePaths()) {
      const program = exeFromServicePath(line);
      if (program === undefined) continue;
      const dir = path.dirname(program);
      const r = found(dir, 'service');
      if (r) return r;
      tried.push(`the PostgreSQL service folder ${dir}`);
    }
    const root = path.join(env.ProgramFiles ?? 'C:\\Program Files', 'PostgreSQL');
    const versions = listDir(root)
      .map((name) => ({ name, key: versionKey(name) }))
      .filter((v) => v.key !== undefined)
      .sort((a, b) => newerFirst(a.key, b.key));
    for (const v of versions) {
      const r = found(path.join(root, v.name, 'bin'), 'Program Files');
      if (r) return r;
    }
    tried.push(`${root}\\<version>\\bin`);
  }

  if (nativeOnly) tried.push('Docker: not asked for');
  else if (env.NODE_ENV === 'production') tried.push('Docker: not used on a production hub');
  else if (dockerRunning(container))
    return { kind: 'docker', container, ...(warning ? { warning } : {}) };
  else tried.push(`a running Docker container "${container}"`);

  throw new Error(
    `pg_dump, pg_restore and psql were not found. Tried: ${tried.join('; ')}. ` +
      'Install PostgreSQL, or set PG_BIN in .env to the folder that holds them ' +
      '(on Windows usually C:\\Program Files\\PostgreSQL\\<version>\\bin)' +
      (env.NODE_ENV === 'production' || nativeOnly
        ? '.'
        : '; on a dev PC: docker compose -f infra/local/docker-compose.yml up -d.'),
  );
}

/** The command lines of this PC's PostgreSQL Windows services (none elsewhere). */
function windowsServicePaths() {
  const r = spawnSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      'Get-CimInstance Win32_Service -Filter "Name LIKE \'postgresql%\'" | ForEach-Object { $_.PathName }',
    ],
    { encoding: 'utf8', timeout: 20_000 },
  );
  return r.status === 0 ? r.stdout.split(/\r?\n/).filter((l) => l.trim() !== '') : [];
}

/** findPgTools on this PC. */
export function findPgToolsHere({ env = process.env, nativeOnly = false } = {}) {
  return findPgTools({
    env,
    platform: process.platform,
    nativeOnly,
    exists: (p) => existsSync(p),
    listDir: (p) => {
      try {
        return readdirSync(p);
      } catch {
        return [];
      }
    },
    servicePaths: windowsServicePaths,
    dockerRunning: (container) => {
      const probe = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', container], {
        encoding: 'utf8',
      });
      return probe.status === 0 && probe.stdout.trim() === 'true';
    },
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  if (!process.argv.includes('--print-bin')) {
    console.error('pg-tools: usage --print-bin [--native-only]');
    process.exit(2);
  }
  try {
    const r = findPgToolsHere({ nativeOnly: process.argv.includes('--native-only') });
    if (r.warning) console.error(`pg-tools: ${r.warning}`);
    if (r.kind !== 'native') {
      console.error('pg-tools: only the dev Docker container has them (no folder on this PC)');
      process.exit(1);
    }
    console.log(r.bin);
  } catch (error) {
    console.error(`pg-tools: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
