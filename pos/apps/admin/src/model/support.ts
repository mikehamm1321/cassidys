import type {
  SupportApp,
  SupportIncident,
  SupportIncidentDetail,
  SupportSeverity,
} from '@cassidys/contracts';
import { formatShopDateTime, formatShopTime, shopDateOf, type Instant } from './shop-time';

/**
 * Support, step S0: the words the back office's Support tab uses for the incidents the hub
 * keeps. The hub gives each incident its title and detail; everything said around them here
 * (how often, where, when, by whom) is written for the owner, who is not a programmer.
 * Pure functions: times are read on the shop's clock, `now` is always passed in.
 */

type HistoryEntry = SupportIncidentDetail['history'][number];

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const toMs = (instant: Instant): number =>
  instant instanceof Date
    ? instant.getTime()
    : typeof instant === 'number'
      ? instant
      : Date.parse(instant);

const plural = (n: number, one: string, many: string) => `${String(n)} ${n === 1 ? one : many}`;

const dayFormatters = new Map<string, Intl.DateTimeFormat>();
/** "Nov 9" on the shop's clock. */
function shopDay(instant: Instant, timeZone: string): string {
  let f = dayFormatters.get(timeZone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone });
    dayFormatters.set(timeZone, f);
  }
  return f.format(toMs(instant));
}

/** Calendar days between two instants on the shop's clock (0 = the same day). */
function shopDaysBetween(earlier: Instant, later: Instant, timeZone: string): number {
  const a = Date.parse(`${shopDateOf(earlier, timeZone)}T00:00:00Z`);
  const b = Date.parse(`${shopDateOf(later, timeZone)}T00:00:00Z`);
  return Math.round((b - a) / DAY);
}

/**
 * How long ago, in plain words: "just now" under a minute (and for a clock a little ahead),
 * then minutes, hours, days, and after a week the date ("on Nov 9").
 */
export function relativeTime(at: Instant, now: Instant, timeZone: string): string {
  const ago = toMs(now) - toMs(at);
  if (ago < MINUTE) return 'just now';
  if (ago < HOUR) return `${plural(Math.floor(ago / MINUTE), 'minute', 'minutes')} ago`;
  if (ago < DAY) return `${plural(Math.floor(ago / HOUR), 'hour', 'hours')} ago`;
  if (ago < 7 * DAY) return `${plural(Math.floor(ago / DAY), 'day', 'days')} ago`;
  return `on ${shopDay(at, timeZone)}`;
}

/** The exact time: "6:42 PM" today, "Nov 9, 2026, 6:42 PM" on another day. */
export function exactTime(at: Instant, now: Instant, timeZone: string): string {
  return shopDaysBetween(at, now, timeZone) === 0
    ? formatShopTime(at, timeZone)
    : formatShopDateTime(at, timeZone);
}

/**
 * How many times, and since when (the count is for the incident's whole life):
 * "Once today", "Once yesterday", "Once on Nov 9", "3 times today", "3 times since yesterday",
 * "12 times since Nov 9".
 */
export function countText(count: number, firstAt: Instant, now: Instant, timeZone: string): string {
  const days = shopDaysBetween(firstAt, now, timeZone);
  if (count === 1) {
    if (days <= 0) return 'Once today';
    if (days === 1) return 'Once yesterday';
    return `Once on ${shopDay(firstAt, timeZone)}`;
  }
  const times = `${String(count)} times`;
  if (days <= 0) return `${times} today`;
  if (days === 1) return `${times} since yesterday`;
  return `${times} since ${shopDay(firstAt, timeZone)}`;
}

/**
 * Where it was seen: "on Counter 1", "on Counter 1 and Counter 2", "on Counter 1 and 2 others".
 * The hub lists at most 10 devices; `deviceCount` is how many in all. A monitor check has no
 * device: it was found by the hub itself.
 */
export function devicesText(
  incident: Pick<SupportIncident, 'source' | 'devices' | 'deviceCount'>,
): string {
  const total = Math.max(incident.deviceCount, incident.devices.length);
  const names = incident.devices.map((d) => (d.name.trim() === '' ? 'an unnamed screen' : d.name));
  if (total === 0) {
    return incident.source === 'MONITOR'
      ? "found by the hub's own checks"
      : 'on a screen the hub did not name';
  }
  const [first, second] = names;
  if (first === undefined) return `on ${plural(total, 'screen', 'screens')}`;
  if (total === 1) return `on ${first}`;
  if (total === 2 && second !== undefined) return `on ${first} and ${second}`;
  return `on ${first} and ${plural(total - 1, 'other', 'others')}`;
}

export const ROW_HINT_MAX = 90;

/**
 * A short line of the error's own words under the title, so two different errors on one
 * screen ("An error on the order screen", twice) can be told apart in the list. Only for
 * what a screen reported: a monitor incident's title already says what it is, and a freeze
 * has no message.
 */
export function rowHint(incident: SupportIncident): string | undefined {
  if (incident.source !== 'SCREEN' || incident.kind === 'FREEZE') return undefined;
  const text = incident.detail.replace(/\s+/g, ' ').trim();
  if (text === '') return undefined;
  return text.length <= ROW_HINT_MAX ? text : `${text.slice(0, ROW_HINT_MAX - 1).trimEnd()}…`;
}

/** The row's line under the title: "3 times today on Counter 1 and Counter 2". */
export function summaryLine(incident: SupportIncident, now: Instant, timeZone: string): string {
  const count = countText(incident.count, incident.firstAt, now, timeZone);
  const where = devicesText(incident);
  // A comma where two phrases would run together ("Once on Nov 9, on Office PC").
  const sep = where.startsWith('found') || count.startsWith('Once on') ? ', ' : ' ';
  return `${count}${sep}${where}`;
}

export const SEVERITY_WORD: Record<SupportSeverity, string> = {
  critical: 'Critical',
  warning: 'Warning',
};

const APP_NAME: Record<SupportApp, string> = {
  POS: 'POS',
  KDS: 'Kitchen screen',
  ADMIN: 'Back office',
  DRIVER: 'Driver app',
};

/** "POS version 1.4.2", "Version 1.4.2", or undefined when the hub knows neither. */
export function versionText(
  incident: Pick<SupportIncident, 'app' | 'appVersion'>,
): string | undefined {
  const app = incident.app === null ? undefined : APP_NAME[incident.app];
  const version =
    incident.appVersion === null || incident.appVersion === '' ? undefined : incident.appVersion;
  if (version === undefined) return app;
  return app === undefined ? `Version ${version}` : `${app} version ${version}`;
}

/** "New", "Seen by Maria", "Fixed by Maria", "Cleared by itself". */
export function statusText(
  incident: Pick<SupportIncident, 'status' | 'acknowledgedBy' | 'resolvedBy'>,
): string {
  switch (incident.status) {
    case 'OPEN':
      return 'New';
    case 'ACKNOWLEDGED':
      return incident.acknowledgedBy === null ? 'Seen' : `Seen by ${incident.acknowledgedBy}`;
    case 'RESOLVED':
      return incident.resolvedBy === null ? 'Cleared by itself' : `Fixed by ${incident.resolvedBy}`;
  }
}

const isMonitor = (by: string | null | undefined) =>
  by === undefined || by === null || by.trim().toLowerCase() === 'monitor';

const withNote = (sentence: string, note: string | undefined) =>
  note === undefined || note.trim() === '' ? sentence : `${sentence}: '${note.trim()}'`;

const times = (count: number | undefined) =>
  count === undefined || count <= 1 ? '' : `, ${String(count)} times`;

/** One line of an incident's history, in plain words. */
export function historyText(entry: HistoryEntry): string {
  switch (entry.type) {
    case 'OPENED':
      return entry.by === null
        ? `First seen${times(entry.count)}`
        : isMonitor(entry.by)
          ? `First found by the hub's own checks${times(entry.count)}`
          : `First seen on ${entry.by}${times(entry.count)}`;
    case 'SEEN':
      return entry.by === null
        ? `Seen again${times(entry.count)}`
        : isMonitor(entry.by)
          ? `Found again by the hub's own checks${times(entry.count)}`
          : `Seen again on ${entry.by}${times(entry.count)}`;
    case 'ACKNOWLEDGED':
      return withNote(`${entry.by ?? 'Someone'} marked it as seen`, entry.note);
    case 'RESOLVED':
      return isMonitor(entry.by)
        ? withNote('Cleared by itself', entry.note)
        : withNote(`${entry.by ?? 'Someone'} marked it as fixed`, entry.note);
    case 'REOPENED':
      return isMonitor(entry.by)
        ? 'Came back after being marked fixed'
        : `Came back after being marked fixed, on ${entry.by ?? ''}`;
  }
}

/** The history newest first (the hub sends it so; a stable sort keeps its order for ties). */
export function historyNewestFirst(history: readonly HistoryEntry[]): HistoryEntry[] {
  return [...history].sort((a, b) => toMs(b.at) - toMs(a.at));
}

/** "The screen stopped responding for 14 seconds." for a freeze. */
export function frozenText(frozenMs: number | null): string | undefined {
  if (frozenMs === null || frozenMs <= 0) return undefined;
  const seconds = Math.round(frozenMs / 1000);
  if (seconds < 1) return 'The screen stopped responding for less than a second.';
  if (seconds < 120)
    return `The screen stopped responding for ${plural(seconds, 'second', 'seconds')}.`;
  return `The screen stopped responding for ${plural(Math.round(seconds / 60), 'minute', 'minutes')}.`;
}

const STATUS_RANK: Record<SupportIncident['status'], number> = {
  OPEN: 0,
  ACKNOWLEDGED: 0,
  RESOLVED: 1,
};
const SEVERITY_RANK: Record<SupportSeverity, number> = { critical: 0, warning: 1 };

/**
 * The list's order, the hub's own (contract): still open (new or seen) before fixed, critical
 * before warning, the most recent first. Sorting again here keeps a critical open one at the
 * top whatever order a response comes in.
 */
export function sortIncidents(incidents: readonly SupportIncident[]): SupportIncident[] {
  return [...incidents].sort(
    (a, b) =>
      STATUS_RANK[a.status] - STATUS_RANK[b.status] ||
      SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] ||
      toMs(b.lastAt) - toMs(a.lastAt),
  );
}

export const SUPPORT_NOTE_MAX = 300;

/** Undefined when the note may be sent; otherwise what to tell the person. */
export function noteProblem(note: string): string | undefined {
  const length = note.trim().length;
  return length > SUPPORT_NOTE_MAX
    ? `Keep the note to ${String(SUPPORT_NOTE_MAX)} characters (it has ${String(length)}).`
    : undefined;
}

/** What the developer pastes into an issue: what it was, where, and the stacks. */
export function developerText(incident: SupportIncidentDetail): string {
  const lines = [
    incident.title,
    `id: ${incident.id}`,
    `source: ${incident.source}  kind: ${incident.kind}  severity: ${incident.severity}`,
    `app: ${incident.app ?? '-'}  version: ${incident.appVersion ?? '-'}  screen: ${incident.screen ?? '-'}`,
    `first: ${incident.firstAt}  last: ${incident.lastAt}  count: ${String(incident.count)}`,
  ];
  if (incident.detail !== '') lines.push('', incident.detail);
  if (incident.stack !== null) lines.push('', 'Stack:', incident.stack);
  if (incident.componentStack !== null) lines.push('', 'Component stack:', incident.componentStack);
  return lines.join('\n');
}
