import type { SupportIncident, SupportIncidentDetail } from '@cassidys/contracts';

/** 6:42 PM on Sunday Nov 15, 2026 at the shop (America/Los_Angeles, UTC-8 after Nov 1). */
export const NOW = '2026-11-16T02:42:00.000Z';
export const TZ = 'America/Los_Angeles';

export const minutesBefore = (minutes: number, from = NOW) =>
  new Date(Date.parse(from) - minutes * 60_000).toISOString();

export const ID = {
  crash: '019a0000-0000-7000-8000-00000000a001',
  freeze: '019a0000-0000-7000-8000-00000000a002',
  outbox: '019a0000-0000-7000-8000-00000000a003',
  fixed: '019a0000-0000-7000-8000-00000000a004',
};
export const DEVICE = {
  counter1: { id: '019a0000-0000-7000-8000-00000000d001', name: 'Counter 1' },
  counter2: { id: '019a0000-0000-7000-8000-00000000d002', name: 'Counter 2' },
  kitchen: { id: '019a0000-0000-7000-8000-00000000d003', name: 'Kitchen screen' },
};

export function incident(over: Partial<SupportIncident> = {}): SupportIncident {
  return {
    id: ID.crash,
    source: 'SCREEN',
    kind: 'CRASH',
    severity: 'critical',
    status: 'OPEN',
    title: 'The order screen crashed',
    detail: "Cannot read properties of undefined (reading 'priceCents')",
    app: 'POS',
    appVersion: '1.4.2',
    screen: 'order',
    firstAt: minutesBefore(90),
    lastAt: minutesBefore(5),
    count: 3,
    devices: [DEVICE.counter1, DEVICE.counter2],
    deviceCount: 2,
    acknowledgedAt: null,
    acknowledgedBy: null,
    resolvedAt: null,
    resolvedBy: null,
    ...over,
  };
}

export const crash = incident();
export const freeze = incident({
  id: ID.freeze,
  kind: 'FREEZE',
  severity: 'warning',
  status: 'ACKNOWLEDGED',
  title: 'The kitchen screen stopped responding',
  detail: '',
  app: 'KDS',
  appVersion: '1.4.1',
  screen: 'board',
  firstAt: minutesBefore(60 * 26),
  lastAt: minutesBefore(40),
  count: 4,
  devices: [DEVICE.kitchen],
  deviceCount: 1,
  acknowledgedAt: minutesBefore(30),
  acknowledgedBy: 'Maria',
});
export const outbox = incident({
  id: ID.outbox,
  source: 'MONITOR',
  kind: 'outbox',
  severity: 'critical',
  title: 'Orders are waiting to sync',
  detail: '12 changes have waited more than 10 minutes to reach the ordering service.',
  app: null,
  appVersion: null,
  screen: null,
  firstAt: minutesBefore(20),
  lastAt: minutesBefore(2),
  count: 1,
  devices: [],
  deviceCount: 0,
});
export const fixed = incident({
  id: ID.fixed,
  severity: 'critical',
  status: 'RESOLVED',
  title: 'The back office crashed',
  app: 'ADMIN',
  firstAt: minutesBefore(60 * 24 * 3),
  lastAt: minutesBefore(60 * 24 * 2),
  count: 1,
  devices: [DEVICE.counter1],
  deviceCount: 1,
  resolvedAt: minutesBefore(60 * 24),
  resolvedBy: 'Sam',
});

export const crashDetail: SupportIncidentDetail = {
  ...crash,
  stack:
    "TypeError: Cannot read properties of undefined (reading 'priceCents')\n    at lineTotal (pricing.ts:41:12)\n    at OrderLine (OrderLine.tsx:88:20)",
  componentStack: '\n    at OrderLine\n    at OrderPanel\n    at App',
  frozenMs: null,
  history: [
    { at: minutesBefore(5), type: 'SEEN', by: 'Counter 2', count: 2 },
    { at: minutesBefore(20), type: 'ACKNOWLEDGED', by: 'Maria', note: 'reloaded the terminal' },
    { at: minutesBefore(90), type: 'OPENED', by: 'Counter 1', count: 1 },
  ],
};

export const outboxDetail: SupportIncidentDetail = {
  ...outbox,
  stack: null,
  componentStack: null,
  frozenMs: null,
  history: [{ at: minutesBefore(20), type: 'OPENED', by: 'monitor' }],
};

export const list = (incidents: SupportIncident[], openCount?: number) => ({
  incidents,
  openCount: openCount ?? incidents.filter((i) => i.status === 'OPEN').length,
  truncated: false,
});
