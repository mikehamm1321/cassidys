import { describe, expect, it } from 'vitest';
import type { SupportIncidentDetail } from '@cassidys/contracts';
import {
  countText,
  developerText,
  devicesText,
  exactTime,
  frozenText,
  historyNewestFirst,
  historyText,
  noteProblem,
  relativeTime,
  sortIncidents,
  statusText,
  rowHint,
  ROW_HINT_MAX,
  summaryLine,
  versionText,
} from '../src/model/support';
import {
  crash,
  crashDetail,
  DEVICE,
  fixed,
  freeze,
  incident,
  minutesBefore,
  NOW,
  outbox,
  TZ,
} from './support-fixtures';

type Entry = SupportIncidentDetail['history'][number];
const secondsBefore = (s: number) => new Date(Date.parse(NOW) - s * 1000).toISOString();

describe('relative time in plain words', () => {
  it.each([
    ['30 s in the future (a clock a little ahead)', secondsBefore(-30), 'just now'],
    ['now', NOW, 'just now'],
    ['59 s', secondsBefore(59), 'just now'],
    ['60 s', secondsBefore(60), '1 minute ago'],
    ['119 s', secondsBefore(119), '1 minute ago'],
    ['2 min', secondsBefore(120), '2 minutes ago'],
    ['59 min 59 s', secondsBefore(3599), '59 minutes ago'],
    ['60 min', secondsBefore(3600), '1 hour ago'],
    ['23 h 59 min', minutesBefore(23 * 60 + 59), '23 hours ago'],
    ['24 h', minutesBefore(24 * 60), '1 day ago'],
    ['2 days', minutesBefore(2 * 24 * 60), '2 days ago'],
    ['6 days 23 h', minutesBefore(7 * 24 * 60 - 60), '6 days ago'],
    ['7 days: the date instead', minutesBefore(7 * 24 * 60), 'on Nov 8'],
    ['a month', '2026-10-15T19:00:00.000Z', 'on Oct 15'],
  ])('%s → %s', (_, at, expected) => {
    expect(relativeTime(at, NOW, TZ)).toBe(expected);
  });
});

describe('exact time on the shop clock', () => {
  it.each([
    ['today', NOW, '6:42 PM'],
    ['midnight today', '2026-11-15T08:00:00.000Z', '12:00 AM'],
    [
      'one minute before midnight: yesterday, with the date',
      '2026-11-15T07:59:00.000Z',
      'Nov 14, 2026, 11:59 PM',
    ],
  ])('%s', (_, at, expected) => {
    expect(exactTime(at, NOW, TZ)).toBe(expected);
  });
});

describe('how many times', () => {
  it.each([
    [1, minutesBefore(10), 'Once today'],
    [3, minutesBefore(90), '3 times today'],
    [3, '2026-11-15T08:00:00.000Z', '3 times today'],
    [5, '2026-11-15T07:59:00.000Z', '5 times since yesterday'],
    [12, '2026-11-09T20:00:00.000Z', '12 times since Nov 9'],
    [1, '2026-11-15T07:59:00.000Z', 'Once yesterday'],
    [1, '2026-11-09T20:00:00.000Z', 'Once on Nov 9'],
  ])('%i first seen %s → %s', (count, firstAt, expected) => {
    expect(countText(count, firstAt, NOW, TZ)).toBe(expected);
  });
});

describe('which devices', () => {
  const { counter1, counter2, kitchen } = DEVICE;
  it.each([
    ['one', { source: 'SCREEN', devices: [counter1], deviceCount: 1 }, 'on Counter 1'],
    [
      'two',
      { source: 'SCREEN', devices: [counter1, counter2], deviceCount: 2 },
      'on Counter 1 and Counter 2',
    ],
    [
      'three',
      { source: 'SCREEN', devices: [counter1, counter2, kitchen], deviceCount: 3 },
      'on Counter 1 and 2 others',
    ],
    [
      '14, ten listed',
      { source: 'SCREEN', devices: Array.from({ length: 10 }, () => counter1), deviceCount: 14 },
      'on Counter 1 and 13 others',
    ],
    [
      'two counted, one listed',
      { source: 'SCREEN', devices: [counter1], deviceCount: 2 },
      'on Counter 1 and 1 other',
    ],
    ['counted, none listed', { source: 'SCREEN', devices: [], deviceCount: 2 }, 'on 2 screens'],
    [
      'a monitor check: no device',
      { source: 'MONITOR', devices: [], deviceCount: 0 },
      "found by the hub's own checks",
    ],
    [
      'a screen with no device',
      { source: 'SCREEN', devices: [], deviceCount: 0 },
      'on a screen the hub did not name',
    ],
    [
      'a device without a name',
      { source: 'SCREEN', devices: [{ ...counter1, name: ' ' }], deviceCount: 1 },
      'on an unnamed screen',
    ],
  ] as const)('%s', (_, value, expected) => {
    expect(devicesText({ ...value, devices: [...value.devices] })).toBe(expected);
  });

  it('makes the row line', () => {
    expect(summaryLine(crash, NOW, TZ)).toBe('3 times today on Counter 1 and Counter 2');
    expect(summaryLine(outbox, NOW, TZ)).toBe("Once today, found by the hub's own checks");
    expect(summaryLine(freeze, NOW, TZ)).toBe('4 times since yesterday on Kitchen screen');
    expect(summaryLine(fixed, NOW, TZ)).toBe('Once on Nov 12, on Counter 1');
  });
});

describe('status, version and severity words', () => {
  it.each([
    [crash, 'New'],
    [freeze, 'Seen by Maria'],
    [incident({ status: 'ACKNOWLEDGED', acknowledgedBy: null }), 'Seen'],
    [fixed, 'Fixed by Sam'],
    [incident({ status: 'RESOLVED', resolvedBy: null }), 'Cleared by itself'],
  ])('%#: %s', (value, expected) => {
    expect(statusText(value)).toBe(expected);
  });

  it.each([
    [{ app: 'POS', appVersion: '1.4.2' }, 'POS version 1.4.2'],
    [{ app: 'KDS', appVersion: '1.4.1' }, 'Kitchen screen version 1.4.1'],
    [{ app: null, appVersion: '1.4.2' }, 'Version 1.4.2'],
    [{ app: 'DRIVER', appVersion: null }, 'Driver app'],
    [{ app: null, appVersion: null }, undefined],
  ] as const)('%#: %s', (value, expected) => {
    expect(versionText(value)).toBe(expected);
  });
});

describe('history in plain words', () => {
  const at = NOW;
  it.each<[Entry, string]>([
    [{ at, type: 'OPENED', by: 'Counter 1' }, 'First seen on Counter 1'],
    [{ at, type: 'OPENED', by: 'Counter 1', count: 3 }, 'First seen on Counter 1, 3 times'],
    [{ at, type: 'OPENED', by: 'monitor' }, "First found by the hub's own checks"],
    [{ at, type: 'OPENED', by: null }, 'First seen'],
    [{ at, type: 'SEEN', by: 'Kitchen screen', count: 4 }, 'Seen again on Kitchen screen, 4 times'],
    [{ at, type: 'SEEN', by: 'Kitchen screen', count: 1 }, 'Seen again on Kitchen screen'],
    [{ at, type: 'SEEN', by: 'monitor' }, "Found again by the hub's own checks"],
    [{ at, type: 'SEEN', by: null, count: 2 }, 'Seen again, 2 times'],
    [
      { at, type: 'ACKNOWLEDGED', by: 'Maria', note: 'reloaded the terminal' },
      "Maria marked it as seen: 'reloaded the terminal'",
    ],
    [{ at, type: 'ACKNOWLEDGED', by: 'Maria' }, 'Maria marked it as seen'],
    [{ at, type: 'ACKNOWLEDGED', by: 'Maria', note: '  ' }, 'Maria marked it as seen'],
    [{ at, type: 'ACKNOWLEDGED', by: null }, 'Someone marked it as seen'],
    [
      { at, type: 'RESOLVED', by: 'Sam', note: 'replaced the cable' },
      "Sam marked it as fixed: 'replaced the cable'",
    ],
    [{ at, type: 'RESOLVED', by: null }, 'Cleared by itself'],
    [{ at, type: 'RESOLVED', by: 'monitor' }, 'Cleared by itself'],
    [{ at, type: 'REOPENED', by: null }, 'Came back after being marked fixed'],
    [{ at, type: 'REOPENED', by: 'monitor' }, 'Came back after being marked fixed'],
    [{ at, type: 'REOPENED', by: 'Counter 2' }, 'Came back after being marked fixed, on Counter 2'],
  ])('%j', (entry, expected) => {
    expect(historyText(entry)).toBe(expected);
  });

  it('puts the newest first', () => {
    const shuffled = [
      crashDetail.history[2],
      crashDetail.history[0],
      crashDetail.history[1],
    ].filter((h): h is Entry => h !== undefined);
    expect(historyNewestFirst(shuffled).map((h) => h.type)).toEqual([
      'SEEN',
      'ACKNOWLEDGED',
      'OPENED',
    ]);
  });
});

describe('freezes, notes, order, developer text', () => {
  it.each([
    [null, undefined],
    [400, 'The screen stopped responding for less than a second.'],
    [1000, 'The screen stopped responding for 1 second.'],
    [14_000, 'The screen stopped responding for 14 seconds.'],
    [119_000, 'The screen stopped responding for 119 seconds.'],
    [120_000, 'The screen stopped responding for 2 minutes.'],
    [600_000, 'The screen stopped responding for 10 minutes.'],
  ])('frozen %s ms', (ms, expected) => {
    expect(frozenText(ms)).toBe(expected);
  });

  it('allows a note of up to 300 characters after trimming', () => {
    expect(noteProblem('')).toBeUndefined();
    expect(noteProblem('a'.repeat(300))).toBeUndefined();
    expect(noteProblem(`  ${'a'.repeat(300)}  `)).toBeUndefined();
    expect(noteProblem('a'.repeat(301))).toBe('Keep the note to 300 characters (it has 301).');
  });

  it('puts open critical ones first, then open warnings, then fixed, newest first', () => {
    const olderCritical = incident({
      id: '019a0000-0000-7000-8000-00000000a009',
      lastAt: minutesBefore(300),
    });
    const sorted = sortIncidents([fixed, freeze, olderCritical, outbox, crash]);
    expect(sorted.map((i) => i.title)).toEqual([
      'Orders are waiting to sync', // critical, 2 min ago
      'The order screen crashed', // critical, 5 min ago
      'The order screen crashed', // critical, 5 hours ago
      'The kitchen screen stopped responding', // warning, seen
      'The back office crashed', // fixed
    ]);
    expect(sorted[2]?.id).toBe(olderCritical.id);
  });

  it('gives the developer what, where and both stacks', () => {
    const text = developerText(crashDetail);
    expect(text).toContain('The order screen crashed');
    expect(text).toContain(`id: ${crashDetail.id}`);
    expect(text).toContain('app: POS  version: 1.4.2  screen: order');
    expect(text).toContain('Stack:\nTypeError');
    expect(text).toContain('Component stack:\n\n    at OrderLine');
  });
});

describe('the hint that tells two errors on one screen apart', () => {
  it('is the start of what the screen reported, on one line, cut with a mark', () => {
    expect(rowHint(crash)).toBe(crash.detail);
    const long = incident({ detail: `first line\n  ${'x'.repeat(200)}` });
    const hint = rowHint(long);
    expect(hint).toHaveLength(ROW_HINT_MAX);
    expect(hint?.startsWith('first line x')).toBe(true);
    expect(hint?.endsWith('…')).toBe(true);
  });

  it('is left out where the title already says it all', () => {
    expect(rowHint(outbox)).toBeUndefined(); // a monitor check
    expect(rowHint(freeze)).toBeUndefined(); // a freeze has no message
    expect(rowHint(incident({ detail: '   ' }))).toBeUndefined();
  });
});
