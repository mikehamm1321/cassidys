// Shared helpers for the backup scripts: URL parsing, local-only safety, and
// running pg_dump / pg_restore / psql either natively (if on PATH) or inside the
// dev Docker container. Dependency-free.
import { spawn, spawnSync } from 'node:child_process';
import { createWriteStream, createReadStream, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export function parseDbUrl(url) {
  const u = new URL(url);
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
    throw new Error(`Not a postgres URL: ${u.protocol}`);
  }
  return {
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    host: u.hostname,
    port: u.port === '' ? '5432' : u.port,
    database: u.pathname.replace(/^\//, ''),
  };
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]', 'postgres', 'db']);
export function assertLocal(conn, what) {
  if (!LOCAL_HOSTS.has(conn.host) && !conn.host.endsWith('.localhost')) {
    throw new Error(
      `${what} refuses non-local host "${conn.host}". Restore the shop hub with the runbook, not this script.`,
    );
  }
}

export function onPath(bin) {
  const r = spawnSync(process.platform === 'win32' ? 'where' : 'which', [bin], {
    encoding: 'utf8',
  });
  return r.status === 0;
}

/**
 * Decide how to run the Postgres client tools.
 * Native tools on PATH win; otherwise `docker exec` into the dev container.
 */
export function detectRunner(container = process.env.PG_CONTAINER ?? 'cassidys-postgres') {
  if (onPath('pg_dump') && onPath('pg_restore') && onPath('psql')) return { kind: 'native' };
  const probe = spawnSync('docker', ['inspect', '-f', '{{.State.Running}}', container], {
    encoding: 'utf8',
  });
  if (probe.status === 0 && probe.stdout.trim() === 'true') return { kind: 'docker', container };
  throw new Error(
    `Neither native pg_dump/pg_restore/psql on PATH nor a running Docker container "${container}". ` +
      'Start it with: docker compose -f infra/local/docker-compose.yml up -d',
  );
}

/** Build argv for a client tool under the chosen runner. */
function command(runner, tool, args, conn, stdinMode) {
  if (runner.kind === 'native') {
    return { cmd: tool, args, env: { ...process.env, PGPASSWORD: conn.password } };
  }
  const dockerArgs = [
    'exec',
    stdinMode ? '-i' : '-e',
    ...(stdinMode ? ['-e'] : []),
    `PGPASSWORD=${conn.password}`,
    runner.container,
    tool,
    ...args,
  ];
  return { cmd: 'docker', args: dockerArgs, env: process.env };
}

function hostArgs(runner, conn) {
  // Inside the container the server is on localhost:5432; natively use the URL's host/port.
  return runner.kind === 'native'
    ? ['-h', conn.host, '-p', conn.port, '-U', conn.user]
    : ['-h', 'localhost', '-p', '5432', '-U', conn.user];
}

/** Run a tool, streaming stdout to a file (pg_dump) or stdin from a file (pg_restore). */
export function run(runner, tool, args, conn, { stdoutFile, stdinFile } = {}) {
  const {
    cmd,
    args: argv,
    env,
  } = command(runner, tool, [...hostArgs(runner, conn), ...args], conn, Boolean(stdinFile));
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, argv, {
      env,
      stdio: [stdinFile ? 'pipe' : 'ignore', stdoutFile ? 'pipe' : 'pipe', 'pipe'],
    });
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (d) => (stderr += d.toString()));
    // With an output file, resolve only once the file is fully written (not just when the
    // tool exits), so a checksum never reads a short file (M10-T04 review).
    let written = Promise.resolve();
    if (stdoutFile) {
      mkdirSync(dirname(stdoutFile), { recursive: true });
      const out = createWriteStream(stdoutFile);
      written = new Promise((done, failed) => {
        out.on('finish', done);
        out.on('error', failed);
      });
      child.stdout.pipe(out);
    } else {
      child.stdout.on('data', (d) => (stdout += d.toString()));
    }
    if (stdinFile) createReadStream(stdinFile).pipe(child.stdin);
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) written.then(() => resolve({ stdout, stderr }), reject);
      else reject(new Error(`${tool} exited ${code}: ${stderr.trim() || stdout.trim()}`));
    });
  });
}

/** Run a SQL statement with psql against `database`; returns trimmed stdout (tuples only). */
export async function psql(runner, conn, database, sqlText) {
  const { stdout } = await run(runner, 'psql', ['-d', database, '-tAc', sqlText], conn);
  return stdout.trim();
}

/** Exact row counts for every table in the public schema. */
export async function tableCounts(runner, conn, database) {
  const names = (
    await psql(
      runner,
      conn,
      database,
      "select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' order by 1",
    )
  )
    .split('\n')
    .filter(Boolean);
  const counts = {};
  for (const t of names)
    counts[t] = Number(await psql(runner, conn, database, `select count(*) from "${t}"`));
  return counts;
}

export function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = process.argv[i + 1];
  return v === undefined || v.startsWith('--') ? true : v;
}

export function timestampForFile(d = new Date()) {
  return d.toISOString().replace(/[:.]/g, '-').replace('T', '_').slice(0, 19) + 'Z';
}

// CLI scripts: a thrown safety/usage error prints one line, not a stack trace.
process.on('uncaughtException', (err) => {
  console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
process.on('unhandledRejection', (err) => {
  console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
