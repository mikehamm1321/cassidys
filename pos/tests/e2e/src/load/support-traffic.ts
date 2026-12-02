/**
 * Support S0 traffic for the Friday rush (docs/specifications/SUPPORT_AGENTS.md, "S0 as built";
 * rule 1 "Never in the way of an order"): what the screens' reporter sends the hub while the
 * rush runs, so the rush can prove its result does not change when the screens report.
 *
 *   --support off          nothing is sent; only the hub's health is sampled (the baseline)
 *   --support normal       every paired device checks in every 30 shop seconds, sends a few
 *                          realistic error reports and one freeze pair over the rush
 *   --support flood        normal, plus one terminal (T3) that sends full 20-entry batches at
 *                          the contract's maximum sizes as fast as it can, with adversarial
 *                          text and a new message every time, and ignores 429 (sends again at
 *                          once). It runs in a worker thread, as a separate screen would: its
 *                          own CPU work does not slow the runner that times the orders.
 *   --support stop-midway  flood, and at shop minute 45 everything stops at once (the flood
 *                          worker is terminated mid-request): the reporter killed mid-rush.
 *
 * Without `--support` nothing here runs and the rush is exactly as before.
 *
 * Clocks. The load hub is handed the rush's shop clock (sim-clock.ts), 15 times the wall
 * clock, and every support limit on the hub reads that clock (`app.clock`): the per-device
 * minute budget (apps/api/src/routes/support.ts ReportBudget) and the 20-new-incidents hour
 * (packages/database/src/support/store.ts) run in shop time. A shop minute is 4 wall seconds.
 * So the schedule here is in shop time too: a check-in every 30 shop seconds is 15 times the
 * wall rate of a real screen, like the orders. For the flood that is harsher than the shop:
 * the hub accepts (and cleans and writes) 15 times as many of its batches per wall second.
 *
 * All requests go through the rush's HTTP helper (http.ts Api) with their own Recorder, so
 * their timings and their answers are counted apart from the orders'. The real screens send
 * no Idempotency-Key; Api adds one to every POST. These routes do not opt into idempotency,
 * so the hub ignores it.
 */
import { performance } from 'node:perf_hooks';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import {
  CLIENT_ERROR_BATCH_MAX,
  CLIENT_ERROR_MESSAGE_MAX,
  CLIENT_ERROR_STACK_MAX,
  CLIENT_ERRORS_PER_MINUTE,
  SCREEN_CHECK_IN_SECONDS,
  type ClientErrorBatch,
  type ClientErrorKind,
  type ClientErrorReport,
  type ScreenCheckIn,
  type SupportApp,
} from '@cassidys/contracts';
import { sql, type Db } from '@cassidys/database';
import type { Check } from './books';
import { Api, Recorder } from './http';
import { rng } from './plan';
import type { SimClock } from './sim-clock';
import { percentile, type MeasureRow } from './stats';

// ---- Modes and devices --------------------------------------------------------------------

export const SUPPORT_MODES = ['off', 'normal', 'flood', 'stop-midway'] as const;
export type SupportMode = (typeof SUPPORT_MODES)[number];

/** `--support=<mode>` or `--support <mode>`; undefined when the flag is absent. */
export function parseSupportMode(argv: readonly string[]): SupportMode | undefined {
  let raw: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] ?? '';
    if (a.startsWith('--support=')) raw = a.slice('--support='.length);
    else if (a === '--support') raw = argv[i + 1] ?? '';
  }
  if (raw === undefined) return undefined;
  if (!(SUPPORT_MODES as readonly string[]).includes(raw))
    throw new Error(`--support must be one of ${SUPPORT_MODES.join(', ')} (got "${raw}")`);
  return raw as SupportMode;
}

/** The rush's paired devices (seed.ts DEVICES) and the app each one runs. */
export const SUPPORT_DEVICES = {
  T1: 'POS',
  T2: 'POS',
  T3: 'POS',
  OFFICE: 'ADMIN',
  WATCH: 'POS',
  KDS: 'KDS',
  PHONE1: 'DRIVER',
  PHONE2: 'DRIVER',
  PHONE3: 'DRIVER',
} as const satisfies Record<string, SupportApp>;
export type SupportDevice = keyof typeof SUPPORT_DEVICES;
export const SUPPORT_DEVICE_NAMES = Object.keys(SUPPORT_DEVICES) as SupportDevice[];

/** The flooding terminal: a counter terminal that also rings orders. */
export const FLOOD_DEVICE: SupportDevice = 'T3';
/** stop-midway: the shop minute (from 15:30) at which every reporter stops. */
export const STOP_MIDWAY_MINUTE = 45;
export const CHECK_IN_SHOP_MS = SCREEN_CHECK_IN_SECONDS * 1000;
/** As a build reports itself (packages/ui buildVersion: version + Vite hash). */
export const APP_VERSION = '0.0.1+Bq7xK2mZ';

const FLOOD_COUNT = 1_000;

// ---- Schedule (pure) ------------------------------------------------------------------------

/** Shop-ms of a device's n-th check-in: from the rush start, its own phase, every 30 s. */
export function checkInAt(startMs: number, phaseMs: number, n: number): number {
  return startMs + phaseMs + n * CHECK_IN_SHOP_MS;
}

/** Each device's phase in its 30-second cycle (screens are not switched on together). */
export function checkInPhases(seed: number): Record<SupportDevice, number> {
  const r = rng(seed ^ 0x5eed5);
  const out = {} as Record<SupportDevice, number>;
  for (const d of SUPPORT_DEVICE_NAMES) out[d] = Math.floor(r() * CHECK_IN_SHOP_MS);
  return out;
}

export interface PlannedReport {
  device: SupportDevice;
  /** Shop minutes from 15:30 at which it is sent. */
  atMinute: number;
  what: 'errors' | 'freeze-start' | 'freeze-end';
  batch: ClientErrorBatch;
}

/**
 * What the screens report over the rush, in send order: per device 2 to 4 error batches of 1
 * to 3 entries (from the app's own small set of realistic errors, so one problem on several
 * screens is one incident), and one freeze: the report sent while the page is still frozen
 * (about 10 s) and, when it answers again, the full length with the same `occurredAt`.
 * `skip` leaves a device out (the flooding terminal sends its flood instead).
 */
export function supportSchedule(
  seed: number,
  startMs: number,
  minutes: number,
  skip: readonly SupportDevice[] = [],
): PlannedReport[] {
  const r = rng(seed ^ 0xe7707);
  const out: PlannedReport[] = [];
  const at = (m: number) => new Date(startMs + Math.round(m * 60_000)).toISOString();
  for (const device of SUPPORT_DEVICE_NAMES) {
    const app = SUPPORT_DEVICES[device];
    const batches = 2 + Math.floor(r() * 3);
    const planned: PlannedReport[] = [];
    for (let b = 0; b < batches; b++) {
      const atMinute = 1 + r() * (minutes - 2);
      const entries = 1 + Math.floor(r() * 3);
      const reports: ClientErrorReport[] = [];
      for (let e = 0; e < entries; e++) {
        const pool = ERRORS[app];
        const template = pool[Math.floor(r() * pool.length)] ?? pool[0];
        if (template === undefined) throw new Error(`no error templates for ${app}`);
        reports.push(
          errorReport(app, template, at(atMinute - e * 0.05), 1 + Math.floor(r() * 2) * (e + 1)),
        );
      }
      planned.push({ device, atMinute, what: 'errors', batch: { reports } });
    }
    const freezeMinute = 5 + r() * (minutes - 15);
    const firstMs = 10_000 + Math.floor(r() * 1_500);
    const fullMs = firstMs + 2_000 + Math.floor(r() * 25_000);
    const occurredAt = at(freezeMinute);
    planned.push(
      {
        device,
        atMinute: freezeMinute + firstMs / 60_000,
        what: 'freeze-start',
        batch: { reports: [freezeReport(app, occurredAt, firstMs)] },
      },
      {
        device,
        atMinute: freezeMinute + fullMs / 60_000,
        what: 'freeze-end',
        batch: { reports: [freezeReport(app, occurredAt, fullMs)] },
      },
    );
    if (!skip.includes(device)) out.push(...planned);
  }
  return out.sort((a, b) => a.atMinute - b.atMinute);
}

// ---- Payloads (pure) ------------------------------------------------------------------------

export function checkInBody(app: SupportApp, closing = false): ScreenCheckIn {
  return { app, appVersion: APP_VERSION, closing };
}

interface ErrorTemplate {
  kind: Exclude<ClientErrorKind, 'FREEZE'>;
  message: string;
  screen: string;
  /** The top frames, innermost first; the rest of the stack is React and the router. */
  frames: string[];
  component?: string[];
}

/** A few realistic failures per app (what an uncaught error in these screens looks like). */
export const ERRORS: Record<SupportApp, ErrorTemplate[]> = {
  POS: [
    {
      kind: 'ERROR',
      message: "TypeError: Cannot read properties of undefined (reading 'lines')",
      screen: 'order',
      frames: ['cartTotals', 'OrderPanel', 'renderWithHooks'],
    },
    {
      kind: 'REJECTION',
      message: 'TypeError: Failed to fetch',
      screen: 'order',
      frames: ['hubFetch', 'sendCommand', 'flushOutbox'],
    },
    {
      kind: 'CRASH',
      message: "TypeError: Cannot read properties of null (reading 'displayNumber')",
      screen: 'board',
      frames: ['OrderCard', 'renderWithHooks', 'mountIndeterminateComponent'],
      component: ['OrderCard', 'OrderBoard', 'ErrorBoundary', 'Shell', 'App'],
    },
  ],
  KDS: [
    {
      kind: 'ERROR',
      message: 'RangeError: Invalid time value',
      screen: 'board',
      frames: ['ageLabel', 'TicketCard', 'renderWithHooks'],
    },
    {
      kind: 'REJECTION',
      message: 'Error: WebSocket closed before the subscription was confirmed (code 1006)',
      screen: 'board',
      frames: ['subscribe', 'connectRealtime', 'onReconnect'],
    },
  ],
  ADMIN: [
    {
      kind: 'ERROR',
      message: "TypeError: Cannot read properties of undefined (reading 'map')",
      screen: 'reports',
      frames: ['SalesTable', 'renderWithHooks', 'updateFunctionComponent'],
    },
    {
      kind: 'REJECTION',
      message: 'Error: Request timed out after 10000 ms',
      screen: 'support',
      frames: ['getJson', 'loadIncidents', 'refresh'],
    },
  ],
  DRIVER: [
    {
      kind: 'ERROR',
      message: 'TypeError: navigator.geolocation is undefined',
      screen: 'stops',
      frames: ['whereAmI', 'StopList', 'renderWithHooks'],
    },
    {
      kind: 'REJECTION',
      message: 'AbortError: The operation was aborted.',
      screen: 'run',
      frames: ['hubFetch', 'markDelivered', 'onConfirm'],
    },
  ],
};

const REACT_FRAMES = [
  'renderWithHooks',
  'updateFunctionComponent',
  'beginWork',
  'beginWork$1',
  'performUnitOfWork',
  'workLoopSync',
  'renderRootSync',
  'recoverFromConcurrentError',
  'performConcurrentWorkOnRoot',
  'workLoop',
  'flushWork',
  'performWorkUntilDeadline',
];

/** A browser stack of realistic size (about 1 to 2 kB): the app's frames, then React's. */
export function realisticStack(app: SupportApp, t: ErrorTemplate): string {
  const bundle = `http://hub.local:4000/${app.toLowerCase()}/assets/index-Bq7xK2mZ.js`;
  const vendor = `http://hub.local:4000/${app.toLowerCase()}/assets/vendor-react-C8sd9aQw.js`;
  const lines = [t.message];
  t.frames.forEach((f, i) =>
    lines.push(`    at ${f} (${bundle}:${String(41 + i)}:${String(18823 + i * 977)})`),
  );
  REACT_FRAMES.forEach((f, i) =>
    lines.push(`    at ${f} (${vendor}:${String(8 + (i % 3))}:${String(12001 + i * 4111)})`),
  );
  return lines.join('\n').slice(0, CLIENT_ERROR_STACK_MAX);
}

export function errorReport(
  app: SupportApp,
  t: ErrorTemplate,
  occurredAt: string,
  count = 1,
): ClientErrorReport {
  return {
    app,
    appVersion: APP_VERSION,
    kind: t.kind,
    message: t.message,
    stack: realisticStack(app, t),
    ...(t.component === undefined
      ? {}
      : { componentStack: t.component.map((c) => `\n    at ${c}`).join('') }),
    screen: t.screen,
    occurredAt,
    count,
  };
}

const FREEZE_SCREEN: Record<SupportApp, string> = {
  POS: 'order',
  KDS: 'board',
  ADMIN: 'reports',
  DRIVER: 'stops',
};

export function freezeReport(
  app: SupportApp,
  occurredAt: string,
  frozenMs: number,
): ClientErrorReport {
  return {
    app,
    appVersion: APP_VERSION,
    kind: 'FREEZE',
    message: '',
    screen: FREEZE_SCREEN[app],
    occurredAt,
    frozenMs,
    count: 1,
  };
}

/** `pattern` repeated to exactly `length` characters. */
export function fill(pattern: string, length: number): string {
  return pattern.repeat(Math.ceil(length / pattern.length)).slice(0, length);
}

/**
 * Text built to be expensive to clean (packages/domain support redaction: phone numbers in
 * many shapes, emails, percent-encoding, key=value pairs): thousands of short digit groups,
 * long runs of `a@a@`, `%2D` sequences and `key=key=`, and a mix of them.
 */
export const ADVERSARIAL = {
  digits: '12 345 6 78 9012 3 45 ',
  at: 'a@a@',
  percent: '%2D',
  keys: 'key=key=',
  mixed: '1 a@a@ %2D key=key= 2-3 (4) ',
} as const;
export type AdversarialKind = keyof typeof ADVERSARIAL;
const ADVERSARIAL_KINDS = Object.keys(ADVERSARIAL) as AdversarialKind[];

/** Bijective base 26 in letters only: a, b, …, z, aa, ab, … Distinct for every n ≥ 0. */
export function letters(n: number): string {
  let s = '';
  let k = n + 1;
  while (k > 0) {
    k -= 1;
    s = String.fromCharCode(97 + (k % 26)) + s;
    k = Math.floor(k / 26);
  }
  return s;
}

/**
 * Report number `n` of the flood: a message of the maximum length that no other report has
 * (the distinct part is letters, which the fingerprint keeps; digits it would fold), both
 * stacks at the maximum, the maximum count. Never a CRASH: a crash always opens its own
 * incident by design (spec, Limits), so the flood caps apply to errors and rejections.
 */
export function floodReport(n: number, occurredAt: string): ClientErrorReport {
  const a = ADVERSARIAL[ADVERSARIAL_KINDS[n % ADVERSARIAL_KINDS.length] ?? 'mixed'];
  const b = ADVERSARIAL[ADVERSARIAL_KINDS[(n + 1) % ADVERSARIAL_KINDS.length] ?? 'digits'];
  const c = ADVERSARIAL[ADVERSARIAL_KINDS[(n + 2) % ADVERSARIAL_KINDS.length] ?? 'at'];
  const head = `FloodError ${letters(n)} happened: `;
  return {
    app: 'POS',
    appVersion: APP_VERSION,
    kind: n % 2 === 0 ? 'ERROR' : 'REJECTION',
    message: head + fill(a, CLIENT_ERROR_MESSAGE_MAX - head.length),
    stack: fill(b, CLIENT_ERROR_STACK_MAX),
    componentStack: fill(c, CLIENT_ERROR_STACK_MAX),
    screen: 'order',
    occurredAt,
    count: FLOOD_COUNT,
  };
}

/** The flood's batch number `k`: 20 reports, numbered on from the batch before. */
export function floodBatch(k: number, occurredAt: string): ClientErrorBatch {
  const reports: ClientErrorReport[] = [];
  for (let i = 0; i < CLIENT_ERROR_BATCH_MAX; i++)
    reports.push(floodReport(k * CLIENT_ERROR_BATCH_MAX + i, occurredAt));
  return { reports };
}

/** The bytes the hub's budget counts: message and both stacks, UTF-8. */
export function reportBytes(batch: ClientErrorBatch): number {
  let bytes = 0;
  for (const r of batch.reports)
    bytes +=
      Buffer.byteLength(r.message) +
      Buffer.byteLength(r.stack ?? '') +
      Buffer.byteLength(r.componentStack ?? '');
  return bytes;
}

// ---- Counting -------------------------------------------------------------------------------

export interface RouteTally {
  sent: number;
  accepted: number;
  refused: number;
  other: number;
  /** Entries in accepted batches (client-errors only). */
  entriesAccepted: number;
  /** Status -> count, for anything not accepted or refused. */
  otherStatuses: Record<string, number>;
}
export const emptyTally = (): RouteTally => ({
  sent: 0,
  accepted: 0,
  refused: 0,
  other: 0,
  entriesAccepted: 0,
  otherStatuses: {},
});

export function tallyAnswer(t: RouteTally, status: number, entries = 0): void {
  t.sent += 1;
  if (status === 200 || status === 204) {
    t.accepted += 1;
    t.entriesAccepted += entries;
  } else if (status === 429) t.refused += 1;
  else {
    t.other += 1;
    t.otherStatuses[String(status)] = (t.otherStatuses[String(status)] ?? 0) + 1;
  }
}

// ---- The flood worker -----------------------------------------------------------------------

interface FloodWorkerData {
  role: 'support-flood';
  hubUrl: string;
  token: string;
  clock: ReturnType<SimClock['snapshot']>;
}
interface FloodResult {
  tally: RouteTally;
  samples: number[];
  unexpected: string[];
  bytesPerBatch: number;
}

async function runFloodWorker(data: FloodWorkerData): Promise<void> {
  const { SimClock: Clock } = await import('./sim-clock');
  const clock = new Clock(data.clock);
  const rec = new Recorder();
  const api = new Api(() => data.hubUrl, rec);
  const tally = emptyTally();
  const state = { stopping: false };
  let bytesPerBatch = 0;
  parentPort?.on('message', (m: { cmd?: string }) => {
    if (m.cmd === 'stop') state.stopping = true;
  });
  // The tally is posted after every answer and the timings every second, so a worker that is
  // terminated (stop-midway) has still told what it was answered.
  let lastPost = 0;
  const post = (done: boolean, full: boolean) => {
    parentPort?.postMessage({
      done,
      tally,
      bytesPerBatch,
      ...(full ? { samples: rec.samples['flood'] ?? [], unexpected: rec.unexpected } : {}),
    });
  };
  for (let k = 0; !state.stopping; k++) {
    const batch = floodBatch(k, clock.nowIso());
    if (k === 0) bytesPerBatch = reportBytes(batch);
    const res = await api.call(undefined, 'POST', '/client-errors', {
      headers: { 'x-device-token': data.token },
      body: batch,
      metric: 'flood',
      expect: [200, 429],
    });
    tallyAnswer(tally, res.status, res.status === 200 ? batch.reports.length : 0);
    // A 429 is ignored: the next batch goes at once.
    const full = performance.now() - lastPost > 1000;
    if (full) lastPost = performance.now();
    post(false, full);
    // let a stop message in
    await new Promise((r) => setImmediate(r));
  }
  post(true, true);
}

if (!isMainThread && (workerData as FloodWorkerData | undefined)?.role === 'support-flood')
  void runFloodWorker(workerData as FloodWorkerData);

// ---- The traffic, live ----------------------------------------------------------------------

export interface LoopSample {
  /** Wall ms since the traffic started. */
  t: number;
  p50: number;
  p99: number;
  max: number;
}

export interface SupportTrafficOptions {
  mode: SupportMode;
  hubUrl: () => string;
  clock: SimClock;
  seed: number;
  /** Shop ms at 15:30, minute 0 of the plan. */
  startMs: number;
  minutes: number;
  /** Device tokens by the seed's device names. */
  tokens: Record<SupportDevice, string>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class SupportTraffic {
  readonly rec = new Recorder();
  readonly api: Api;
  readonly checkIns: Record<string, RouteTally> = {};
  readonly reports: Record<string, RouteTally> = {};
  /** Entries (by `count`) each device had accepted, by kind group. */
  readonly sentCounts: Record<string, { errors: number; freezes: number }> = {};
  readonly loop: LoopSample[] = [];
  healthNull = 0;
  flood: FloodResult | undefined;
  floodStoppedAtMinute: number | undefined;
  stoppedAtMinute: number | undefined;
  private running = false;
  private tasks: Promise<void>[] = [];
  private worker: Worker | undefined;
  private wallStart = 0;
  private floodDone: Promise<void> | undefined;

  get startMs(): number {
    return this.o.startMs;
  }

  constructor(private readonly o: SupportTrafficOptions) {
    this.api = new Api(o.hubUrl, this.rec);
  }

  get sending(): boolean {
    return this.o.mode !== 'off';
  }
  get flooding(): boolean {
    return this.o.mode === 'flood' || this.o.mode === 'stop-midway';
  }

  private minute(): number {
    return (this.o.clock.nowMs() - this.o.startMs) / 60_000;
  }
  private live(): boolean {
    if (!this.running) return false;
    if (this.o.mode === 'stop-midway' && this.minute() >= STOP_MIDWAY_MINUTE) return false;
    return true;
  }
  private async untilShop(atMs: number): Promise<void> {
    while (this.live() && this.o.clock.nowMs() < atMs)
      await sleep(Math.min(250, this.o.clock.wallMsUntil(atMs) + 1));
  }

  start(): void {
    this.running = true;
    this.wallStart = Date.now();
    this.tasks.push(this.healthLoop());
    if (!this.sending) return;
    const phases = checkInPhases(this.o.seed);
    for (const d of SUPPORT_DEVICE_NAMES) {
      this.checkIns[d] = emptyTally();
      this.reports[d] = emptyTally();
      this.sentCounts[d] = { errors: 0, freezes: 0 };
      this.tasks.push(this.checkInLoop(d, phases[d]));
    }
    const skip = this.flooding ? [FLOOD_DEVICE] : [];
    const plan = supportSchedule(this.o.seed, this.o.startMs, this.o.minutes, skip);
    for (const d of SUPPORT_DEVICE_NAMES)
      this.tasks.push(
        this.reportLoop(
          d,
          plan.filter((p) => p.device === d),
        ),
      );
    if (this.flooding) this.startFlood();
    if (this.o.mode === 'stop-midway') this.tasks.push(this.stopMidway());
  }

  private async checkInLoop(d: SupportDevice, phaseMs: number): Promise<void> {
    const tally = this.checkIns[d] ?? emptyTally();
    for (let n = 0; ; n++) {
      await this.untilShop(checkInAt(this.o.startMs, phaseMs, n));
      if (!this.live()) return;
      const res = await this.api.call(undefined, 'POST', '/screens/check-in', {
        headers: { 'x-device-token': this.o.tokens[d] },
        body: checkInBody(SUPPORT_DEVICES[d]),
        metric: 'checkIn',
        expect: [204],
      });
      tallyAnswer(tally, res.status);
    }
  }

  private async reportLoop(d: SupportDevice, plan: PlannedReport[]): Promise<void> {
    const tally = this.reports[d] ?? emptyTally();
    const sent = this.sentCounts[d] ?? { errors: 0, freezes: 0 };
    for (const p of plan) {
      await this.untilShop(this.o.startMs + p.atMinute * 60_000);
      if (!this.live()) return;
      const res = await this.api.call(undefined, 'POST', '/client-errors', {
        headers: { 'x-device-token': this.o.tokens[d] },
        body: p.batch,
        metric: 'clientErrors',
        expect: [200],
      });
      tallyAnswer(tally, res.status, p.batch.reports.length);
      if (res.status === 200) {
        if (p.what === 'errors') sent.errors += p.batch.reports.reduce((n, r) => n + r.count, 0);
        else if (p.what === 'freeze-start') sent.freezes += 1;
      }
    }
  }

  private async healthLoop(): Promise<void> {
    while (this.running) {
      const res = await this.api.call<{ eventLoopDelayMs?: LoopSample | null }>(
        undefined,
        'GET',
        '/health',
        { metric: 'health', expect: [200, 503] },
      );
      const e = res.body.eventLoopDelayMs;
      // Null until a restarted hub has measured its loop.
      if (e === undefined || e === null) this.healthNull += 1;
      else this.loop.push({ t: Date.now() - this.wallStart, p50: e.p50, p99: e.p99, max: e.max });
      await sleep(1000);
    }
  }

  private startFlood(): void {
    const data: FloodWorkerData = {
      role: 'support-flood',
      hubUrl: this.o.hubUrl(),
      token: this.o.tokens[FLOOD_DEVICE],
      clock: this.o.clock.snapshot(),
    };
    const worker = new Worker(new URL(import.meta.url), { workerData: data });
    this.worker = worker;
    this.flood = { tally: emptyTally(), samples: [], unexpected: [], bytesPerBatch: 0 };
    this.floodDone = new Promise<void>((done) => {
      worker.on(
        'message',
        (m: {
          done: boolean;
          tally: RouteTally;
          bytesPerBatch: number;
          samples?: number[];
          unexpected?: string[];
        }) => {
          const f = this.flood ?? { tally: m.tally, samples: [], unexpected: [], bytesPerBatch: 0 };
          f.tally = m.tally;
          f.bytesPerBatch = m.bytesPerBatch;
          if (m.samples !== undefined) f.samples = m.samples;
          if (m.unexpected !== undefined) f.unexpected = m.unexpected;
          this.flood = f;
          if (m.done) done();
        },
      );
      worker.on('error', (e: Error) => {
        this.rec.unexpected.push(`flood worker failed: ${e.message}`);
        done();
      });
      worker.on('exit', () => {
        done();
      });
    });
  }

  private async stopMidway(): Promise<void> {
    while (this.running && this.minute() < STOP_MIDWAY_MINUTE) await sleep(200);
    if (!this.running) return;
    this.stoppedAtMinute = this.minute();
    // Killed, not asked: a request in flight is cut off.
    await this.worker?.terminate();
    this.floodStoppedAtMinute = this.minute();
  }

  async stop(): Promise<void> {
    if (this.worker !== undefined && this.floodStoppedAtMinute === undefined) {
      this.worker.postMessage({ cmd: 'stop' });
      await Promise.race([this.floodDone, sleep(60_000)]);
      await this.worker.terminate();
      this.floodStoppedAtMinute = this.minute();
    }
    this.running = false;
    await Promise.all(this.tasks);
  }
}

// ---- What the hub ended with, and the verdict -----------------------------------------------

export interface SupportFacts {
  incidents: number;
  incidentsByKind: Record<string, number>;
  /** Per device name: entries counted on its own incidents (not overflow), by kind group. */
  perDevice: Record<string, { errors: number; freezes: number; overflow: number }>;
  floodOpened: number;
  /** The most OPENED events from the flooding device in any 60 shop minutes. */
  floodOpenedMaxHour: number;
  overflowIncidents: number;
  /** FREEZE incidents per app: their count. */
  freezeCounts: Record<string, number>;
  checkIns: { device: string; lastAt: string; closedAt: string | null }[];
  tables: { table: string; rows: number; bytes: number }[];
}

/** The most timestamps inside any window of `windowMs` (both ends open at the earlier side). */
export function maxInWindow(times: readonly number[], windowMs: number): number {
  const s = [...times].sort((a, b) => a - b);
  let best = 0;
  let lo = 0;
  for (let hi = 0; hi < s.length; hi++) {
    while ((s[hi] ?? 0) - (s[lo] ?? 0) >= windowMs) lo++;
    best = Math.max(best, hi - lo + 1);
  }
  return best;
}

const TABLES = [
  'support_incidents',
  'support_incident_events',
  'support_incident_devices',
  'screen_check_ins',
] as const;

export async function supportFacts(db: Db, locationId: string): Promise<SupportFacts> {
  const kinds = await sql<{ kind: string; n: string }>`
    SELECT kind, count(*)::text AS n FROM support_incidents WHERE location_id = ${locationId}
    GROUP BY kind`.execute(db);
  const incidentsByKind: Record<string, number> = {};
  let incidents = 0;
  for (const k of kinds.rows) {
    incidentsByKind[k.kind] = Number(k.n);
    incidents += Number(k.n);
  }
  const per = await sql<{ name: string; kind: string; n: string }>`
    SELECT dv.name, i.kind, sum(d.count)::text AS n
    FROM support_incident_devices d
    JOIN support_incidents i ON i.id = d.incident_id
    JOIN devices dv ON dv.id = d.device_id
    WHERE d.location_id = ${locationId}
    GROUP BY dv.name, i.kind`.execute(db);
  const perDevice: SupportFacts['perDevice'] = {};
  for (const row of per.rows) {
    const name = row.name.replace(/^Load /, '');
    const p = (perDevice[name] ??= { errors: 0, freezes: 0, overflow: 0 });
    if (row.kind === 'OVERFLOW') p.overflow += Number(row.n);
    else if (row.kind === 'FREEZE') p.freezes += Number(row.n);
    else p.errors += Number(row.n);
  }
  const opened = await sql<{ at: Date }>`
    SELECT e.at FROM support_incident_events e JOIN devices dv ON dv.id = e.device_id
    WHERE e.location_id = ${locationId} AND e.type = 'OPENED' AND dv.name = ${`Load ${FLOOD_DEVICE}`}
      AND e.incident_id IN (SELECT id FROM support_incidents WHERE kind <> 'OVERFLOW')`.execute(db);
  const freezes = await sql<{ app: string; n: string }>`
    SELECT app, sum(count)::text AS n FROM support_incidents
    WHERE location_id = ${locationId} AND kind = 'FREEZE' GROUP BY app`.execute(db);
  const checkIns = await sql<{ name: string; last_at: Date; closed_at: Date | null }>`
    SELECT dv.name, c.last_at, c.closed_at FROM screen_check_ins c JOIN devices dv ON dv.id = c.device_id
    WHERE c.location_id = ${locationId} ORDER BY dv.name`.execute(db);
  const tables: SupportFacts['tables'] = [];
  for (const table of TABLES) {
    const row = await sql<{ rows: string; bytes: string }>`
      SELECT (SELECT count(*) FROM ${sql.table(table)})::text AS rows,
        pg_total_relation_size(${table}::regclass)::text AS bytes`.execute(db);
    tables.push({
      table,
      rows: Number(row.rows[0]?.rows ?? 0),
      bytes: Number(row.rows[0]?.bytes ?? 0),
    });
  }
  const openedTimes = opened.rows.map((r) => r.at.getTime());
  return {
    incidents,
    incidentsByKind,
    perDevice,
    floodOpened: openedTimes.length,
    floodOpenedMaxHour: maxInWindow(openedTimes, 3_600_000),
    overflowIncidents: incidentsByKind['OVERFLOW'] ?? 0,
    freezeCounts: Object.fromEntries(freezes.rows.map((f) => [f.app, Number(f.n)])),
    checkIns: checkIns.rows.map((c) => ({
      device: c.name.replace(/^Load /, ''),
      lastAt: c.last_at.toISOString(),
      closedAt: c.closed_at === null ? null : c.closed_at.toISOString(),
    })),
    tables,
  };
}

/** The order-path measures compared with the `off` run (the Blueprint-targeted ones and payment). */
export const COMPARED = [
  'menu',
  'quote',
  'create',
  'submit',
  'fire',
  'update',
  'print',
  'payment',
] as const;

/**
 * The margin against the `off` run on the same machine. This container is not the shop hub
 * and its run-to-run noise is larger than the hub PC's, so a run is compared with its own
 * baseline, not with absolute numbers alone: p50 and p95 may be at most 1.5 times the
 * baseline or 20 ms above it, whichever is more; p99 (two or three samples deep in a few
 * hundred) at most 2 times or 50 ms above. The absolute §15.3 targets apply as well (the
 * rush's own check).
 */
export const MARGIN = {
  p95: { factor: 1.5, plusMs: 20 },
  p99: { factor: 2, plusMs: 50 },
} as const;

export function allowed(base: number, m: { factor: number; plusMs: number }): number {
  return Math.max(base * m.factor, base + m.plusMs);
}

export function marginChecks(
  rows: readonly MeasureRow[],
  baseline: readonly MeasureRow[] | undefined,
): Check[] {
  if (baseline === undefined)
    return [
      {
        name: 'support: order latency within the margin of the off run',
        pass: false,
        detail:
          'no baseline: run --support off first (logs/load-report-support-off-<seed>.json) or pass --support-baseline <file>',
      },
    ];
  const out: Check[] = [];
  for (const metric of COMPARED) {
    const now = rows.find((r) => r.metric === metric);
    const base = baseline.find((r) => r.metric === metric);
    if (now === undefined || base === undefined) continue;
    const parts: string[] = [];
    let pass = true;
    for (const [p, m] of [
      ['p50', MARGIN.p95],
      ['p95', MARGIN.p95],
      ['p99', MARGIN.p99],
    ] as const) {
      const a = now[p];
      const b = base[p];
      if (a === undefined || b === undefined) continue;
      const limit = allowed(b, m);
      const ok = a <= limit;
      pass &&= ok;
      parts.push(
        `${p} ${String(Math.round(a))} (off ${String(Math.round(b))}, ≤ ${String(Math.round(limit))})`,
      );
    }
    out.push({
      name: `support: ${metric} latency within the margin of the off run`,
      pass,
      detail: `${parts.join(', ')} ms`,
    });
  }
  return out;
}

export interface SupportSummary {
  mode: SupportMode;
  loop: {
    samples: number;
    nulls: number;
    p99Max: number | undefined;
    max: number | undefined;
    p99OfP99: number | undefined;
  };
  checkIns: RouteTally;
  reports: RouteTally;
  flood: (RouteTally & { bytesPerBatch: number; attempts: number }) | undefined;
  supportUnexpected: string[];
  latency: Record<
    string,
    {
      n: number;
      p50: number | undefined;
      p95: number | undefined;
      p99: number | undefined;
      max: number | undefined;
    }
  >;
  facts: SupportFacts;
  stoppedAtMinute: number | undefined;
  /** The latest check-in the hub holds, in shop minutes from 15:30. */
  lastCheckInMinute: number | undefined;
}

/** The largest number, undefined for none (no spread: the flood has tens of thousands). */
export function highest(values: readonly number[]): number | undefined {
  let best: number | undefined;
  for (const v of values) if (best === undefined || v > best) best = v;
  return best;
}

function sumTallies(ts: readonly RouteTally[]): RouteTally {
  const out = emptyTally();
  for (const t of ts) {
    out.sent += t.sent;
    out.accepted += t.accepted;
    out.refused += t.refused;
    out.other += t.other;
    out.entriesAccepted += t.entriesAccepted;
    for (const [k, n] of Object.entries(t.otherStatuses))
      out.otherStatuses[k] = (out.otherStatuses[k] ?? 0) + n;
  }
  return out;
}

export function summarize(
  traffic: SupportTraffic,
  mode: SupportMode,
  facts: SupportFacts,
): SupportSummary {
  const latency: SupportSummary['latency'] = {};
  const samples = {
    ...traffic.rec.samples,
    ...(traffic.flood ? { flood: traffic.flood.samples } : {}),
  };
  for (const [k, s] of Object.entries(samples))
    latency[k] = {
      n: s.length,
      p50: percentile(s, 50),
      p95: percentile(s, 95),
      p99: percentile(s, 99),
      max: highest(s),
    };
  const p99s = traffic.loop.map((l) => l.p99);
  const f = traffic.flood;
  return {
    mode,
    loop: {
      samples: traffic.loop.length,
      nulls: traffic.healthNull,
      p99Max: highest(p99s),
      max: highest(traffic.loop.map((l) => l.max)),
      p99OfP99: percentile(p99s, 99),
    },
    checkIns: sumTallies(Object.values(traffic.checkIns)),
    reports: sumTallies(Object.values(traffic.reports)),
    flood:
      f === undefined
        ? undefined
        : { ...f.tally, bytesPerBatch: f.bytesPerBatch, attempts: f.tally.sent },
    supportUnexpected: [...traffic.rec.unexpected, ...(f?.unexpected ?? [])],
    latency,
    facts,
    stoppedAtMinute: traffic.stoppedAtMinute,
    lastCheckInMinute: facts.checkIns.length
      ? Math.max(...facts.checkIns.map((x) => Date.parse(x.lastAt) - traffic.startMs)) / 60_000
      : undefined,
  };
}

/** What must hold with the screens reporting (beside the rush's own checks, unchanged). */
export function supportChecks(
  s: SupportSummary,
  traffic: Pick<SupportTraffic, 'checkIns' | 'reports' | 'sentCounts'>,
): Check[] {
  const checks: Check[] = [];
  const c = (name: string, pass: boolean, detail: string) => {
    checks.push({ name: `support: ${name}`, pass, detail });
  };
  c(
    'the hub event loop was measured during the rush',
    s.loop.samples > 0,
    `${String(s.loop.samples)} health samples (${String(s.loop.nulls)} not measured yet)`,
  );
  if (s.mode !== 'off')
    c(
      'event-loop max under one second',
      (s.loop.max ?? Infinity) < 1000,
      `highest max ${String(s.loop.max)} ms, highest p99 ${String(s.loop.p99Max)} ms`,
    );
  if (s.mode === 'off') return checks;
  const others = SUPPORT_DEVICE_NAMES.filter((d) => !(d === FLOOD_DEVICE && s.flood !== undefined));
  const refusedOthers = others.reduce((n, d) => n + (traffic.reports[d]?.refused ?? 0), 0);
  const otherAnswers = sumTallies(
    SUPPORT_DEVICE_NAMES.map((d) => traffic.reports[d] ?? emptyTally()),
  );
  c(
    "every other screen's reports accepted (one device's limit does not eat another's)",
    refusedOthers === 0 && otherAnswers.other === 0,
    `${String(otherAnswers.accepted)} of ${String(otherAnswers.sent)} batches accepted, ${String(refusedOthers)} refused, other ${JSON.stringify(otherAnswers.otherStatuses)}`,
  );
  c(
    'every check-in accepted (204)',
    s.checkIns.accepted === s.checkIns.sent && s.checkIns.sent > 0,
    `${String(s.checkIns.accepted)} of ${String(s.checkIns.sent)}, other ${JSON.stringify(s.checkIns.otherStatuses)}`,
  );
  c(
    'no unexpected answer to a support request',
    s.supportUnexpected.length === 0,
    s.supportUnexpected.slice(0, 3).join('; ') || 'none',
  );
  // Each accepted entry lands exactly once on the device's own incidents.
  const mismatched: string[] = [];
  for (const d of others) {
    const sent = traffic.sentCounts[d];
    const got = s.facts.perDevice[d] ?? { errors: 0, freezes: 0, overflow: 0 };
    if (sent === undefined) continue;
    if (got.errors !== sent.errors || got.freezes !== sent.freezes || got.overflow !== 0)
      mismatched.push(
        `${d}: sent ${String(sent.errors)} errors ${String(sent.freezes)} freezes, hub ${String(got.errors)}/${String(got.freezes)}/overflow ${String(got.overflow)}`,
      );
  }
  c(
    'every accepted report counted once on its incident; a freeze pair counted once',
    mismatched.length === 0,
    mismatched.join('; ') || `${String(others.length)} screens match`,
  );
  if (s.mode === 'stop-midway')
    c(
      'the reporters stopped at the shop minute they were killed',
      s.stoppedAtMinute !== undefined &&
        s.lastCheckInMinute !== undefined &&
        s.lastCheckInMinute <= STOP_MIDWAY_MINUTE + 0.5,
      `stopped at minute ${s.stoppedAtMinute?.toFixed(2) ?? '–'}, the latest check-in the hub holds is minute ${s.lastCheckInMinute?.toFixed(2) ?? '–'}`,
    );
  if (s.flood !== undefined) {
    const f = s.flood;
    c(
      'the flooding screen was refused',
      f.refused > 0 && f.accepted < f.sent,
      `${String(f.sent)} batches sent, ${String(f.accepted)} accepted, ${String(f.refused)} refused (429), other ${JSON.stringify(f.otherStatuses)}`,
    );
    const got = s.facts.perDevice[FLOOD_DEVICE] ?? { errors: 0, freezes: 0, overflow: 0 };
    const counted = s.facts.floodOpened + got.overflow / FLOOD_COUNT;
    // Killed mid-request (stop-midway), the last batch may have been taken without the
    // worker hearing the answer: at most one batch more on the hub than the tally.
    const inFlight = s.stoppedAtMinute === undefined ? 0 : CLIENT_ERROR_BATCH_MAX;
    const diff = counted - f.entriesAccepted;
    c(
      'at most 20 new incidents an hour from the flooding screen; the rest on the overflow incident',
      s.facts.floodOpenedMaxHour <= 20 &&
        s.facts.overflowIncidents <= 1 &&
        got.errors === s.facts.floodOpened * FLOOD_COUNT &&
        diff >= 0 &&
        diff <= inFlight,
      `${String(s.facts.floodOpened)} opened (most in any shop hour ${String(s.facts.floodOpenedMaxHour)}), ${String(got.overflow / FLOOD_COUNT)} entries on ${String(s.facts.overflowIncidents)} overflow incident; ${String(f.entriesAccepted)} entries accepted, ${String(counted)} counted on the hub`,
    );
    const incidentRows = s.facts.tables.find((t) => t.table === 'support_incidents')?.rows ?? 0;
    c(
      'the incident tables stay small',
      incidentRows <= 300,
      s.facts.tables
        .map((t) => `${t.table} ${String(t.rows)} rows ${String(Math.round(t.bytes / 1024))} kB`)
        .join(', '),
    );
  }
  return checks;
}

/** The figures for the results note, one line each. */
export function supportLines(s: SupportSummary): string[] {
  const ms = (v: number | undefined) => (v === undefined ? '–' : `${String(Math.round(v))} ms`);
  const lines = [
    `support ${s.mode}: event loop p99 (highest) ${ms(s.loop.p99Max)}, max ${ms(s.loop.max)} over ${String(s.loop.samples)} health samples`,
    `check-ins ${String(s.checkIns.accepted)}/${String(s.checkIns.sent)} accepted; report batches ${String(s.reports.accepted)}/${String(s.reports.sent)} accepted, ${String(s.reports.refused)} refused`,
  ];
  if (s.flood !== undefined)
    lines.push(
      `flood: ${String(s.flood.sent)} batches of ${String(CLIENT_ERROR_BATCH_MAX)} (${String(s.flood.bytesPerBatch)} bytes each, budget ${String(CLIENT_ERRORS_PER_MINUTE)} entries a shop minute), ${String(s.flood.accepted)} accepted, ${String(s.flood.refused)} refused`,
    );
  lines.push(
    `incidents ${String(s.facts.incidents)} ${JSON.stringify(s.facts.incidentsByKind)}; flood opened ${String(s.facts.floodOpened)} (max ${String(s.facts.floodOpenedMaxHour)} in a shop hour)`,
    `tables: ${s.facts.tables.map((t) => `${t.table} ${String(t.rows)} rows / ${String(Math.round(t.bytes / 1024))} kB`).join(', ')}`,
  );
  for (const [k, l] of Object.entries(s.latency))
    lines.push(
      `  ${k}: n ${String(l.n)}, p50 ${ms(l.p50)}, p95 ${ms(l.p95)}, p99 ${ms(l.p99)}, max ${ms(l.max)}`,
    );
  return lines;
}
