// Shared helpers for the backup scripts: URL parsing, local-only safety, and
// running pg_dump / pg_restore / psql either natively (found by pg-tools.mjs) or inside the
// dev Docker container. Dependency-free.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createWriteStream,
  createReadStream,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { findPgToolsHere } from './pg-tools.mjs';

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

/**
 * Decide how to run the Postgres client tools (pg-tools.mjs: PG_BIN, PATH, the Windows
 * PostgreSQL folders, then the dev Docker container only off production).
 */
export function detectRunner(container = process.env.PG_CONTAINER ?? 'cassidys-postgres') {
  const runner = findPgToolsHere({ env: { ...process.env, PG_CONTAINER: container } });
  if (runner.warning) console.error(`warning: ${runner.warning}`);
  return runner;
}

/** Build argv for a client tool under the chosen runner. */
function command(runner, tool, args, conn, stdinMode) {
  if (runner.kind === 'native') {
    // A tool is a path (the real case) or [command, ...leadingArgs] (tests run fake tools as
    // `node fake-script`, which spawns the same on Windows and Linux).
    const [cmd, ...lead] = [runner.tools?.[tool] ?? tool].flat();
    return {
      cmd,
      args: [...lead, ...args],
      env: { ...process.env, PGPASSWORD: conn.password },
    };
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

/**
 * Run a tool, streaming stdout to a file (pg_dump) or stdin from a file (pg_restore). Settles
 * exactly once. A failing output file (a full disk) stops the tool and rejects with that
 * error (A8-02); a tool that exits before reading all its input rejects with the tool's own
 * error, not the broken pipe (A8-05). `createWriter(path)` replaces the file writer in tests.
 */
export function run(
  runner,
  tool,
  args,
  conn,
  { stdoutFile, stdinFile, createWriter = createWriteStream } = {},
) {
  const {
    cmd,
    args: argv,
    env,
  } = command(runner, tool, [...hostArgs(runner, conn), ...args], conn, Boolean(stdinFile));
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    const child = spawn(cmd, argv, {
      env,
      stdio: [stdinFile ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let stdout = '';
    let writeError;
    let readError;
    child.stderr.on('data', (d) => (stderr += d.toString()));
    // With an output file, resolve only once the file is fully written (not just when the
    // tool exits), so a checksum never reads a short file (M10-T04 review).
    let written = Promise.resolve();
    if (stdoutFile) {
      mkdirSync(dirname(stdoutFile), { recursive: true });
      const out = createWriter(stdoutFile);
      written = new Promise((done) => {
        out.on('finish', done);
        out.on('close', done);
      });
      out.on('error', (error) => {
        // Nothing reads the tool's output any more: stop it, or it waits for ever.
        writeError = error;
        child.kill();
        fail(error);
      });
      child.stdout.pipe(out);
    } else {
      child.stdout.on('data', (d) => (stdout += d.toString()));
    }
    if (stdinFile) {
      const input = createReadStream(stdinFile);
      input.on('error', (error) => {
        readError = error;
        child.kill();
        fail(error);
      });
      // EPIPE here means the tool stopped reading: its exit code and stderr say why.
      child.stdin.on('error', () => undefined);
      input.pipe(child.stdin);
    }
    child.on('error', fail);
    child.on('close', (code) => {
      if (writeError ?? readError) return fail(writeError ?? readError);
      if (code === 0)
        written.then(() => {
          if (writeError) fail(writeError);
          else if (!settled) {
            settled = true;
            resolve({ stdout, stderr });
          }
        });
      else fail(new Error(`${tool} exited ${code}: ${stderr.trim() || stdout.trim()}`));
    });
  });
}

/** Run a SQL statement with psql against `database`; returns trimmed stdout (tuples only). */
export async function psql(runner, conn, database, sqlText) {
  const { stdout } = await run(runner, 'psql', ['-d', database, '-tAc', sqlText], conn);
  return stdout.trim();
}

/**
 * pg_dump `conn.database` to `file` (custom format) with a SHA-256 sidecar. Written as
 * `<file>.partial`, given its sidecar, then renamed: readers only ever see finished dumps.
 * Returns { file, bytes, sha }.
 */
export async function writeDump(runner, conn, file, { createWriter } = {}) {
  const partial = `${file}.partial`;
  let done = false;
  try {
    await run(runner, 'pg_dump', ['-d', conn.database, '-Fc', '--no-owner', '--no-acl'], conn, {
      stdoutFile: partial,
      createWriter,
    });
    const bytes = statSync(partial).size;
    if (bytes === 0) throw new Error('pg_dump produced an empty file');
    const sha = createHash('sha256').update(readFileSync(partial)).digest('hex');
    writeFileSync(`${file}.sha256`, `${sha}  ${basename(file)}\n`);
    renameSync(partial, file);
    done = true;
    return { file, bytes, sha };
  } finally {
    // A failed dump must not keep its disk space (a full disk would stay full).
    if (!done)
      try {
        unlinkSync(partial);
      } catch {
        /* nothing written */
      }
  }
}

/** The folder adapter retention.mjs uses: names, file dates and delete, inside `dir`. */
export function folderFs(dir) {
  return {
    readdir: () => {
      try {
        return readdirSync(dir);
      } catch {
        return [];
      }
    },
    mtimeMs: (name) => statSync(join(dir, name)).mtimeMs,
    unlink: (name) => unlinkSync(join(dir, name)),
    // For the clean-up's hold status file (retention.mjs writeHoldStatus): the 5-minute
    // backup prunes too, and the monitor reads what it wrote.
    readFile: (name) => readFileSync(join(dir, name), 'utf8'),
    writeFile: (name, text) => writeFileSync(join(dir, name), text),
    rename: (from, to) => renameSync(join(dir, from), join(dir, to)),
  };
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

/**
 * verify and drill drop and recreate their scratch database: refuse a name that is the
 * database being checked (`live`, also DATABASE_URL's), postgres or a template.
 */
export function assertScratchName(what, scratch, live) {
  const name = String(scratch);
  const forbidden = ['postgres', 'template0', 'template1', ...live.filter(Boolean)];
  if (name.trim() === '' || forbidden.some((f) => f.toLowerCase() === name.toLowerCase()))
    throw new Error(`${what}: the scratch database cannot be ${name || '(empty)'}`);
}

/** The database name in DATABASE_URL, if it is set and readable. */
export function envDatabase(env = process.env) {
  try {
    return env.DATABASE_URL ? parseDbUrl(env.DATABASE_URL).database : undefined;
  } catch {
    return undefined;
  }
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
