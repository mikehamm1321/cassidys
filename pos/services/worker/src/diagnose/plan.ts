import { join } from 'node:path';
import { EVIDENCE_WINDOW_MINUTES } from '@cassidys/domain';

/**
 * Support S0 `pnpm hub:diagnose` (SUPPORT_AGENTS.md §4.2): the pure parts. Which arguments,
 * which log files can hold lines of the incident's window, where the file goes.
 */

export const DIAGNOSE_USAGE =
  'usage: pnpm hub:diagnose -- <incident id> [--out <folder>] [--minutes N] [--print]';

/** Exit codes, as the runbook lists them. */
export const DIAGNOSE_EXIT = {
  ok: 0,
  /** The bundle was refused: something personal or secret was left in it. Nothing written. */
  refused: 1,
  /** No incident with that id at this shop (or not an id at all). */
  unknownIncident: 2,
  /** The hub database does not answer (or DATABASE_URL is not set). */
  noDatabase: 3,
  /** The location (LOCATION_ID) is not in the database. */
  noLocation: 4,
  /** Writing the file failed (disk full, no permission). */
  writeFailed: 5,
  usage: 64,
} as const;

export interface DiagnoseArgs {
  incidentId: string;
  /** Folder for the file; default `<logs folder>/support`. */
  out?: string;
  /** Minutes either side of the incident (default EVIDENCE_WINDOW_MINUTES). */
  minutes: number;
  /** Also print the bundle on the console. */
  print: boolean;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const DIAGNOSE_MAX_MINUTES = 24 * 60;

/** Arguments, or a plain sentence saying what is wrong (and which exit code it means). */
export function parseDiagnoseArgs(
  argv: readonly string[],
): { ok: true; args: DiagnoseArgs } | { ok: false; error: string; exit: number } {
  let id: string | undefined;
  let out: string | undefined;
  let minutes = EVIDENCE_WINDOW_MINUTES;
  let print = false;
  const usage = (error: string) => ({ ok: false as const, error, exit: DIAGNOSE_EXIT.usage });
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? '';
    // pnpm passes the `--` of `pnpm hub:diagnose -- <id>` through.
    if (arg === '--') continue;
    if (arg === '--print') print = true;
    else if (arg === '--out' || arg === '--minutes') {
      const value = argv[i + 1];
      if (value === undefined || value === '' || value.startsWith('--'))
        return usage(`${arg} needs a value.`);
      i += 1;
      if (arg === '--out') out = value;
      else {
        const n = Number(value);
        if (!/^\d+$/.test(value) || !Number.isInteger(n) || n > DIAGNOSE_MAX_MINUTES)
          return usage(
            `--minutes must be a whole number from 0 to ${String(DIAGNOSE_MAX_MINUTES)}.`,
          );
        minutes = n;
      }
    } else if (arg.startsWith('--')) return usage(`Unknown option ${arg}.`);
    else if (id !== undefined) return usage('Give one incident id.');
    else id = arg;
  }
  if (id === undefined) return usage('Give the incident id (from the Support tab).');
  if (!UUID.test(id))
    return {
      ok: false,
      error: 'That is not an incident id: copy it from the incident in the Support tab.',
      exit: DIAGNOSE_EXIT.unknownIncident,
    };
  return {
    ok: true,
    args: { incidentId: id.toLowerCase(), ...(out === undefined ? {} : { out }), minutes, print },
  };
}

/** The bundle's own window (domain buildEvidenceBundle): read files for exactly this span. */
export function evidenceWindow(
  firstAt: number,
  lastAt: number,
  minutes: number,
): { start: number; end: number } {
  const ms = minutes * 60_000;
  return { start: (lastAt - firstAt < ms ? firstAt : lastAt) - ms, end: lastAt + ms };
}

export interface LogFile {
  /** The file name: `hub.log`, `hub.log.1` … */
  name: string;
  /** 0 for the file being written, n for `<name>.n` (higher is older). */
  generation: number;
  mtimeMs: number;
}

/** `hub.log` -> 0, `hub.log.3` -> 3, anything else undefined. */
export function rotationGeneration(base: string, name: string): number | undefined {
  if (name === base) return 0;
  if (!name.startsWith(`${base}.`)) return undefined;
  const rest = name.slice(base.length + 1);
  return /^[1-9]\d{0,3}$/.test(rest) ? Number(rest) : undefined;
}

/** Slack on file times: a line is written a moment before its file's time changes. */
export const FILE_TIME_SLACK_MS = 60_000;

/**
 * Of one log and its rotated files (scripts/hub/logs.mjs: `hub.log`, `hub.log.1` …, a higher
 * number is older), the ones that can hold lines of the window, oldest first. A file holds the
 * lines written after the next older file's last write and up to its own: it can overlap the
 * window when its own time is at or after the start, and the next older one's at or before the
 * end. Rotation numbers are trusted for the order, not file times (copying a folder resets them).
 */
export function filesForWindow(
  files: readonly LogFile[],
  window: { start: number; end: number },
  slackMs = FILE_TIME_SLACK_MS,
): LogFile[] {
  const sorted = [...files].sort((a, b) => a.generation - b.generation);
  const picked: LogFile[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const file = sorted[i];
    if (file === undefined) continue;
    const older = sorted[i + 1];
    const endsAfterStart = file.mtimeMs >= window.start - slackMs;
    const beginsBeforeEnd = older === undefined || older.mtimeMs <= window.end + slackMs;
    if (endsAfterStart && beginsBeforeEnd) picked.push(file);
  }
  return picked.reverse();
}

/** Where the bundle is written. The id is a checked UUID, so it cannot leave the folder. */
export function outputPath(folder: string, incidentId: string): string {
  if (!UUID.test(incidentId)) throw new Error('not an incident id');
  return join(folder, `incident-${incidentId.toLowerCase()}.txt`);
}
