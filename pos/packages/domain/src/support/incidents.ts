import {
  CLIENT_ERROR_MESSAGE_MAX,
  CLIENT_ERROR_STACK_MAX,
  type ClientErrorKind,
  type SupportApp,
  type SupportSeverity,
} from '@cassidys/contracts';
import { dropCutNumber, redactTechnicalText } from './redaction';
import { sha256Hex } from './sha256';

/**
 * Support S0 (docs/specifications/SUPPORT_AGENTS.md §4.2): what the hub does with a screen's
 * error report before it keeps it. Pure: no clock, no device, no randomness.
 *
 * - `cleanClientErrorText` / `cleanClientErrorStack`: the privacy step. Every text goes through
 *   `redactTechnicalText` (./redaction), which removes phones, emails, street addresses, card
 *   numbers, secrets and URL queries while keeping file names and line:column numbers.
 * - `incidentFingerprint`: which incident a report belongs to: the app, the kind, the message
 *   with what varies taken out, and the top frames of the stack without line numbers or build
 *   hashes. Minified function names (1 to 3 characters, or a letter-and-digit shape such as
 *   `a1`) change with every build, so such a frame counts by its file name instead. Never the
 *   device, the time, the version or the count.
 * - Every step is linear in the text: it runs on the hub's event loop for every report.
 * - `incidentTitle` and `incidentSeverity`: the plain line staff see, and how urgent it is.
 */

export interface SupportReportText {
  app: SupportApp;
  kind: ClientErrorKind;
  message: string;
  stack?: string | undefined;
  componentStack?: string | undefined;
  frozenMs?: number | undefined;
}

/** A freeze this long or longer is critical: the screen was unusable for half a minute. */
export const FREEZE_CRITICAL_MS = 30_000;
/** How many frames of each stack decide the fingerprint. */
export const FINGERPRINT_FRAMES = 5;

const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** What the redaction leaves in place of what it removed. */
const MARKER = /\[(?:card|phone|email|address|number|secret) removed\]|\[removed\]/g;

/** A message (or a monitor's sentence), cleaned and cut to the stored limit. */
export function cleanClientErrorText(text: string, max = CLIENT_ERROR_MESSAGE_MAX): string {
  return redactTechnicalText(dropCutNumber(text, max)).slice(0, max);
}

/** A JavaScript or React component stack, cleaned and cut to the stored limit. */
export function cleanClientErrorStack(stack: string, max = CLIENT_ERROR_STACK_MAX): string {
  return redactTechnicalText(dropCutNumber(stack, max)).slice(0, max);
}

/** The report with every free text cleaned: what the hub stores and fingerprints. */
export function cleanClientErrorReport<T extends SupportReportText>(report: T): T {
  return {
    ...report,
    message: cleanClientErrorText(report.message),
    ...(report.stack === undefined ? {} : { stack: cleanClientErrorStack(report.stack) }),
    ...(report.componentStack === undefined
      ? {}
      : { componentStack: cleanClientErrorStack(report.componentStack) }),
  };
}

// ---- fingerprint ------------------------------------------------------------------------

const QUOTED_KEEP = 30;

/** The message with what varies between occurrences of one bug taken out. */
export function normalizeIncidentMessage(message: string): string {
  return message
    .replace(MARKER, '#')
    .replace(UUID, '<id>')
    .replace(/\b0x[0-9a-f]+\b/gi, '<id>')
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/\d+/g, '#')
    .replace(/#(?:[.,:/-]?#)+/g, '#')
    .replace(
      /(['"`])([^'"`\n]*)\1/g,
      (_m, q: string, inner: string) => `${q}${inner.slice(0, QUOTED_KEEP)}${q}`,
    )
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

interface Frame {
  fn: string | null;
  file: string | null;
}

const SCRIPT_EXT = /\.(?:m?js|cjs|jsx?|tsx?)$/;

/** A build hash in a file name: `index-BxY12abc.js`, `main.3f2a1b9c.js`. */
function hashLike(segment: string): boolean {
  return (
    segment === '' ||
    /[\d~_]/.test(segment) ||
    (segment.length >= 6 && /[a-z]/.test(segment) && /[A-Z]/.test(segment)) ||
    /^[0-9a-f]{8,}$/i.test(segment)
  );
}

/** `x.js:12:4)` -> `x.js`: the line, column (or what the redaction left) and `)` go. */
function stripLineCol(location: string): string {
  let e = location.length;
  if (location[e - 1] === ')') e--;
  for (;;) {
    let d = e;
    while (d > 0 && /[\d~]/.test(location[d - 1] ?? '')) d--;
    if (d < e && d > 0 && location[d - 1] === ':') e = d - 1;
    else break;
  }
  const q = location.indexOf('?');
  return location.slice(0, q >= 0 && q < e ? q : e);
}

function fileOf(location: string): string | null {
  const path = stripLineCol(location).trim();
  if (path === '') return null;
  const base = path.split(/[/\\]/).pop() ?? '';
  const ext = SCRIPT_EXT.exec(base)?.[0] ?? '';
  const segments = base.slice(0, base.length - ext.length).split(/[-.]/);
  const [head = '', ...rest] = segments;
  const kept = [head.replace(/\d+/g, '#'), ...rest.filter((s) => !hashLike(s))];
  return kept.join('-') + ext;
}

/** Elements React names in a component stack: short, but real names. */
const HOST_TAGS = new Set([
  'a',
  'b',
  'i',
  'p',
  'em',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'li',
  'ol',
  'ul',
  'tr',
  'td',
  'th',
  'dl',
  'dt',
  'dd',
  'div',
  'nav',
  'img',
  'svg',
  'pre',
  'col',
]);

/** A minifier's name: 1 to 3 characters, or a letter or two and a digit or few (`a1`, `Xe2`). */
export function isMinifiedName(name: string, hostTagsAllowed = false): boolean {
  const last = name.slice(name.lastIndexOf('.') + 1);
  if (hostTagsAllowed && HOST_TAGS.has(last)) return false;
  return last.length <= 3 || /^[A-Za-z_$]{1,2}\d{1,3}$/.test(last);
}

function fnOf(raw: string, componentStack: boolean): string | null {
  let fn = raw.trim();
  if (fn.startsWith('async ')) fn = fn.slice(6);
  if (fn.startsWith('new ')) fn = fn.slice(4);
  const as = fn.indexOf(' [as ');
  if (as >= 0 && fn.endsWith(']')) fn = fn.slice(0, as);
  fn = fn.trim();
  if (fn === '' || fn.includes('~') || /^(?:Object\.)?<anonymous>$/.test(fn)) return null;
  return isMinifiedName(fn, componentStack) ? null : fn;
}

function looksLikeLocation(text: string): boolean {
  return /[/\\]|:(?:\d+|~)|<anonymous>|native/.test(text);
}

function parseFrame(line: string, componentStack: boolean): Frame | null {
  const trimmed = line.trim();
  if (/^at\s/.test(trimmed)) {
    const rest = trimmed.slice(3).trim();
    const open = rest.endsWith(')') ? rest.indexOf(' (') : -1;
    if (open >= 0)
      return {
        fn: fnOf(rest.slice(0, open), componentStack),
        file: fileOf(rest.slice(open + 2, -1)),
      };
    if (looksLikeLocation(rest)) return { fn: null, file: fileOf(rest) };
    return { fn: fnOf(rest, componentStack), file: null };
  }
  const at = trimmed.indexOf('@');
  if (at >= 0 && !/\s/.test(trimmed.slice(0, at)) && looksLikeLocation(trimmed.slice(at + 1)))
    return { fn: fnOf(trimmed.slice(0, at), componentStack), file: fileOf(trimmed.slice(at + 1)) };
  return null;
}

/**
 * The top frames, each as its function name, or (an anonymous or minified one) its file name
 * without the build hash. Line and column numbers never count. In a component stack, React's
 * short element names (`div`, `li`) are real names.
 */
export function incidentFrames(
  stack: string | undefined,
  max = FINGERPRINT_FRAMES,
  componentStack = false,
): string[] {
  if (stack === undefined) return [];
  const frames: string[] = [];
  for (const line of stack.replace(MARKER, '~').split('\n')) {
    const frame = parseFrame(line, componentStack);
    const token = frame?.fn ?? frame?.file;
    if (token === undefined || token === null) continue;
    frames.push(token);
    if (frames.length >= max) break;
  }
  return frames;
}

/**
 * One fingerprint per distinct problem: `screen:<sha-256>`. Call it on the cleaned report
 * (the hub never keeps the raw one); it gives the same answer on the raw one for ordinary
 * errors, since what the cleaning removes is what varies.
 */
export function incidentFingerprint(report: SupportReportText): string {
  const key = [
    // v2: minified names count by their file (2026-11-16).
    'v2',
    report.app,
    report.kind,
    normalizeIncidentMessage(report.message),
    incidentFrames(report.stack).join('|'),
    incidentFrames(report.componentStack, FINGERPRINT_FRAMES, true).join('|'),
  ].join('\n');
  return `screen:${sha256Hex(key)}`;
}

// ---- title and severity ----------------------------------------------------------------

/**
 * A short plain title for one of the monitor's checks (services/worker/src/monitor/checks.ts,
 * packages/database/src/monitoring/checks.ts). The check's own sentence, which can be long and
 * quote numbers, is the incident's detail.
 */
const MONITOR_TITLES: Readonly<Record<string, string>> = {
  hub: 'The hub is not answering',
  'hub-loop': 'The hub is running slowly',
  database: 'The database is not answering',
  'database-queries': 'A database request is stuck',
  outbox: 'Changes are waiting to be sent',
  pins: 'Many wrong PINs',
  disk: "The hub's disk is nearly full",
  backups: 'Backups are behind',
  'restore-drill': 'The nightly restore check failed',
  screens: 'A screen has stopped checking in',
};

export function monitorIncidentTitle(checkId: string): string {
  if (checkId.startsWith('kitchen:')) return 'A kitchen printer needs attention';
  return Object.hasOwn(MONITOR_TITLES, checkId)
    ? (MONITOR_TITLES[checkId] ?? 'A check on the hub is failing')
    : 'A check on the hub is failing';
}

/** What staff call each app. */
export const SUPPORT_APP_PLACES: Readonly<Record<SupportApp, string>> = {
  POS: 'order screen',
  KDS: 'kitchen screen',
  ADMIN: 'back office',
  DRIVER: 'driver page',
};

export function incidentTitle(
  report: Pick<SupportReportText, 'app' | 'kind' | 'frozenMs'>,
): string {
  const place = SUPPORT_APP_PLACES[report.app];
  switch (report.kind) {
    case 'CRASH':
      return `The ${place} crashed`;
    case 'FREEZE': {
      if (report.frozenMs === undefined) return `The ${place} stopped responding`;
      const seconds = Math.max(1, Math.round(report.frozenMs / 1000));
      return `The ${place} stopped responding for ${String(seconds)} second${seconds === 1 ? '' : 's'}`;
    }
    case 'ERROR':
    case 'REJECTION':
      return `An error on the ${place}`;
  }
}

export function incidentSeverity(
  report: Pick<SupportReportText, 'kind' | 'frozenMs'>,
): SupportSeverity {
  if (report.kind === 'CRASH') return 'critical';
  if (report.kind === 'FREEZE' && (report.frozenMs ?? 0) >= FREEZE_CRITICAL_MS) return 'critical';
  return 'warning';
}

/** The higher of two severities: an incident's severity only ever rises. */
export function higherSeverity(a: SupportSeverity, b: SupportSeverity): SupportSeverity {
  return a === 'critical' || b === 'critical' ? 'critical' : 'warning';
}
