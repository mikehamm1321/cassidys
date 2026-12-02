import {
  closeSync,
  createReadStream,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type { AlertNotification, AlertState } from '@cassidys/domain';
import { filesForWindow, rotationGeneration, type LogFile } from './plan';

/**
 * Support S0 `hub:diagnose`: reading the hub's files without ever holding more than a bounded
 * amount. Every file is streamed line by line; a reader stops at its byte budget and says so.
 * All file access goes through `DiagnoseFs`, so tests need no real hub logs. Nothing here
 * writes, except `writeAtomic` (the bundle itself).
 */
export interface DiagnoseFs {
  /** File names in a folder; [] when it does not exist. */
  list(dir: string): string[];
  /** Size and modification time of a file; undefined when missing (or not a file). */
  stat(path: string): { size: number; mtimeMs: number } | undefined;
  /** The file's bytes from `start`, in chunks. */
  chunks(path: string, start: number): AsyncIterable<Uint8Array>;
  /** Write `text` to `path` atomically: a temporary name in the same folder, then rename. */
  writeAtomic(path: string, text: string): void;
}

export const nodeDiagnoseFs: DiagnoseFs = {
  list: (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return [];
    }
  },
  stat: (path) => {
    try {
      const s = statSync(path);
      return s.isFile() ? { size: s.size, mtimeMs: s.mtimeMs } : undefined;
    } catch {
      return undefined;
    }
  },
  chunks: (path, start) => createReadStream(path, { start, highWaterMark: 64 * 1024 }),
  writeAtomic: (path, text) => {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${String(process.pid)}.writing`;
    try {
      const fd = openSync(temporary, 'w');
      try {
        writeSync(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, path);
    } catch (error) {
      try {
        unlinkSync(temporary);
      } catch {
        // nothing was left behind
      }
      throw error;
    }
  },
};

/** One line longer than this is skipped, never held whole. */
export const DIAGNOSE_LINE_MAX_CHARS = 64 * 1024;

/** Budgets (bytes). hub.log and printing.log rotate at 20 MB, 10 files kept. */
export const DIAGNOSE_BUDGETS = {
  /** Read from hub.log and printing.log files together. */
  logReadBytes: 96 * 1024 * 1024,
  /** Kept of their lines in the window (the bundle shows at most 36,000 characters). */
  logKeepBytes: 2 * 1024 * 1024,
  /** Read from the end of alerts.jsonl (the hourly task keeps 5,000 lines). */
  alertsReadBytes: 8 * 1024 * 1024,
  /** Read from the end of releases.log and releases.log.1 each. */
  releasesReadBytes: 4 * 1024 * 1024,
  /** monitor-state.json is read only when smaller than this. */
  stateMaxBytes: 1024 * 1024,
};

export interface ReadReport {
  /** Bytes read. */
  bytes: number;
  lines: number;
  /** Lines over DIAGNOSE_LINE_MAX_CHARS, skipped. */
  longLines: number;
  /** Stopped at the byte budget before the end of the file. */
  stopped: boolean;
}

/**
 * Streams `path` from `start` and hands each line (without its line ending) to `onLine`.
 * Stops after `budgetBytes` (the line cut by the budget is not handed on) or when `onLine`
 * returns false. When `start` is not 0 the first line is skipped: it is most likely the end
 * of a line.
 */
export async function forEachLine(
  fs: DiagnoseFs,
  path: string,
  o: { start?: number; budgetBytes: number; onLine: (line: string) => boolean | undefined },
): Promise<ReadReport> {
  const report: ReadReport = { bytes: 0, lines: 0, longLines: 0, stopped: false };
  const decoder = new StringDecoder('utf8');
  const start = o.start ?? 0;
  let pending = '';
  let skipping = start > 0;
  let done = false;
  /** False when the caller wants no more lines. */
  const take = (line: string): boolean => {
    report.lines += 1;
    return o.onLine(line.endsWith('\r') ? line.slice(0, -1) : line) !== false;
  };
  for await (const chunk of fs.chunks(path, start)) {
    let piece = chunk;
    if (report.bytes + piece.length > o.budgetBytes) {
      piece = piece.subarray(0, Math.max(0, o.budgetBytes - report.bytes));
      report.stopped = true;
    }
    report.bytes += piece.length;
    const text = decoder.write(Buffer.from(piece.buffer, piece.byteOffset, piece.length));
    let from = 0;
    for (;;) {
      const nl = text.indexOf('\n', from);
      if (nl === -1) {
        if (!skipping) pending += text.slice(from);
        if (pending.length > DIAGNOSE_LINE_MAX_CHARS) {
          pending = '';
          skipping = true;
          report.longLines += 1;
        }
        break;
      }
      if (skipping) skipping = false;
      else if (!take(pending + text.slice(from, nl))) {
        done = true;
        break;
      }
      pending = '';
      from = nl + 1;
    }
    if (done || report.stopped) break;
  }
  if (!done && !report.stopped && !skipping) {
    const rest = pending + decoder.end();
    if (rest.length > 0) take(rest);
  }
  return report;
}

// ---- log lines in the window ----------------------------------------------------------------

const TEXT_TIME =
  /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?)(Z|[+-]\d{2}:?\d{2})?\]?/;
/** A time written without an offset is local to the shop: up to this far from UTC. */
const NO_OFFSET_SLACK_MS = 15 * 60 * 60_000;
/** Lines this close outside the window are kept too; the bundle cuts exactly. */
const LINE_SLACK_MS = 60_000;

function isoTime(text: string): { ms: number; exact: boolean } | undefined {
  const m = TEXT_TIME.exec(text.trim());
  if (m === null) return undefined;
  const exact = m[2] !== undefined;
  const ms = Date.parse(`${(m[1] ?? '').replace(' ', 'T')}${exact ? (m[2] ?? '') : 'Z'}`);
  return Number.isNaN(ms) ? undefined : { ms, exact };
}

/**
 * When a log line was written, roughly, for choosing what to keep: a pino line's `time`
 * (epoch ms or ISO), `checkedAt` or `at`; a text line's leading ISO time. Undefined when
 * there is none (the bundle could not place it either).
 */
export function lineTime(line: string): { ms: number; exact: boolean } | undefined {
  const trimmed = line.trim();
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = undefined;
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      for (const key of ['time', 'checkedAt', 'at']) {
        const value = Object.hasOwn(record, key) ? record[key] : undefined;
        if (typeof value === 'number' && Number.isFinite(value) && key === 'time')
          return { ms: value, exact: true };
        if (typeof value === 'string') {
          const t = isoTime(value);
          if (t !== undefined) return t;
        }
      }
      return undefined;
    }
  }
  return isoTime(trimmed);
}

export function inWindowRoughly(
  t: { ms: number; exact: boolean },
  window: { start: number; end: number },
): boolean {
  const slack = t.exact ? LINE_SLACK_MS : NO_OFFSET_SLACK_MS;
  return t.ms >= window.start - slack && t.ms <= window.end + slack;
}

export interface LogReading {
  source: 'hub' | 'printing';
  lines: string[];
  /** Files read, oldest first, with what happened. */
  files: { name: string; report: ReadReport }[];
  /** Rotated files that could not overlap the window and were not opened. */
  skippedFiles: number;
  linesOutsideWindow: number;
  linesWithoutTime: number;
  /** A budget ran out: the reading stopped early. */
  stoppedFor?: 'reading' | 'keeping';
}

/**
 * The lines of `<dir>/<source>.log` and its rotated files that fall in (about) the window.
 * Shares `budget` with the other log: reading and keeping stop when it runs out.
 */
export async function readLogWindow(
  fs: DiagnoseFs,
  dir: string,
  source: 'hub' | 'printing',
  window: { start: number; end: number },
  budget: { readBytes: number; keepBytes: number },
): Promise<LogReading> {
  const base = `${source}.log`;
  const files: LogFile[] = [];
  for (const name of fs.list(dir)) {
    const generation = rotationGeneration(base, name);
    if (generation === undefined) continue;
    const stat = fs.stat(join(dir, name));
    if (stat !== undefined) files.push({ name, generation, mtimeMs: stat.mtimeMs });
  }
  const picked = filesForWindow(files, window);
  const reading: LogReading = {
    source,
    lines: [],
    files: [],
    skippedFiles: files.length - picked.length,
    linesOutsideWindow: 0,
    linesWithoutTime: 0,
  };
  for (const file of picked) {
    if (budget.readBytes <= 0 || budget.keepBytes <= 0) {
      reading.stoppedFor ??= budget.readBytes <= 0 ? 'reading' : 'keeping';
      break;
    }
    const report = await forEachLine(fs, join(dir, file.name), {
      budgetBytes: budget.readBytes,
      onLine: (line) => {
        const t = lineTime(line);
        if (t === undefined) reading.linesWithoutTime += 1;
        else if (!inWindowRoughly(t, window)) reading.linesOutsideWindow += 1;
        else {
          const size = Buffer.byteLength(line);
          if (size > budget.keepBytes) {
            budget.keepBytes = 0;
            reading.stoppedFor = 'keeping';
            return false;
          }
          budget.keepBytes -= size;
          reading.lines.push(line);
        }
        return undefined;
      },
    });
    budget.readBytes -= report.bytes;
    if (report.stopped) reading.stoppedFor = 'reading';
    reading.files.push({ name: file.name, report });
    if (reading.stoppedFor !== undefined) break;
  }
  return reading;
}

// ---- the monitor's files and releases.log ---------------------------------------------------

export interface TailReading<T> {
  items: T[];
  /** Missing file. */
  missing: boolean;
  /** Only the end of the file was read (it is larger than the budget). */
  tailOnly: boolean;
  unreadable: number;
}

/** The last `budgetBytes` of a file, line by line (the start of a large file is not read). */
async function readTail(
  fs: DiagnoseFs,
  path: string,
  budgetBytes: number,
  onLine: (line: string) => void,
): Promise<{ missing: boolean; tailOnly: boolean }> {
  const stat = fs.stat(path);
  if (stat === undefined) return { missing: true, tailOnly: false };
  const start = Math.max(0, stat.size - budgetBytes);
  await forEachLine(fs, path, {
    start,
    budgetBytes,
    onLine: (line) => {
      onLine(line);
      return undefined;
    },
  });
  return { missing: false, tailOnly: start > 0 };
}

/** alerts.jsonl: the alerts, newest kept, at most `maxItems`. */
export async function readAlerts(
  fs: DiagnoseFs,
  path: string,
  budgetBytes = DIAGNOSE_BUDGETS.alertsReadBytes,
  maxItems = 10_000,
): Promise<TailReading<AlertNotification>> {
  const items: AlertNotification[] = [];
  let unreadable = 0;
  const r = await readTail(fs, path, budgetBytes, (line) => {
    if (line.trim() === '') return;
    try {
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        unreadable += 1;
        return;
      }
      items.push(parsed as AlertNotification);
      if (items.length > maxItems) items.shift();
    } catch {
      unreadable += 1;
    }
  });
  return { items, ...r, unreadable };
}

const RELEASE_LINE = /\b(?:upgrade|rollback) from \S+ to \S+ done\b/;

/** releases.log and releases.log.1: the completed upgrades and rollbacks, the last `maxItems`. */
export async function readReleases(
  fs: DiagnoseFs,
  path: string,
  budgetBytes = DIAGNOSE_BUDGETS.releasesReadBytes,
  maxItems = 200,
): Promise<TailReading<string>> {
  const items: string[] = [];
  let missing = true;
  let tailOnly = false;
  // Older first, so the newest are the ones kept.
  for (const file of [`${path}.1`, path]) {
    const r = await readTail(fs, file, budgetBytes, (line) => {
      if (!RELEASE_LINE.test(line)) return;
      items.push(line);
      if (items.length > maxItems) items.shift();
    });
    if (!r.missing) missing = false;
    if (r.tailOnly) tailOnly = true;
  }
  return { items, missing, tailOnly, unreadable: 0 };
}

/** monitor-state.json; undefined when missing or too large to be a state file. */
export async function readMonitorState(
  fs: DiagnoseFs,
  path: string,
  maxBytes = DIAGNOSE_BUDGETS.stateMaxBytes,
): Promise<{ state?: AlertState; note?: string }> {
  const stat = fs.stat(path);
  if (stat === undefined) return { note: 'monitor-state.json: not found' };
  if (stat.size > maxBytes)
    return { note: 'monitor-state.json: larger than a state file can be, not read' };
  const parts: string[] = [];
  await forEachLine(fs, path, {
    budgetBytes: maxBytes,
    onLine: (line) => {
      parts.push(line);
      return undefined;
    },
  });
  try {
    return { state: JSON.parse(parts.join('\n')) as AlertState };
  } catch {
    // The bundle says "unreadable" for a state without alerts.
    return { state: {} as AlertState, note: 'monitor-state.json: unreadable' };
  }
}
