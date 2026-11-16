/**
 * Log lines for the evidence bundle. A pino JSON line becomes one compact line with a fixed
 * allowlist of fields; every other field is dropped, never dumped. Any other line is kept as
 * text, cut to a few hundred characters. All text goes through the injected cleaner.
 */
import { flatten, isRecord, iso, own, readEpochMs, readIsoTime, shorten, type Line } from './text';

export type LogSource = 'hub' | 'printing';

/** pino's numeric levels. */
const LEVEL_NAMES: Record<number, string> = {
  10: 'TRACE',
  20: 'DEBUG',
  30: 'INFO',
  40: 'WARN',
  50: 'ERROR',
  60: 'FATAL',
};
const LEVEL_NUMBERS: Record<string, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  warning: 40,
  error: 50,
  fatal: 60,
};
export const WARN_LEVEL = 40;

/** Lines that are not JSON count as warnings when they say so. */
const TEXT_PROBLEM =
  /\b(?:warn|warning|error|err|fatal|exception|unhandled|failed|crash(?:ed)?)\b/i;
/** A leading timestamp on a plain text line, optionally in brackets. */
const TEXT_TIME =
  /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:?\d{2})?)\]?\s*/;

export const ERR_STACK_LINES = 5;

export interface ParsedLogLine {
  time: number;
  level: number;
  source: LogSource;
  line: Line;
}

export interface LogLineContext {
  source: LogSource;
  /** Cleans one piece of free text (already stripped of control characters by the caller). */
  clean: (text: string) => string;
  /** For plain text lines (characters). */
  textLineMax: number;
  /** For a rendered JSON line (characters). */
  jsonLineMax: number;
  timeZone?: string | undefined;
}

/** Fields kept from a JSON line, in the order they are shown. Each says where it is read. */
const ALLOWED: readonly { label: string; paths: readonly (readonly string[])[] }[] = [
  { label: 'reqId', paths: [['reqId']] },
  { label: 'method', paths: [['method'], ['req', 'method']] },
  { label: 'url', paths: [['url'], ['req', 'url']] },
  { label: 'statusCode', paths: [['statusCode'], ['res', 'statusCode']] },
  { label: 'responseTime', paths: [['responseTime']] },
  { label: 'event', paths: [['event']] },
  { label: 'jobId', paths: [['jobId']] },
  { label: 'printerId', paths: [['printerId']] },
  { label: 'checkId', paths: [['checkId']] },
  { label: 'state', paths: [['state']] },
  { label: 'status', paths: [['status']] },
  { label: 'version', paths: [['version']] },
  {
    label: 'err.type',
    paths: [
      ['err', 'type'],
      ['error', 'type'],
    ],
  },
  {
    label: 'err.code',
    paths: [
      ['err', 'code'],
      ['error', 'code'],
    ],
  },
  {
    label: 'err.message',
    paths: [
      ['err', 'message'],
      ['error', 'message'],
    ],
  },
  {
    label: 'err.stack',
    paths: [
      ['err', 'stack'],
      ['error', 'stack'],
    ],
  },
];

function at(record: Record<string, unknown>, path: readonly string[]): unknown {
  let value: unknown = record;
  for (const key of path) {
    if (!isRecord(value)) return undefined;
    value = own(value, key);
  }
  return value;
}

/** A path without its query or fragment: a query can hold a customer's phone search. */
export function pathOnly(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

function quote(value: string): string {
  return /^[^\s"=|]+$/.test(value) ? value : `"${value.replace(/"/g, "'")}"`;
}

function readLevel(value: unknown): number {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 100)
    return value;
  if (typeof value === 'string') return LEVEL_NUMBERS[value.toLowerCase()] ?? 30;
  return 30;
}

function levelName(level: number): string {
  return LEVEL_NAMES[level] ?? `L${String(level)}`;
}

function readTime(record: Record<string, unknown>, timeZone?: string): number | undefined {
  const time = own(record, 'time');
  return (
    readEpochMs(time) ??
    readIsoTime(time, timeZone) ??
    readIsoTime(own(record, 'checkedAt'), timeZone) ??
    readIsoTime(own(record, 'at'), timeZone)
  );
}

function renderJson(
  record: Record<string, unknown>,
  time: number,
  ctx: LogLineContext,
): ParsedLogLine {
  const level = readLevel(own(record, 'level'));
  const fields: string[] = [];
  for (const field of ALLOWED) {
    let value: unknown;
    for (const path of field.paths) {
      value = at(record, path);
      if (value !== undefined) break;
    }
    if (typeof value === 'number' || typeof value === 'boolean') {
      if (typeof value === 'number' && !Number.isFinite(value)) continue;
      fields.push(`${field.label}=${String(value)}`);
    } else if (typeof value === 'string') {
      let text = value;
      if (field.label === 'url') text = pathOnly(text);
      if (field.label === 'err.stack')
        text = text
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l.length > 0)
          .slice(0, ERR_STACK_LINES)
          .join(' | ');
      const cleaned = flatten(ctx.clean(text));
      if (cleaned.length > 0) fields.push(`${field.label}=${quote(cleaned)}`);
    }
  }
  const msg = own(record, 'msg');
  const message = typeof msg === 'string' ? flatten(ctx.clean(msg)) : '';
  const head = `${iso(time)} ${ctx.source} ${levelName(level)}`;
  const text = `${head}${message.length > 0 ? ` ${message}` : ''}${fields.length > 0 ? ` | ${fields.join(' ')}` : ''}`;
  return { time, level, source: ctx.source, line: shorten(text, ctx.jsonLineMax) };
}

/**
 * One raw log line, or `undefined` when its time cannot be read (the caller counts it).
 * Never throws for what is in the line.
 */
export function readLogLine(raw: unknown, ctx: LogLineContext): ParsedLogLine | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      parsed = undefined;
    }
    if (isRecord(parsed)) {
      const time = readTime(parsed, ctx.timeZone);
      return time === undefined ? undefined : renderJson(parsed, time, ctx);
    }
  }
  const m = TEXT_TIME.exec(trimmed);
  if (m === null) return undefined;
  const time = readIsoTime(m[1], ctx.timeZone);
  if (time === undefined) return undefined;
  const rest = flatten(ctx.clean(trimmed.slice(m[0].length)));
  const level = TEXT_PROBLEM.test(rest) ? WARN_LEVEL : 30;
  const shown = shorten(rest, ctx.textLineMax);
  return {
    time,
    level,
    source: ctx.source,
    line: {
      text: `${iso(time)} ${ctx.source} ${shown.text}`,
      ...(shown.full === undefined ? {} : { full: shown.full }),
    },
  };
}
