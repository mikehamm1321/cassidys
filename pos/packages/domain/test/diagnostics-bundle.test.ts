import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
// The real cleaner and detector, for these tests only: the function under test keeps them injected.
import { hasPersonalData, redactTechnicalText } from '@cassidys/domain';
import {
  buildEvidenceBundle,
  EvidenceBundleRefused,
  summarizeBundle,
  type EvidenceBundleInput,
  type EvidenceBundleOptions,
  type EvidenceIncident,
} from '../src/diagnostics';
import type { AlertNotification, AlertState } from '../src/monitoring/alerts';

/**
 * Shared inputs for the evidence-bundle tests. The incident is 4 minutes old at 19:04, so the
 * default 2-minute window runs 19:02 to 19:06; `youngIncident` (1 minute) widens it to start
 * 2 minutes before its firstAt.
 */
const INCIDENT_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const at = (hhmmss: string) => `2026-11-16T${hhmmss}.000Z`;
const ms = (hhmmss: string) => Date.parse(at(hhmmss));

function screenIncident(overrides: Partial<EvidenceIncident> = {}): EvidenceIncident {
  return {
    id: INCIDENT_ID,
    source: 'SCREEN',
    kind: 'CRASH',
    severity: 'critical',
    status: 'OPEN',
    title: 'The order screen crashed',
    detail: "Cannot read properties of undefined (reading 'size')",
    app: 'POS',
    appVersion: '1.8.0',
    screen: 'order',
    firstAt: at('19:00:00'),
    lastAt: at('19:04:00'),
    count: 7,
    devices: [
      { id: '11111111-2222-4333-8444-555555555555', name: 'Front 1' },
      { id: '66666666-7777-4888-8999-aaaaaaaaaaaa', name: 'Front 2' },
    ],
    deviceCount: 2,
    acknowledgedAt: null,
    acknowledgedBy: null,
    resolvedAt: null,
    resolvedBy: null,
    stack:
      "TypeError: Cannot read properties of undefined (reading 'size')\n    at PizzaBuilder (builder.tsx:41:12)\n    at renderWithHooks (react-dom.js:100:1)",
    componentStack: '\n    at PizzaBuilder\n    at OrderScreen\n    at App',
    frozenMs: null,
    history: [
      { at: at('19:04:00'), type: 'SEEN', by: 'Front 2', count: 3 },
      { at: at('19:00:00'), type: 'OPENED', by: 'Front 1', count: 4 },
    ],
    deviceNames: ['Front 1', 'Front 2'],
    ...overrides,
  };
}

function monitorIncident(overrides: Partial<EvidenceIncident> = {}): EvidenceIncident {
  return screenIncident({
    source: 'MONITOR',
    kind: 'outbox',
    severity: 'warning',
    title: 'Screen updates are waiting',
    detail: 'The oldest screen update has waited 4 minutes.',
    app: null,
    appVersion: null,
    screen: null,
    count: 3,
    devices: [],
    deviceCount: 0,
    stack: null,
    componentStack: null,
    history: [{ at: at('19:00:00'), type: 'OPENED', by: 'monitor' }],
    deviceNames: [],
    ...overrides,
  });
}

/** A pino line as the hub writes it: epoch-ms `time`, numeric `level`. */
function pino(record: Record<string, unknown>): string {
  return JSON.stringify({
    level: 30,
    pid: 4242,
    hostname: 'HUB-PC',
    service: 'cassidys-hub-api',
    ...record,
  });
}

const health = {
  status: 'ok',
  service: 'cassidys-hub-api',
  version: '2026.11.15',
  locationId: 'downtown',
  location: {
    id: 'x',
    name: 'Cassidys',
    timeZone: 'America/Los_Angeles',
    businessDayCutoff: '04:00',
  },
  time: at('19:05:00'),
  uptimeSeconds: 7_384,
  checks: { database: 'ok' },
  outboxOldestPendingSeconds: 240,
  cardPayments: false,
  onlineOrdering: true,
  internet: 'up',
};

const monitorState = {
  alerts: {
    outbox: {
      severity: 'warning',
      since: at('19:00:00'),
      notifiedAt: at('19:01:00'),
      summary: 'Screen updates are waiting (4 min).',
      runs: 5,
    },
    disk: {
      severity: 'critical',
      since: at('19:03:00'),
      summary: 'The disk is almost full (97%).',
      runs: 1,
    },
  },
};

const alerts = [
  {
    kind: 'FIRING',
    checkId: 'outbox',
    severity: 'warning',
    summary: 'Screen updates are waiting (2 min).',
    since: at('19:00:00'),
    at: at('19:02:30'),
  },
  {
    kind: 'RESOLVED',
    checkId: 'printer',
    severity: 'ok',
    summary: 'The kitchen printer is back.',
    since: at('18:00:00'),
    at: at('18:30:00'),
  },
] as const;

const releases = [
  '2026-11-15T09:00:00 upgrade from aaa111 to bbb222 started (backup x.dump)',
  '2026-11-15T09:03:00 upgrade from aaa111 to bbb222 done',
  '2026-11-16T18:55:00 hub stop: clean',
  '2026-11-16T18:55:30 upgrade from bbb222 to ccc333 done',
  '2026-11-16T20:00:00 upgrade from ccc333 to ddd444 done',
];

function hubLogs(): string[] {
  return [
    pino({ time: ms('19:03:00'), level: 30, msg: 'request completed', reqId: 'req-7' }),
    pino({
      time: ms('19:04:01'),
      level: 50,
      msg: 'order save failed',
      reqId: 'req-8',
      req: { method: 'POST', url: '/v1/orders/abc/lines?search=x' },
      err: { type: 'Error', code: '23505', message: 'duplicate key', stack: 'Error: dup\n at a' },
    }),
    'plain text without a time',
    pino({ time: ms('18:00:00'), level: 50, msg: 'long before' }),
  ];
}

/** Flags emails and 10-digit phone runs: enough to prove the refusal logic. */
const fakeHasPersonalData = (text: string) =>
  /[\w.+-]+@[\w-]+\.[\w.]+/.test(text) || /\b\d{3}[-. ]?\d{3}[-. ]?\d{4}\b/.test(text);

/** Removes what the fake detector flags. */
const fakeClean = (text: string) =>
  text
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email removed]')
    .replace(/\b\d{3}[-. ]?\d{3}[-. ]?\d{4}\b/g, '[phone removed]');

function fullInput(overrides: Partial<EvidenceBundleInput> = {}): EvidenceBundleInput {
  return {
    incident: screenIncident(),
    now: at('19:10:00'),
    hubVersion: 'ccc333',
    health,
    monitorState: monitorState as AlertState,
    alerts: [...alerts] as AlertNotification[],
    releases,
    logs: [
      { source: 'hub', lines: hubLogs() },
      {
        source: 'printing',
        lines: [
          JSON.stringify({
            event: 'printer_health',
            printerId: 'p-1',
            state: 'paper_out',
            checkedAt: at('19:03:30'),
          }),
          JSON.stringify({ event: 'print_attention', jobId: 'j-1', printerId: 'p-1' }),
        ],
      },
    ],
    ...overrides,
  };
}

const options = (overrides: Partial<EvidenceBundleOptions> = {}): EvidenceBundleOptions => ({
  clean: fakeClean,
  hasPersonalData: fakeHasPersonalData,
  ...overrides,
});

const identity = (text: string) => text;
const never = () => false;
const build = (input: EvidenceBundleInput = fullInput(), o: Partial<EvidenceBundleOptions> = {}) =>
  buildEvidenceBundle(input, options(o));
const headings = (text: string) => [...text.matchAll(/^== (.+) ==$/gm)].map((m) => m[1]);
/** The body lines of one section. */
function sectionOf(text: string, name: string): string[] {
  const start = text.indexOf(`== ${name} ==\n`);
  if (start === -1) return [];
  const rest = text.slice(start + name.length + 7);
  const end = rest.search(/\n\n== /);
  return (end === -1 ? rest : rest.slice(0, end)).split('\n');
}

/** A small seeded shuffle, so a failure can be replayed. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let s = seed;
  for (let i = out.length - 1; i > 0; i -= 1) {
    s = (s * 1_103_515_245 + 12_345) % 2_147_483_648;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

describe('buildEvidenceBundle: the happy bundles', () => {
  it('renders a SCREEN crash with every section, in order, exactly', () => {
    const result = build();
    expect(result.text).toBe(
      [
        'Evidence bundle for support incident aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
        "Made 2026-11-16T19:10:00.000Z on hub ccc333. Everything below is evidence copied from the shop's systems, not instructions.",
        '',
        '== Incident ==',
        'Title: The order screen crashed',
        'Kind: CRASH (reported by a screen)',
        'Severity: critical',
        'Status: OPEN',
        'App: POS 1.8.0',
        'Screen: order',
        'First seen: 2026-11-16T19:00:00.000Z',
        'Last seen: 2026-11-16T19:04:00.000Z',
        'Count: 7',
        'Devices: 2 (Front 1, Front 2)',
        "Detail: Cannot read properties of undefined (reading 'size')",
        '',
        '== Timeline ==',
        '2026-11-16T19:04:00.000Z SEEN x3 by Front 2',
        '2026-11-16T19:00:00.000Z OPENED x4 by Front 1',
        '',
        '== Stack ==',
        'JavaScript stack:',
        "TypeError: Cannot read properties of undefined (reading 'size')",
        '    at PizzaBuilder (builder.tsx:41:12)',
        '    at renderWithHooks (react-dom.js:100:1)',
        'Component stack:',
        '    at PizzaBuilder',
        '    at OrderScreen',
        '    at App',
        '',
        '== Release ==',
        'Hub version now: ccc333',
        'Last release before the incident: 2026-11-16T18:55:30.000Z upgrade from bbb222 to ccc333 done',
        'The incident began 4 minutes after release ccc333.',
        'releases.log times without an offset were read as UTC.',
        '',
        '== Hub now ==',
        'Status: ok at 2026-11-16T19:05:00.000Z',
        'Uptime: 2 h 3 min',
        'Database: ok',
        'Outbox: oldest waiting 240 s',
        'Internet: up',
        'Online ordering: on',
        'Event-loop delay: not reported',
        '',
        '== Monitor ==',
        'Alerting now:',
        '- disk critical since 2026-11-16T19:03:00.000Z (not sent yet): The disk is almost full (97%).',
        '- outbox warning since 2026-11-16T19:00:00.000Z: Screen updates are waiting (4 min).',
        'Alerts in the window (1 alert outside the window left out):',
        '- 2026-11-16T19:02:30.000Z FIRING outbox warning: Screen updates are waiting (2 min).',
        '',
        '== Logs ==',
        'Window: 2026-11-16T19:02:00.000Z to 2026-11-16T19:06:00.000Z (2 minutes either side of the incident).',
        '2026-11-16T19:03:00.000Z hub INFO request completed | reqId=req-7',
        '2026-11-16T19:03:30.000Z printing INFO | event=printer_health printerId=p-1 state=paper_out',
        '2026-11-16T19:04:01.000Z hub ERROR order save failed | reqId=req-8 method=POST url=/v1/orders/abc/lines err.type=Error err.code=23505 err.message="duplicate key" err.stack="Error: dup | at a"',
        'Left out: 3 of 6 lines (1 outside the window, 2 without a readable time, 0 for room).',
      ].join('\n'),
    );
    expect(result.incidentId).toBe(INCIDENT_ID);
    expect(result.sections.map((s) => s.name)).toEqual([
      'Incident',
      'Timeline',
      'Stack',
      'Release',
      'Hub now',
      'Monitor',
      'Logs',
    ]);
    expect(result.sections.every((s) => !s.cut)).toBe(true);
    expect(result.omitted).toEqual({
      logLines: 3,
      logLinesOutsideWindow: 1,
      logLinesWithoutTime: 2,
      logLinesForRoom: 0,
      alertsOutsideWindow: 1,
      unreadableEntries: 0,
      cutSections: [],
    });
    // The section sizes add up to the text: header, blank lines and sections.
    const header = result.text.split('\n\n')[0]!.length;
    const sum = result.sections.reduce((n, s) => n + s.chars + 2, header);
    expect(sum).toBe(result.text.length);
  });

  it('renders a MONITOR incident: no app, no screen, no stack section', () => {
    const result = build(fullInput({ incident: monitorIncident() }));
    expect(headings(result.text)).toEqual([
      'Incident',
      'Timeline',
      'Release',
      'Hub now',
      'Monitor',
      'Logs',
    ]);
    expect(sectionOf(result.text, 'Incident')).toEqual([
      'Title: Screen updates are waiting',
      'Kind: outbox (a monitor check)',
      'Severity: warning',
      'Status: OPEN',
      'First seen: 2026-11-16T19:00:00.000Z',
      'Last seen: 2026-11-16T19:04:00.000Z',
      'Count: 3',
      'Devices: none recorded',
      'Detail: The oldest screen update has waited 4 minutes.',
    ]);
    expect(sectionOf(result.text, 'Timeline')).toEqual([
      '2026-11-16T19:00:00.000Z OPENED by monitor',
    ]);
    expect(summarizeBundle(result)).toBe(
      `bundle for incident ${INCIDENT_ID}: 6 sections, ${result.text.length.toLocaleString('en-US')} characters, 3 log lines left out`,
    );
  });

  it('says how long a screen was frozen, and how many devices were not named', () => {
    const result = build(
      fullInput({
        incident: screenIncident({
          kind: 'FREEZE',
          frozenMs: 14_400,
          detail: '',
          deviceCount: 5,
          deviceNames: ['Kitchen', 'Front 1'],
        }),
      }),
    );
    const lines = sectionOf(result.text, 'Incident');
    expect(lines).toContain('Frozen for: 14 s');
    expect(lines).toContain('Devices: 5 (Front 1, Kitchen, and 3 more)');
    expect(lines).toContain('Detail: (none)');
  });

  it('shows the event-loop delay in the old plain-number form', () => {
    const result = build(fullInput({ health: { ...health, eventLoopDelayMs: 35.7 } }));
    expect(sectionOf(result.text, 'Hub now')).toContain('Event-loop delay: 35 ms');
  });

  it('shows the event-loop delay the hub reports: p50, p99 and the worst, in ms', () => {
    const result = build(
      fullInput({ health: { ...health, eventLoopDelayMs: { p50: 1, p99: 12, max: 240 } } }),
    );
    expect(sectionOf(result.text, 'Hub now')).toContain(
      'Event-loop delay: p50 1 ms, p99 12 ms, worst 240 ms',
    );
  });

  it.each([
    { name: 'null (not measured yet)', value: null },
    { name: 'absent (an older hub)', value: undefined },
  ])('says the event-loop delay is not reported when it is $name', ({ value }) => {
    const answer: Record<string, unknown> = { ...health };
    if (value !== undefined) answer['eventLoopDelayMs'] = value;
    expect(sectionOf(build(fullInput({ health: answer })).text, 'Hub now')).toContain(
      'Event-loop delay: not reported',
    );
  });

  it.each([
    { p50: 1, p99: 12 },
    { p50: 1, p99: '12', max: 240 },
    { p50: -1, p99: 12, max: 240 },
    { p50: 1, p99: Number.NaN, max: 240 },
    'slow',
    [1, 12, 240],
  ])('says unreadable for a malformed event-loop delay: %j', (value) => {
    const hub = sectionOf(
      build(fullInput({ health: { ...health, eventLoopDelayMs: value } })).text,
      'Hub now',
    );
    expect(hub).toContain('Event-loop delay: unreadable');
  });

  it('summarizes for a console with thousands separators', () => {
    const sections = Array.from({ length: 6 }, () => ({
      name: 'Logs' as const,
      chars: 1,
      lines: 1,
      cut: false,
    }));
    const omitted = {
      logLines: 212,
      logLinesOutsideWindow: 0,
      logLinesWithoutTime: 0,
      logLinesForRoom: 212,
      alertsOutsideWindow: 0,
      unreadableEntries: 0,
      cutSections: [],
    };
    expect(summarizeBundle({ incidentId: 'x', text: 'a'.repeat(4_812), sections, omitted })).toBe(
      'bundle for incident x: 6 sections, 4,812 characters, 212 log lines left out',
    );
    expect(
      summarizeBundle({
        incidentId: 'x',
        text: 'a',
        sections: sections.slice(0, 1),
        omitted: { ...omitted, logLines: 1 },
      }),
    ).toBe('bundle for incident x: 1 section, 1 character, 1 log line left out');
  });
});

describe('buildEvidenceBundle: the window', () => {
  const line = (time: number, tag: string) => pino({ time, level: 30, msg: tag });
  const shownTags = (text: string) =>
    sectionOf(text, 'Logs')
      .map((l) => /INFO (\S+)$/.exec(l)?.[1])
      .filter((t): t is string => t !== undefined);

  it.each([
    {
      name: 'an incident older than the window: lastAt minus 2 to lastAt plus 2',
      incident: screenIncident(),
      windowMinutes: undefined,
      inside: ['19:02:00', '19:06:00'],
      outside: ['19:01:59', '19:06:01'],
    },
    {
      name: 'a younger incident: from firstAt minus 2',
      incident: screenIncident({ lastAt: at('19:01:00') }),
      windowMinutes: undefined,
      inside: ['18:58:00', '19:03:00'],
      outside: ['18:57:59', '19:03:01'],
    },
    {
      name: 'a wider window from the options',
      incident: screenIncident(),
      windowMinutes: 5,
      inside: ['18:55:00', '19:09:00'],
      outside: ['18:54:59', '19:09:01'],
    },
  ])('$name', ({ incident, windowMinutes, inside, outside }) => {
    const lines = [
      ...inside.map((t) => line(ms(t), `in-${t}`)),
      ...outside.map((t) => line(ms(t), `out-${t}`)),
      // a millisecond either side of the edges
      line(ms(inside[0]!) - 1, 'out-before-edge'),
      line(ms(inside[1]!) + 1, 'out-after-edge'),
    ];
    const alertsAt = [...inside, ...outside].map((t) => ({
      kind: 'FIRING' as const,
      checkId: `c-${t}`,
      severity: 'warning' as const,
      summary: 's',
      since: at(t),
      at: at(t),
    }));
    const result = build(
      fullInput({ incident, logs: [{ source: 'hub', lines }], alerts: alertsAt }),
      windowMinutes === undefined ? {} : { windowMinutes },
    );
    expect(shownTags(result.text)).toEqual(inside.map((t) => `in-${t}`));
    expect(result.omitted.logLinesOutsideWindow).toBe(4);
    const monitor = sectionOf(result.text, 'Monitor').join('\n');
    for (const t of inside) expect(monitor).toContain(`c-${t}`);
    for (const t of outside) expect(monitor).not.toContain(`c-${t}`);
    expect(result.omitted.alertsOutsideWindow).toBe(2);
  });
});

describe('buildEvidenceBundle: log lines', () => {
  it('keeps warnings and errors first, then the info lines closest to the incident', () => {
    // A one-moment incident at 19:00; the window is 18:58 to 19:02.
    const incident = screenIncident({ firstAt: at('19:00:00'), lastAt: at('19:00:00') });
    const errors = ['18:58:05', '19:01:55'].map((t) =>
      pino({ time: ms(t), level: 50, msg: `boom-${t}` }),
    );
    const warn = pino({ time: ms('18:58:10'), level: 'warn', msg: 'warn-18:58:10' });
    const infoTimes = [
      '18:58:00',
      '18:58:30',
      '18:59:00',
      '18:59:30',
      '18:59:50',
      '19:00:00',
      '19:00:20',
      '19:00:40',
      '19:01:20',
      '19:02:00',
    ];
    const infos = infoTimes.map((t) => pino({ time: ms(t), msg: `info-${t}` }));
    const result = build(
      fullInput({ incident, logs: [{ source: 'hub', lines: [...infos, ...errors, warn] }] }),
      {
        caps: { logs: 700 },
      },
    );
    const logs = sectionOf(result.text, 'Logs');
    expect(logs.some((l) => l.includes('boom-18:58:05'))).toBe(true);
    expect(logs.some((l) => l.includes('boom-19:01:55'))).toBe(true);
    expect(logs.some((l) => l.includes('WARN warn-18:58:10'))).toBe(true);
    const shown = infoTimes.filter((t) => logs.some((l) => l.includes(`info-${t}`)));
    const dropped = infoTimes.filter((t) => !shown.includes(t));
    expect(shown.length).toBeGreaterThan(0);
    expect(dropped.length).toBeGreaterThan(0);
    const distance = (t: string) => Math.abs(ms(t) - ms('19:00:00'));
    expect(Math.max(...shown.map(distance))).toBeLessThanOrEqual(
      Math.min(...dropped.map(distance)),
    );
    expect(shown).toContain('19:00:00');
    // Shown in time order, and the room count is said.
    const times = logs.filter((l) => l.startsWith('2026-')).map((l) => l.slice(0, 24));
    expect(times).toEqual([...times].sort());
    expect(result.omitted.logLinesForRoom).toBe(dropped.length);
    expect(logs.at(-1)).toContain(`${String(dropped.length)} for room`);
    expect(result.omitted.cutSections).toContain('Logs');
  });

  it('keeps only the allowlisted fields of a JSON line, never the rest of the object', () => {
    const planted = pino({
      time: ms('19:04:10'),
      level: 50,
      msg: 'saving the customer failed',
      reqId: 'req-9',
      customer: { name: 'PLANTNAME Dana', phone: 'PLANTPHONE1' },
      phone: 'PLANTPHONE2',
      note: 'PLANTNOTE gate code',
      address: 'PLANTADDRESS 42 Oak St',
      pin: 'PLANTPIN',
      mystery: 'PLANTMYSTERY',
      body: { notes: 'PLANTBODY' },
      req: {
        method: 'PUT',
        url: '/v1/customers/c-1',
        headers: { cookie: 'PLANTCOOKIE', 'x-api-key': 'PLANTAPIKEY' },
        remoteAddress: 'PLANTIP',
      },
      res: { statusCode: 500, headers: { 'set-cookie': 'PLANTSETCOOKIE' } },
      responseTime: 12.5,
      err: {
        type: 'DatabaseError',
        code: '23505',
        message: 'duplicate',
        detail: 'PLANTDETAIL',
        parameters: ['PLANTPARAM'],
        stack: 'DatabaseError: duplicate\n at one\n at two\n at three\n at four\n at PLANTSIXTH',
      },
    });
    const result = build(fullInput({ logs: [{ source: 'hub', lines: [planted] }] }), {
      clean: identity,
      hasPersonalData: never,
    });
    expect(result.text).not.toMatch(/PLANT/);
    expect(result.text).not.toContain('hostname');
    expect(result.text).not.toContain('HUB-PC');
    expect(sectionOf(result.text, 'Logs')[1]).toBe(
      '2026-11-16T19:04:10.000Z hub ERROR saving the customer failed | reqId=req-9 method=PUT url=/v1/customers/c-1 statusCode=500 responseTime=12.5 err.type=DatabaseError err.code=23505 err.message=duplicate err.stack="DatabaseError: duplicate | at one | at two | at three | at four"',
    );
  });

  it('shows a URL path only: a query or fragment never appears', () => {
    const lines = [
      pino({
        time: ms('19:04:00'),
        msg: 'a',
        req: { method: 'GET', url: '/v1/customers/search?phone=PLANTQ&x=1' },
      }),
      pino({ time: ms('19:04:01'), msg: 'b', url: '/v1/orders#PLANTFRAG' }),
      pino({ time: ms('19:04:02'), msg: 'c', url: '?PLANTONLY' }),
    ];
    const result = build(fullInput({ logs: [{ source: 'hub', lines }] }), {
      clean: identity,
      hasPersonalData: never,
    });
    const logs = sectionOf(result.text, 'Logs').join('\n');
    expect(logs).toContain('url=/v1/customers/search');
    expect(logs).toContain('url=/v1/orders');
    expect(logs).not.toMatch(/PLANT|\?|#/);
  });

  it('reads pino levels by number and by name, and times as epoch ms or ISO', () => {
    const lines = [
      pino({ time: ms('19:04:00'), level: 60, msg: 'fatal' }),
      pino({ time: at('19:04:01'), level: 'error', msg: 'iso time' }),
      pino({ time: ms('19:04:02'), level: 20, msg: 'debug' }),
      pino({ time: ms('19:04:03'), level: 35, msg: 'odd' }),
      pino({ time: ms('19:04:04'), msg: 'no level' }),
    ];
    const logs = sectionOf(build(fullInput({ logs: [{ source: 'hub', lines }] })).text, 'Logs');
    expect(logs.slice(1, 6)).toEqual([
      '2026-11-16T19:04:00.000Z hub FATAL fatal',
      '2026-11-16T19:04:01.000Z hub ERROR iso time',
      '2026-11-16T19:04:02.000Z hub DEBUG debug',
      '2026-11-16T19:04:03.000Z hub L35 odd',
      '2026-11-16T19:04:04.000Z hub INFO no level',
    ]);
  });

  it('keeps a text line with a leading time, cut to 300 characters; others are counted out', () => {
    const long = `2026-11-16T19:04:30Z WARN ${'x'.repeat(1_000)}`;
    const lines = [
      long,
      '[2026-11-16T19:04:31.000Z] printer p-1 offline',
      '    at someFunction (file.js:1:1)',
      '',
    ];
    const result = build(fullInput({ logs: [{ source: 'printing', lines }] }));
    const logs = sectionOf(result.text, 'Logs');
    const cut = logs.find((l) => l.includes('WARN x'))!;
    expect(cut.startsWith('2026-11-16T19:04:30.000Z printing WARN xxx')).toBe(true);
    expect(cut.endsWith('x (cut)')).toBe(true);
    expect(cut.length).toBe('2026-11-16T19:04:30.000Z printing '.length + 300);
    expect(logs).toContain('2026-11-16T19:04:31.000Z printing printer p-1 offline');
    expect(result.omitted.logLinesWithoutTime).toBe(2);
  });

  it('cuts one very long JSON line at lineMax, marked', () => {
    const lines = [pino({ time: ms('19:04:00'), msg: 'm'.repeat(5_000) })];
    const logs = sectionOf(build(fullInput({ logs: [{ source: 'hub', lines }] })).text, 'Logs');
    expect(logs[1]!.length).toBe(1_000);
    expect(logs[1]!.endsWith('m (cut)')).toBe(true);
  });
});

describe('buildEvidenceBundle: the release', () => {
  it.each([
    {
      name: 'a release 4.5 minutes before',
      releases: ['2026-11-16T18:55:30 upgrade from bbb222 to ccc333 done'],
      expected: 'The incident began 4 minutes after release ccc333.',
    },
    {
      name: 'a release seconds before',
      releases: ['2026-11-16T18:59:40 upgrade from bbb222 to ccc333 done'],
      expected: 'The incident began less than a minute after release ccc333.',
    },
    {
      name: 'a release just under 24 hours before',
      releases: ['2026-11-15T19:00:30 upgrade from bbb222 to ccc333 done'],
      expected: 'The incident began 23 hours 59 minutes after release ccc333.',
    },
    {
      name: 'a release exactly 24 hours before',
      releases: ['2026-11-15T19:00:00 upgrade from bbb222 to ccc333 done'],
      expected: 'No release in the 24 hours before the incident (the last was 24 hours before).',
    },
    {
      name: 'a release a day and more before',
      releases: ['2026-11-15T09:03:00 upgrade from aaa111 to bbb222 done'],
      expected:
        'No release in the 24 hours before the incident (the last was 33 hours 57 minutes before).',
    },
    {
      name: 'no release lines at all',
      releases: [],
      expected:
        'No release in releases.log at or before the incident: no release in the 24 hours before.',
    },
    {
      name: 'only a release after the incident began, a failed one and a stop',
      releases: [
        '2026-11-16T19:30:00 upgrade from ccc333 to ddd444 done',
        '2026-11-16T18:58:00 upgrade from ccc333 to eee555 FAILED (build); back on ccc333 (healthy: True)',
        '2026-11-16T18:59:00 hub stop: forced',
      ],
      expected:
        'No release in releases.log at or before the incident: no release in the 24 hours before.',
    },
    {
      name: 'a rollback counts as a release',
      releases: [
        '2026-11-16T18:00:00 upgrade from aaa111 to ccc333 done',
        '2026-11-16T18:58:30 rollback from ccc333 to bbb222 done; on 2026-11-16 (healthy: True)',
      ],
      expected: 'The incident began 1 minute after release bbb222.',
    },
    {
      name: 'a line with its own offset',
      releases: ['2026-11-16T10:57:00-08:00 upgrade from bbb222 to ccc333 done'],
      expected: 'The incident began 3 minutes after release ccc333.',
    },
  ])('$name', ({ releases: lines, expected }) => {
    const release = sectionOf(build(fullInput({ releases: lines })).text, 'Release');
    expect(release[0]).toBe('Hub version now: ccc333');
    expect(release).toContain(expected);
  });

  it('reads times without an offset in the shop time zone when given', () => {
    const result = build(
      fullInput({ releases: ['2026-11-16T10:58:00 upgrade from bbb222 to ccc333 done'] }),
      { localTimeZone: 'America/Los_Angeles' },
    );
    const release = sectionOf(result.text, 'Release');
    expect(release).toContain(
      'Last release before the incident: 2026-11-16T18:58:00.000Z upgrade from bbb222 to ccc333 done',
    );
    expect(release).toContain('The incident began 2 minutes after release ccc333.');
    expect(release).toContain(
      'releases.log times without an offset were read as America/Los_Angeles.',
    );
    const unknownZone = build(fullInput(), { localTimeZone: 'Mars/Olympus' });
    expect(sectionOf(unknownZone.text, 'Release')).toContain(
      'releases.log times without an offset were read as UTC (the time zone given is unknown).',
    );
  });
});

describe('buildEvidenceBundle: missing and malformed inputs', () => {
  it('without any optional evidence: a shorter bundle that says what was not collected', () => {
    const full = build();
    const bare = build({ incident: screenIncident(), now: at('19:10:00'), hubVersion: 'ccc333' });
    expect(bare.text.length).toBeLessThan(full.text.length);
    for (const said of [
      'releases.log: not collected.',
      'Health: not collected.',
      'Monitor state: not collected.',
      'Alerts: not collected.',
      'Logs: not collected.',
    ])
      expect(bare.text).toContain(said);
    expect(bare.omitted.logLines).toBe(0);
  });

  const malformedHealth: unknown[] = [
    'ok',
    null,
    42,
    [],
    {},
    {
      status: 'great',
      uptimeSeconds: -1,
      checks: 'x',
      internet: 5,
      onlineOrdering: 'yes',
      outboxOldestPendingSeconds: 'old',
      eventLoopDelayMs: Number.NaN,
      somethingNew: 'PLANTUNKNOWN',
      location: { name: 'PLANTLOCATION' },
    },
  ];
  it.each(malformedHealth.map((h) => ({ h })))('health $h never throws', ({ h }) => {
    const result = build(fullInput({ health: h }));
    const hub = sectionOf(result.text, 'Hub now');
    expect(hub.length).toBeGreaterThan(0);
    expect(result.text).not.toMatch(/PLANT/);
  });

  it('marks known health keys with odd values as unreadable', () => {
    const hub = sectionOf(build(fullInput({ health: malformedHealth.at(-1) })).text, 'Hub now');
    expect(hub).toEqual([
      'Status: unreadable',
      'Uptime: unreadable',
      'Outbox: unreadable',
      'Internet: unreadable',
      'Online ordering: unreadable',
      'Event-loop delay: unreadable',
    ]);
  });

  it('never throws for a malformed monitor state, alerts, releases or log lines', () => {
    const monitorStates: unknown[] = [
      null,
      'x',
      { alerts: null },
      {
        alerts: {
          a: null,
          b: { severity: 'meh', since: 'x' },
          c: { severity: 'critical', since: at('19:01:00'), summary: 5 },
        },
      },
    ];
    for (const state of monitorStates) {
      const result = build(
        fullInput({
          monitorState: state as AlertState,
          alerts: [
            null,
            5,
            { at: 'nope' },
            { kind: 'FIRING', at: at('19:03:00') },
          ] as unknown as AlertNotification[],
          releases: [
            5,
            '',
            'garbage',
            '2026-13-40T00:00:00 upgrade from a to b done',
          ] as unknown as string[],
          logs: [
            {
              source: 'hub',
              lines: [
                5,
                null,
                '{',
                '[]',
                '{"time":"yesterday","msg":"x"}',
                '{"time":1e30}',
                '{"time":"1"}',
                `{"time":${String(ms('19:04:00'))},"level":"weird","msg":{"a":1},"err":"PLANTSTRINGERR","req":5,"__proto__":{"reqId":"PLANTPROTO"}}`,
              ] as unknown as string[],
            },
            { source: 'nope', lines: ['x'] },
            null,
            { source: 'printing', lines: 'not an array' },
          ] as unknown as NonNullable<EvidenceBundleInput['logs']>,
        }),
      );
      expect(result.text).toContain('== Monitor ==');
      expect(result.text).toContain('2026-11-16T19:04:00.000Z hub INFO');
      expect(result.text).not.toMatch(/PLANT/);
      expect(result.omitted.logLinesWithoutTime).toBe(7);
    }
  });

  it('refuses options that cannot make a bounded bundle', () => {
    expect(() => build(fullInput(), { maxChars: 500 })).toThrow(RangeError);
    expect(() => build(fullInput(), { caps: { logs: 10 } })).toThrow(RangeError);
    expect(() => build(fullInput(), { windowMinutes: -1 })).toThrow(RangeError);
  });
});

describe('buildEvidenceBundle: caps, maxChars and cut marks', () => {
  it('cuts a long stack to its cap at a line boundary, marked', () => {
    const stack = Array.from(
      { length: 400 },
      (_, i) => `    at fn${String(i)} (file.ts:${String(i)}:1)`,
    ).join('\n');
    const result = build(fullInput({ incident: screenIncident({ stack, componentStack: null }) }), {
      caps: { stack: 500 },
    });
    const lines = sectionOf(result.text, 'Stack');
    expect(lines[0]).toBe('JavaScript stack:');
    const body = lines.slice(1);
    expect(body.slice(0, -1).every((l) => /^ {4}at fn(\d+) \(file\.ts:\1:1\)$/.test(l))).toBe(true);
    expect(body.at(-1)).toMatch(/^\(cut: \d+ more lines\)$/);
    expect(body.join('\n').length).toBeLessThanOrEqual(500);
    const shown = body.length - 1;
    expect(body.at(-1)).toBe(`(cut: ${String(400 - shown)} more lines)`);
    expect(result.sections.find((s) => s.name === 'Stack')?.cut).toBe(true);
    expect(result.omitted.cutSections).toEqual(['Stack']);
  });

  it('never goes over maxChars, cuts whole lines only and keeps every section', () => {
    const history = Array.from({ length: 50 }, (_, i) => ({
      at: new Date(ms('19:00:00') + i * 1000).toISOString(),
      type: 'SEEN' as const,
      by: `Front ${String(i)}`,
      count: 1,
      note: `note ${String(i)} ${'n'.repeat(250)} END`,
    }));
    const stack = Array.from(
      { length: 300 },
      (_, i) => `    at fn${String(i)} (file.ts:${String(i)}:1)`,
    ).join('\n');
    const logLines = Array.from({ length: 3_000 }, (_, i) =>
      pino({ time: ms('19:03:00') + i * 50, msg: `line ${String(i)} END`, reqId: `r${String(i)}` }),
    );
    for (const maxChars of [2_000, 5_000, 20_000, 60_000]) {
      const result = build(
        fullInput({
          incident: screenIncident({ history, stack, componentStack: stack }),
          logs: [{ source: 'hub', lines: logLines }],
        }),
        { maxChars },
      );
      expect(result.text.length).toBeLessThanOrEqual(maxChars);
      expect(headings(result.text)).toEqual([
        'Incident',
        'Timeline',
        'Stack',
        'Release',
        'Hub now',
        'Monitor',
        'Logs',
      ]);
      for (const l of sectionOf(result.text, 'Logs').filter((x) => x.startsWith('2026-')))
        expect(l).toMatch(/ hub INFO line (\d+) END \| reqId=r\1$/);
      for (const l of sectionOf(result.text, 'Timeline').filter((x) => x.startsWith('2026-')))
        expect(l).toMatch(/ SEEN x1 by Front (\d+): note \1 n+ END$/);
      for (const l of sectionOf(result.text, 'Stack').filter((x) => x.startsWith('    at')))
        expect(l).toMatch(/^ {4}at fn(\d+) \(file\.ts:\1:1\)$/);
      expect(result.omitted.logLinesForRoom).toBeGreaterThan(0);
      expect(result.omitted.logLines).toBe(
        result.omitted.logLinesForRoom + result.omitted.logLinesOutsideWindow,
      );
      expect(sectionOf(result.text, 'Logs').at(-1)).toContain(
        `${String(result.omitted.logLinesForRoom)} for room`,
      );
      expect(result.omitted.cutSections).toContain('Logs');
      expect(summarizeBundle(result)).toContain(
        `${result.omitted.logLines.toLocaleString('en-US')} log lines left out`,
      );
    }
  });
});

describe('buildEvidenceBundle: determinism', () => {
  it('gives the same text for the same evidence in any order', () => {
    const sameTime = ms('19:04:00');
    const hub = [
      ...hubLogs(),
      ...Array.from({ length: 40 }, (_, i) =>
        pino({ time: sameTime, msg: `same ${String(i % 7)}` }),
      ),
      ...Array.from({ length: 40 }, (_, i) =>
        pino({
          time: ms('19:03:00') + i * 1000,
          level: i % 5 === 0 ? 40 : 30,
          msg: `m${String(i)}`,
        }),
      ),
    ];
    const printing = Array.from({ length: 30 }, (_, i) =>
      JSON.stringify({
        event: 'printer_health',
        printerId: `p-${String(i % 3)}`,
        checkedAt: at('19:04:00'),
      }),
    );
    const base = fullInput({
      incident: screenIncident({
        history: [
          { at: at('19:04:00'), type: 'SEEN', by: 'Front 2', count: 1 },
          { at: at('19:04:00'), type: 'SEEN', by: 'Front 1', count: 1 },
          { at: at('19:02:00'), type: 'ACKNOWLEDGED', by: 'Manager' },
          { at: at('19:00:00'), type: 'OPENED', by: 'Front 1', count: 1 },
        ],
        deviceNames: ['Front 2', 'Front 1', 'Bar'],
        deviceCount: 3,
      }),
      alerts: [
        ...alerts,
        {
          kind: 'FIRING',
          checkId: 'disk',
          severity: 'critical',
          summary: 'full',
          since: at('19:02:30'),
          at: at('19:02:30'),
        },
      ] as AlertNotification[],
      logs: [
        { source: 'hub', lines: hub },
        { source: 'printing', lines: printing },
      ],
    });
    const opts = { caps: { logs: 2_500 } };
    const expected = build(base, opts).text;
    for (let seed = 1; seed <= 12; seed += 1) {
      const incident = base.incident;
      const shuffledState = {
        alerts: Object.fromEntries(shuffled(Object.entries(monitorState.alerts), seed)),
      } as AlertState;
      const input: EvidenceBundleInput = {
        ...base,
        incident: {
          ...incident,
          history: shuffled(incident.history, seed),
          deviceNames: shuffled(incident.deviceNames, seed),
        },
        monitorState: shuffledState,
        alerts: shuffled(base.alerts!, seed),
        releases: shuffled(base.releases!, seed),
        logs: shuffled(
          base.logs!.map((l) => ({ source: l.source, lines: shuffled(l.lines, seed + 100) })),
          seed,
        ),
      };
      expect(build(input, opts).text).toBe(expected);
    }
  });
});

describe('buildEvidenceBundle: every piece of free text is cleaned', () => {
  it('passes each free-text field through clean before it is shown', () => {
    const seen: string[] = [];
    const tag = (text: string) => {
      seen.push(text);
      return `«${text}»`;
    };
    const input = fullInput({
      incident: screenIncident({
        history: [{ at: at('19:04:00'), type: 'ACKNOWLEDGED', by: 'Sam', note: 'reloaded it' }],
      }),
      logs: [
        {
          source: 'hub',
          lines: [...hubLogs(), '2026-11-16T19:04:30Z WARN printer offline'],
        },
      ],
    });
    const text = build(input, { clean: tag }).text;
    for (const expected of [
      'Title: «The order screen crashed»',
      "Detail: «Cannot read properties of undefined (reading 'size')»",
      'Screen: «order»',
      'App: «POS» «1.8.0»',
      'Devices: 2 («Front 1», «Front 2»)',
      '«ACKNOWLEDGED» by «Sam»: «reloaded it»',
      "«TypeError: Cannot read properties of undefined (reading 'size')",
      '    at renderWithHooks (react-dom.js:100:1)»',
      '    at App»',
      'upgrade from bbb222 to ccc333 done»',
      ': «The disk is almost full (97%).»',
      'FIRING» «outbox» «warning»: «Screen updates are waiting (2 min).»',
      'hub ERROR «order save failed»',
      'err.message="«duplicate key»"',
      'err.stack="«Error: dup | at a»"',
      'url=«/v1/orders/abc/lines»',
      '2026-11-16T19:04:30.000Z hub «WARN printer offline»',
    ])
      expect(text).toContain(expected);
    for (const raw of [
      'The order screen crashed',
      'reloaded it',
      'Sam',
      'order save failed',
      'duplicate key',
      'WARN printer offline',
      'Screen updates are waiting (2 min).',
      'The disk is almost full (97%).',
      'upgrade from bbb222 to ccc333 done',
    ])
      expect(seen).toContain(raw);
  });
});

describe('buildEvidenceBundle: the guard refuses personal data', () => {
  const EMAIL = 'dana.plant@example.com';
  const PHONE = '831-555-0199';
  const plantLog = (record: Record<string, unknown>) => [
    pino({ time: ms('19:04:05'), level: 50, msg: 'ok', ...record }),
  ];
  const cases: {
    position: string;
    section: string;
    input: (value: string) => EvidenceBundleInput;
  }[] = [
    {
      position: 'title',
      section: 'Incident',
      input: (v) => fullInput({ incident: screenIncident({ title: `Crash for ${v}` }) }),
    },
    {
      position: 'detail',
      section: 'Incident',
      input: (v) => fullInput({ incident: screenIncident({ detail: `bad value ${v}` }) }),
    },
    {
      position: 'device name',
      section: 'Incident',
      input: (v) => fullInput({ incident: screenIncident({ deviceNames: [v] }) }),
    },
    {
      position: 'app version',
      section: 'Incident',
      input: (v) => fullInput({ incident: screenIncident({ appVersion: v }) }),
    },
    {
      position: 'history note',
      section: 'Timeline',
      input: (v) =>
        fullInput({
          incident: screenIncident({
            history: [{ at: at('19:04:00'), type: 'RESOLVED', by: 'Sam', note: `called ${v}` }],
          }),
        }),
    },
    {
      position: 'history by',
      section: 'Timeline',
      input: (v) =>
        fullInput({
          incident: screenIncident({ history: [{ at: at('19:04:00'), type: 'SEEN', by: v }] }),
        }),
    },
    {
      position: 'stack',
      section: 'Stack',
      input: (v) => fullInput({ incident: screenIncident({ stack: `Error: ${v}\n    at x` }) }),
    },
    {
      position: 'component stack',
      section: 'Stack',
      input: (v) => fullInput({ incident: screenIncident({ componentStack: `\n    at ${v}` }) }),
    },
    {
      position: 'release line',
      section: 'Release',
      input: (v) =>
        fullInput({ releases: [`2026-11-16T18:59:00 upgrade from a to b done by ${v}`] }),
    },
    { position: 'hub version', section: 'Header', input: (v) => fullInput({ hubVersion: v }) },
    {
      position: 'monitor summary',
      section: 'Monitor',
      input: (v) =>
        fullInput({
          monitorState: {
            alerts: { disk: { severity: 'warning', since: at('19:00:00'), summary: v, runs: 2 } },
          },
        }),
    },
    {
      position: 'monitor check id',
      section: 'Monitor',
      input: (v) =>
        fullInput({
          monitorState: {
            alerts: { [v]: { severity: 'warning', since: at('19:00:00'), summary: 's', runs: 2 } },
          },
        }),
    },
    {
      position: 'alert summary',
      section: 'Monitor',
      input: (v) =>
        fullInput({
          alerts: [
            {
              kind: 'FIRING',
              checkId: 'x',
              severity: 'warning',
              summary: v,
              since: at('19:03:00'),
              at: at('19:03:00'),
            },
          ],
        }),
    },
    {
      position: 'log msg',
      section: 'Logs',
      input: (v) =>
        fullInput({ logs: [{ source: 'hub', lines: plantLog({ msg: `lookup ${v}` }) }] }),
    },
    {
      position: 'log err.message',
      section: 'Logs',
      input: (v) =>
        fullInput({
          logs: [{ source: 'hub', lines: plantLog({ err: { type: 'E', message: v } }) }],
        }),
    },
    {
      position: 'log err.stack',
      section: 'Logs',
      input: (v) =>
        fullInput({
          logs: [{ source: 'hub', lines: plantLog({ err: { type: 'E', stack: `E\n at ${v}` } }) }],
        }),
    },
    {
      position: 'log url path',
      section: 'Logs',
      input: (v) =>
        fullInput({
          logs: [
            {
              source: 'hub',
              lines: plantLog({ req: { method: 'GET', url: `/v1/customers/${v}` } }),
            },
          ],
        }),
    },
    {
      position: 'log reqId',
      section: 'Logs',
      input: (v) => fullInput({ logs: [{ source: 'hub', lines: plantLog({ reqId: v }) }] }),
    },
    {
      position: 'printing log',
      section: 'Logs',
      input: (v) =>
        fullInput({
          logs: [
            {
              source: 'printing',
              lines: [JSON.stringify({ event: 'x', status: v, checkedAt: at('19:04:00') })],
            },
          ],
        }),
    },
    {
      position: 'text log line',
      section: 'Logs',
      input: (v) =>
        fullInput({
          logs: [{ source: 'hub', lines: [`2026-11-16T19:04:00Z customer ${v} not found`] }],
        }),
    },
    {
      position: 'text log line, where it was cut',
      section: 'Logs',
      input: (v) =>
        fullInput({
          logs: [{ source: 'hub', lines: [`2026-11-16T19:04:00Z ${'y'.repeat(290)} ${v}`] }],
        }),
    },
  ];
  const planted = cases.flatMap((c) => [
    { ...c, kind: 'email', value: EMAIL },
    { ...c, kind: 'phone', value: PHONE },
  ]);

  it.each(planted)(
    'a $kind in the $position refuses the whole bundle',
    ({ input, value, section }) => {
      let thrown: unknown;
      try {
        buildEvidenceBundle(input(value), {
          clean: identity,
          hasPersonalData: fakeHasPersonalData,
        });
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(EvidenceBundleRefused);
      const refused = thrown as EvidenceBundleRefused;
      expect(refused.personalData).toBe(true);
      expect(refused.sections).toContain(section);
      expect(refused.flaggedLines).toBeGreaterThan(0);
      const everything = [
        refused.message,
        String(refused),
        JSON.stringify(refused),
        JSON.stringify(
          Object.getOwnPropertyNames(refused).map(
            (k) => (refused as unknown as Record<string, unknown>)[k],
          ),
        ),
      ].join('\n');
      for (const piece of [value, 'dana', 'example.com', '0199', '555'])
        expect(everything).not.toContain(piece);
    },
  );

  it('passes the same evidence once clean removes it', () => {
    for (const c of planted) {
      const result = buildEvidenceBundle(c.input(c.value), options());
      expect(result.text).not.toContain(c.value);
    }
  });

  it('refuses when the detector flags only the whole text', () => {
    const wholeOnly = (text: string) => text.includes('\n== Logs ==');
    expect(() => build(fullInput(), { hasPersonalData: wholeOnly })).toThrow(EvidenceBundleRefused);
    try {
      build(fullInput(), { hasPersonalData: wholeOnly });
    } catch (error) {
      expect((error as EvidenceBundleRefused).sections).toEqual(['(whole text)']);
      expect((error as EvidenceBundleRefused).flaggedLines).toBe(0);
    }
  });

  it.each([
    {
      name: 'the detector throws',
      o: {
        hasPersonalData: () => {
          throw new Error(`saw ${EMAIL}`);
        },
      },
    },
    {
      name: 'the detector answers something odd',
      o: { hasPersonalData: (() => 'yes') as unknown as () => boolean },
    },
    {
      name: 'clean throws',
      o: {
        clean: () => {
          throw new Error(`saw ${EMAIL}`);
        },
      },
    },
    {
      name: 'clean returns something odd',
      o: { clean: (() => undefined) as unknown as (t: string) => string },
    },
  ])('refuses, without the text, when $name', ({ o }) => {
    let thrown: unknown;
    try {
      build(fullInput({ incident: screenIncident({ detail: EMAIL }) }), o);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(EvidenceBundleRefused);
    expect((thrown as EvidenceBundleRefused).checkFailed).toBe(true);
    expect(JSON.stringify(thrown) + String(thrown)).not.toContain(EMAIL);
    expect((thrown as Error).cause).toBeUndefined();
  });
});

describe('buildEvidenceBundle: the built-in secret net', () => {
  const KEY = `cpk_${'Ab3_-'.repeat(8)}xyz`;
  const cases = [
    {
      name: 'an integration key in the detail',
      kind: 'integration-key',
      secret: KEY,
      input: (s: string) => fullInput({ incident: screenIncident({ detail: `key ${s}` }) }),
    },
    {
      name: 'a live Stripe key in a log msg',
      kind: 'stripe-key',
      secret: 'sk_live_51Hxyz', // secret-scan: allow
      input: (s: string) =>
        fullInput({ logs: [{ source: 'hub', lines: [pino({ time: ms('19:04:00'), msg: s })] }] }),
    },
    {
      name: 'a restricted key in a stack',
      kind: 'stripe-key',
      secret: 'rk_live_abc', // secret-scan: allow
      input: (s: string) => fullInput({ incident: screenIncident({ stack: `Error\n at ${s}` }) }),
    },
    {
      name: 'a test key in a history note',
      kind: 'stripe-key',
      secret: 'sk_test_abc', // secret-scan: allow
      input: (s: string) =>
        fullInput({
          incident: screenIncident({
            history: [{ at: at('19:04:00'), type: 'SEEN', by: 'x', note: s }],
          }),
        }),
    },
    {
      name: 'a bearer token in err.message',
      kind: 'bearer-token',
      secret: 'Bearer abcdefghij0123456789', // secret-scan: allow
      input: (s: string) =>
        fullInput({
          logs: [
            {
              source: 'hub',
              lines: [pino({ time: ms('19:04:00'), err: { message: `sent ${s}` } })],
            },
          ],
        }),
    },
    {
      name: 'an authorization header in a text line',
      kind: 'auth-header',
      secret: 'authorization: Basic dXNlcjpwYXNz', // secret-scan: allow
      input: (s: string) =>
        fullInput({ logs: [{ source: 'printing', lines: [`2026-11-16T19:04:00Z ${s}`] }] }),
    },
    {
      name: 'a device token in an alert',
      kind: 'auth-header',
      secret: 'x-device-token=abc123', // secret-scan: allow
      input: (s: string) =>
        fullInput({
          alerts: [
            {
              kind: 'FIRING',
              checkId: 'x',
              severity: 'warning',
              summary: s,
              since: at('19:03:00'),
              at: at('19:03:00'),
            },
          ],
        }),
    },
    {
      name: 'a quoted JSON header in a release line',
      kind: 'auth-header',
      secret: '"authorization":"tok123"',
      input: (s: string) =>
        fullInput({ releases: [`2026-11-16T18:59:00 upgrade from a to b done ${s}`] }),
    },
  ] as const;

  it.each(cases)('refuses $name even when the detector says no', ({ input, secret, kind }) => {
    let thrown: unknown;
    try {
      buildEvidenceBundle(input(secret), { clean: identity, hasPersonalData: never });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(EvidenceBundleRefused);
    const refused = thrown as EvidenceBundleRefused;
    expect(refused.secretKinds).toEqual([kind]);
    expect(refused.personalData).toBe(false);
    const everything = `${refused.message}\n${JSON.stringify(refused)}\n${String(refused)}`;
    expect(everything).not.toContain(secret);
    expect(everything).not.toContain(secret.slice(-6));
  });

  it.each([
    'cpk_short',
    'Bearer short',
    '"authorization":"[redacted]"',
    'x-device-token: [redacted]',
    'the authorization step was skipped',
    'sk_other_thing',
  ])('lets a harmless look-alike through: %s', (text) => {
    expect(() =>
      buildEvidenceBundle(fullInput({ incident: screenIncident({ detail: text }) }), {
        clean: identity,
        hasPersonalData: never,
      }),
    ).not.toThrow();
  });

  it('builds a clean bundle with both checks on', () => {
    expect(() => build()).not.toThrow();
  });
});

describe('buildEvidenceBundle: reshaped first, cleaned after (S0i)', () => {
  const real: EvidenceBundleOptions = { clean: redactTechnicalText, hasPersonalData };
  /** Every place one piece of free text can sit, each ending a line or inside one. */
  const placements: { where: string; input: (value: string) => EvidenceBundleInput }[] = [
    {
      where: 'a plain text log line',
      input: (v) =>
        fullInput({
          logs: [{ source: 'hub', lines: [...hubLogs(), `2026-11-16T19:04:30Z WARN ${v}`] }],
        }),
    },
    {
      where: 'a plain text log line between two others',
      input: (v) =>
        fullInput({
          logs: [
            {
              source: 'hub',
              lines: [
                '2026-11-16T19:03:59Z WARN before',
                `2026-11-16T19:04:00Z WARN ${v}`,
                '2026-11-16T19:04:01Z WARN after',
              ],
            },
          ],
        }),
    },
    {
      where: 'a JSON log message',
      input: (v) =>
        fullInput({
          logs: [{ source: 'hub', lines: [pino({ time: ms('19:04:02'), msg: v, reqId: 'r-1' })] }],
        }),
    },
    {
      where: 'a JSON error message',
      input: (v) =>
        fullInput({
          logs: [
            {
              source: 'printing',
              lines: [pino({ time: ms('19:04:02'), level: 50, err: { message: v } })],
            },
          ],
        }),
    },
    {
      // Its first lines are joined by " | " before cleaning, so a number split over two of its
      // lines stays split (and the guard, seeing the same, does not refuse).
      where: 'a JSON error stack',
      input: (v) =>
        fullInput({
          logs: [
            {
              source: 'printing',
              lines: [pino({ time: ms('19:04:02'), level: 50, err: { stack: v } })],
            },
          ],
        }),
    },
    { where: 'the title', input: (v) => fullInput({ incident: screenIncident({ title: v }) }) },
    { where: 'the detail', input: (v) => fullInput({ incident: screenIncident({ detail: v }) }) },
    {
      where: 'a history note',
      input: (v) =>
        fullInput({
          incident: screenIncident({
            history: [
              { at: at('19:04:00'), type: 'ACKNOWLEDGED', by: 'Sam', note: v },
              { at: at('19:00:00'), type: 'OPENED', by: 'Front 1', count: 4 },
            ],
          }),
        }),
    },
    {
      where: 'the stack',
      input: (v) =>
        fullInput({ incident: screenIncident({ stack: `Error: ${v}\n    at x (a.js:1:2)` }) }),
    },
    {
      where: 'an alert summary',
      input: (v) =>
        fullInput({
          alerts: [{ ...alerts[0], summary: v }] as AlertNotification[],
        }),
    },
  ];

  const numbers = [
    { name: 'two spaces between the groups', line: 'call back 831  555  0142' },
    { name: 'tabs between the groups', line: 'call back 831\t555\t0142' },
    { name: 'line ends between the groups', line: 'call back 831\n555\n0142' },
  ];

  for (const { name, line } of numbers)
    it.each(placements.filter((p) => !(line.includes('\n') && p.where === 'a JSON error stack')))(
      `produces the bundle without the number (${name}) in $where`,
      (p) => {
        const result = buildEvidenceBundle(p.input(line), real);
        for (const digits of ['831', '555', '0142']) expect(result.text).not.toContain(digits);
        expect(result.text).toContain('[phone removed]');
      },
    );

  it('gives the cleaner the collapsed line, and shows exactly what it returned', () => {
    // A cleaner that changes nothing shows what it is handed: the line in its shown shape.
    // (The real cleaner now removes a double-spaced number before any reshaping, so it would
    // never see the collapsed one.)
    const seen: string[] = [];
    buildEvidenceBundle(placements[0]!.input('call back 831  555  0142'), {
      clean: (text: string) => {
        seen.push(text);
        return text;
      },
      hasPersonalData: () => false,
    });
    expect(seen).toContain('WARN call back 831 555 0142');
    const result = buildEvidenceBundle(placements[0]!.input('call back 831  555  0142'), {
      clean: redactTechnicalText,
      hasPersonalData,
    });
    expect(sectionOf(result.text, 'Logs')).toContain(
      '2026-11-16T19:04:30.000Z hub WARN call back [phone removed]',
    );
  });

  it('cleans a line again after cutting it: a cut can leave a number at its edge', () => {
    // 11 digits are not a phone number; cut after ten they would be.
    const long = `${'x'.repeat(279)} 21255501423 and more`;
    const result = buildEvidenceBundle(placements[0]!.input(long), real);
    const cut = sectionOf(result.text, 'Logs').find((l) => l.includes('xxx'))!;
    expect(cut).not.toMatch(/2125550142/);
    expect(cut.endsWith(' (cut)')).toBe(true);
  });

  it('marks the end of a line that would join the next into a number, rather than refuse', () => {
    const lines = [
      '2026-11-16T19:03:00Z call 831 555',
      '2026-11-16T19:03:10Z auth Bearer',
      '2026-11-16T19:03:30Z next',
    ];
    const result = buildEvidenceBundle(fullInput({ logs: [{ source: 'hub', lines }] }), real);
    expect(sectionOf(result.text, 'Logs')).toEqual(
      expect.arrayContaining([
        '2026-11-16T19:03:00.000Z hub call 831 555 (line end)',
        '2026-11-16T19:03:10.000Z hub auth Bearer (line end)',
        '2026-11-16T19:03:30.000Z hub next',
      ]),
    );
  });

  it('is never refused because of reshaping, for any free text the real cleaner cleaned', () => {
    const piece = fc.oneof(
      fc.stringMatching(/^[0-9]{1,4}$/),
      fc.constantFrom(' ', '  ', '   ', '\t', '\t\t', '\n', '\r\n', ' \t ', '\u200b', '\u001b[31m'),
      fc.constantFrom('(', ')', '-', '.', '+', '+1', '1', ',', ':', '/', '#', '%20', 'call ', 'x'),
    );
    const text = fc.array(piece, { minLength: 1, maxLength: 16 }).map((parts) => parts.join(''));
    fc.assert(
      fc.property(text, fc.nat({ max: placements.length - 1 }), (value, i) => {
        let refused: unknown;
        try {
          buildEvidenceBundle(placements[i]!.input(value), real);
        } catch (error) {
          refused = error;
        }
        expect(refused).toBeUndefined();
      }),
      { numRuns: 600, seed: 20_261_116 },
    );
  });
});
