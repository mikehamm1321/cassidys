// The restore command's decisions, pure and testable (restore.mjs does the work).
//
// Hub mode (`--hub`) restores the hub's own database, also under NODE_ENV=production, only
// when every one of these holds: the hub is not answering (a running hub would keep writing
// to the database being replaced), the operator typed the database name (or passed
// `--confirm <name>`), and the after-restore step runs. It first saves the current database
// as a `pre-restore-` dump, unless there is none or `--no-safety-dump` says it is unreadable.
//
// The dump never goes into the live database: it is restored into a fresh `<db>_restoring`,
// migrated and given the after-restore step there, and only then swapped in by renaming (the
// live one becomes `<db>_before_restore_<time>`). A failure at any step leaves the live
// database as it was, and an older dump restores onto a newer schema (A8-01).
import { basename } from 'node:path';
import { backupTimeFromName } from './policy.mjs';

const RUNBOOK = 'docs/runbooks/disaster-recovery.md';
const STOP = 'powershell -ExecutionPolicy Bypass -File scripts\\hub\\service.ps1 -Stop';
const START = 'powershell -ExecutionPolicy Bypass -File scripts\\hub\\service.ps1 -Start';

/**
 * input: { hub, nodeEnv, hubAnswering (true | false | undefined = could not tell), hubAddress,
 *   confirmation (what was typed or passed; undefined = nothing), database, databaseExists,
 *   noSafetyDump, noAfterRestore }
 * Returns { ok: true, mode: 'dev' | 'hub', safetyDump, warnings } or { ok: false, code, message }.
 */
export function decideRestore(input) {
  const { database } = input;
  if (!input.hub) {
    if (input.nodeEnv === 'production')
      return {
        ok: false,
        code: 'production-needs-hub',
        message:
          'restore: this PC runs with NODE_ENV=production (the shop hub), so a plain restore is refused. ' +
          `To replace the hub's database use hub mode: pnpm db:restore -- --hub --file <dump> (${RUNBOOK}).`,
      };
    return { ok: true, mode: 'dev', safetyDump: false, warnings: [] };
  }
  if (input.noAfterRestore)
    return {
      ok: false,
      code: 'after-restore-required',
      message:
        'restore: --no-after-restore is only for a scratch copy; hub mode always runs the after-restore step (order numbers, sign-ins). Nothing was changed.',
    };
  if (input.hubAnswering !== false)
    return {
      ok: false,
      code: 'hub-running',
      message:
        input.hubAnswering === true
          ? `restore: the hub is running (something answers on ${String(input.hubAddress)}): nothing was changed. ` +
            'Stop it first: in PowerShell as an administrator, in the release folder, ' +
            `${STOP}, then run this again (${RUNBOOK}).`
          : 'restore: could not tell whether the hub is running: nothing was changed. Stop the hub and run this again.',
    };
  const typed = typeof input.confirmation === 'string' ? input.confirmation.trim() : undefined;
  if (typed !== database)
    return {
      ok: false,
      code: 'not-confirmed',
      message:
        typed === undefined || typed === ''
          ? `restore: type the database name to confirm, or pass --confirm ${database}: nothing was changed.`
          : `restore: you typed "${typed}" but the database is "${database}": nothing was changed.`,
    };
  const warnings = [];
  if (!input.databaseExists)
    warnings.push(
      `The database ${database} does not exist yet: it is created, and there is nothing to save first.`,
    );
  else if (input.noSafetyDump)
    warnings.push(
      `NO SAFETY DUMP: --no-safety-dump was given, so no dump of the current database ${database} is taken: ` +
        `it is kept only as the renamed database ${database}_before_restore_<time>. Only do this when that database cannot be read.`,
    );
  return {
    ok: true,
    mode: 'hub',
    safetyDump: input.databaseExists && !input.noSafetyDump,
    warnings,
  };
}

/** The name of the copy taken just before a hub restore (kept 30 days by retention). */
export function safetyDumpName(database, stamp) {
  return `pre-restore-${database}_${stamp}.dump`;
}

/** PostgreSQL cuts longer names short, which would make two names the same. */
const MAX_NAME_BYTES = 63;

/**
 * The databases a restore uses besides the target: `scratch` (restored, migrated and checked
 * there first) and `kept` (the name the replaced database is renamed to). Throws, before
 * anything is changed, on a name these scripts would have to quote or that is too long.
 */
export function restoreNames(database, at = new Date()) {
  if (!/^[A-Za-z0-9_]+$/.test(database))
    throw new Error(
      `restore: the database name "${database}" has characters other than letters, digits and _: nothing was changed.`,
    );
  const stamp = at
    .toISOString()
    .replace(/[^0-9]/g, '')
    .slice(0, 14);
  const names = {
    scratch: `${database}_restoring`,
    kept: `${database}_before_restore_${stamp}`,
  };
  for (const name of Object.values(names))
    if (Buffer.byteLength(name) > MAX_NAME_BYTES)
      throw new Error(
        `restore: the database name "${database}" is too long to restore beside (${name} is over ${String(MAX_NAME_BYTES)} characters): nothing was changed.`,
      );
  return names;
}

/**
 * Where the hub would answer: HUB_URL (the monitor's address) and this PC on PORT, both when
 * they differ. Returns [{ host, port, url }].
 */
export function hubProbeTargets(env) {
  const targets = [];
  const add = (u) => {
    const port = u.port === '' ? (u.protocol === 'https:' ? 443 : 80) : Number(u.port);
    const host = u.hostname.replace(/^\[|\]$/g, '');
    if (targets.some((t) => t.host === host && t.port === port)) return;
    targets.push({ host, port, url: `${u.origin}/v1/health` });
  };
  if (env.HUB_URL) add(new URL(env.HUB_URL));
  const scheme = env.HTTPS_PFX_FILE ? 'https' : 'http';
  const port = env.PORT ?? '4000';
  add(new URL(`${scheme}://127.0.0.1:${port}`));
  // URL drops a default port (https on 443): spell it out so the address is unambiguous.
  return targets.map((t) =>
    t.host === '127.0.0.1' && !/:\d+\//.test(t.url)
      ? { ...t, url: t.url.replace('127.0.0.1', `127.0.0.1:${String(t.port)}`) }
      : t,
  );
}

function ago(ms) {
  const minutes = Math.round(ms / 60_000);
  if (minutes < 120) return `${String(minutes)} minutes ago`;
  const hours = Math.round(ms / 3_600_000);
  if (hours < 48) return `${String(hours)} hours ago`;
  return `${String(Math.round(ms / 86_400_000))} days ago`;
}
function size(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024).toFixed(1)} KB`;
}

/** What a dump is: { path, bytes, mtimeMs } as lines for the screen. */
export function describeDump({ path, bytes, mtimeMs }, nowMs) {
  const fromName = backupTimeFromName(basename(path));
  const at = fromName ?? new Date(mtimeMs);
  return [
    `  file:  ${path}`,
    fromName
      ? `  taken ${at.toISOString()} (${ago(nowMs - at.getTime())})`
      : `  file date ${at.toISOString()} (${ago(nowMs - at.getTime())}; the name has no time)`,
    `  size:  ${size(bytes)}`,
  ];
}

/**
 * Printed after a hub restore. The migrations and the after-restore step have already run;
 * `kept` is the replaced database's new name (undefined when there was none).
 */
export function nextSteps(env, kept) {
  const health = env.HUB_URL
    ? `${env.HUB_URL.replace(/\/$/, '')}/v1/health`
    : hubProbeTargets(env)[0].url;
  return [
    'The database is already brought up to this release (pnpm db:migrate ran) and the after-restore step ran.',
    'Next steps (PowerShell as an administrator, in the release folder):',
    `  1. Start the hub, the print service, the backups and the monitor again: ${START}`,
    `  2. Check health: it waits for the hub to answer; or open ${health} and look for "status":"ok".`,
    `  3. Do the checks a backup cannot do: ${RUNBOOK}, section 4.`,
    ...(kept === undefined
      ? []
      : [
          `  4. The replaced database is kept as ${kept}. Once the checks pass, free its disk space (${RUNBOOK}, section 5).`,
        ]),
  ];
}
