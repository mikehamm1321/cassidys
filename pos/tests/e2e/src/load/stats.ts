/**
 * M10-T06 load test: the numbers. Pure, so the verdict against BLUEPRINT §15.3 is tested on
 * its own; the runner (run.ts) only drives the hub and collects samples.
 */

/** Nearest-rank percentile of a list of milliseconds; undefined for no samples. */
export function percentile(samples: readonly number[], p: number): number | undefined {
  if (samples.length === 0) return undefined;
  if (p <= 0 || p > 100) throw new RangeError('percentile must be in (0, 100]');
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.ceil((p / 100) * sorted.length) - 1];
}

/** BLUEPRINT §15.3, the parts a load run can measure (milliseconds). */
export const TARGETS = {
  menu: { p95: 150, label: 'Menu (GET /v1/menu)' },
  quote: { p95: 100, label: 'Quote (POST /v1/orders/quote)' },
  create: { p95: 500, label: 'Order create' },
  submit: { p95: 500, label: 'Order submit' },
  fire: { p95: 500, label: 'Send to kitchen' },
  update: { p95: 300, label: 'Cross-terminal update (WebSocket)' },
  print: { p95: 2000, label: 'Ticket print dispatch (job to printer)' },
} as const;
export type Metric = keyof typeof TARGETS;

export interface PhaseResult {
  name: string;
  terminals: number;
  orders: number;
  seconds: number;
  samples: Partial<Record<Metric, number[]>>;
  /** Counted from the hub's database after the phase. */
  integrity: {
    ordersInDb: number;
    duplicateNumbers: number;
    ticketsExpected: number;
    ticketsPrinted: number;
    duplicatePrints: number;
    failedRequests: number;
  };
}

export interface MetricVerdict {
  metric: Metric;
  label: string;
  n: number;
  p50: number | undefined;
  p95: number | undefined;
  max: number | undefined;
  target: number;
  pass: boolean;
}

export function verdicts(phase: PhaseResult): MetricVerdict[] {
  return (Object.keys(TARGETS) as Metric[]).flatMap((metric) => {
    const samples = phase.samples[metric] ?? [];
    if (samples.length === 0) return [];
    const p95 = percentile(samples, 95);
    return [
      {
        metric,
        label: TARGETS[metric].label,
        n: samples.length,
        p50: percentile(samples, 50),
        p95,
        max: Math.max(...samples),
        target: TARGETS[metric].p95,
        pass: p95 !== undefined && p95 < TARGETS[metric].p95,
      },
    ];
  });
}

/**
 * Measures added for the full Friday rush (2026-11-15). BLUEPRINT §15.3 sets no target for
 * these, so they are recorded without a pass line.
 */
export const UNTARGETED = {
  printHeld: 'Ticket held while the printer was off (printer back to printer)',
  payment: 'Payment record (POST /v1/tenders)',
  kitchen: 'Kitchen screen read (GET /v1/kitchen/tickets)',
  openOrders: 'Open-orders list (GET /v1/orders)',
} as const;
export type UntargetedMetric = keyof typeof UNTARGETED;

/** The 2026-11-09 Friday-rush phase (docs/audits/LOAD_TEST_REPORT.md of that day), in ms. */
export const BASELINE_2026_11_09: Partial<
  Record<Metric, { p50: number; p95: number; max: number }>
> = {
  menu: { p50: 3, p95: 4, max: 9 },
  quote: { p50: 2, p95: 3, max: 10 },
  create: { p50: 12, p95: 15, max: 30 },
  submit: { p50: 18, p95: 20, max: 31 },
  fire: { p50: 19, p95: 21, max: 39 },
  update: { p50: 22, p95: 24, max: 48 },
  print: { p50: 151, p95: 273, max: 287 },
};

/**
 * The spooler's longest wait between two tries of a ticket the printer refused
 * (RETRY_MAX_DELAY_MS in services/hardware/src/spooler.ts), on the shop clock, plus a few
 * seconds for the tickets queued behind it to go out one at a time.
 */
export const HELD_PRINT_LIMIT_MS = 60_000 + 5_000;

/**
 * Print timing from the hub's print jobs (each printed on its first try), stamped on the shop
 * clock and divided by `factor` back to wall time. A ticket made while the printer was off
 * cannot print until it is back (A3-06: it waits in the queue, untried, behind the one being
 * retried), so its time from job to printer is how long the fault lasted, not dispatch: it is
 * timed from the printer coming back instead (`held`), and `late` lists any that took longer
 * than HELD_PRINT_LIMIT_MS of shop time after that. Every other ticket is a dispatch sample.
 */
export function printSamples(
  jobs: readonly { createdAt: Date; sentAt: Date }[],
  outages: readonly { from: Date; to: Date }[],
  factor: number,
): { dispatch: number[]; held: number[]; late: string[] } {
  const dispatch: number[] = [];
  const held: number[] = [];
  const late: string[] = [];
  for (const j of jobs) {
    const made = j.createdAt.getTime();
    const out = outages.find((o) => made >= o.from.getTime() && made < o.to.getTime());
    if (out === undefined) {
      dispatch.push((j.sentAt.getTime() - made) / factor);
      continue;
    }
    const after = j.sentAt.getTime() - out.to.getTime();
    held.push(after / factor);
    if (after > HELD_PRINT_LIMIT_MS)
      late.push(
        `job made ${j.createdAt.toISOString()} printed ${String(after / 1000)} s (shop) after the printer was back`,
      );
  }
  return { dispatch, held, late };
}

export interface MeasureRow {
  metric: string;
  label: string;
  n: number;
  p50: number | undefined;
  p95: number | undefined;
  p99: number | undefined;
  max: number | undefined;
  /** p95 target in ms; undefined: none set. */
  target: number | undefined;
  pass: boolean | undefined;
  baseline: { p50: number; p95: number; max: number } | undefined;
}

/** Every measured metric, targeted or not, with p99 and the 2026-11-09 numbers beside it. */
export function measureRows(samples: Readonly<Record<string, readonly number[]>>): MeasureRow[] {
  const rows: MeasureRow[] = [];
  const add = (metric: string, label: string, target: number | undefined) => {
    const s = samples[metric] ?? [];
    if (s.length === 0) return;
    const p95 = percentile(s, 95);
    rows.push({
      metric,
      label,
      n: s.length,
      p50: percentile(s, 50),
      p95,
      p99: percentile(s, 99),
      max: Math.max(...s),
      target,
      pass: target === undefined ? undefined : p95 !== undefined && p95 < target,
      baseline: BASELINE_2026_11_09[metric as Metric],
    });
  };
  for (const m of Object.keys(TARGETS) as Metric[]) add(m, TARGETS[m].label, TARGETS[m].p95);
  for (const m of Object.keys(UNTARGETED) as UntargetedMetric[]) add(m, UNTARGETED[m], undefined);
  return rows;
}

export function measureTable(rows: readonly MeasureRow[]): string[] {
  const base = (r: MeasureRow) =>
    r.baseline === undefined
      ? 'not measured'
      : `${String(r.baseline.p50)} / ${String(r.baseline.p95)} / ${String(r.baseline.max)} ms`;
  return [
    '| Measure | Samples | p50 | p95 | p99 | Max | 2026-11-09 p50 / p95 / max | Target (p95) | Result |',
    '|---|---|---|---|---|---|---|---|---|',
    ...rows.map(
      (r) =>
        `| ${r.label} | ${String(r.n)} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.p99)} | ${ms(r.max)} | ${base(r)} | ${r.target === undefined ? 'none set' : `< ${String(r.target)} ms`} | ${r.pass === undefined ? 'recorded' : r.pass ? 'pass' : '**FAIL**'} |`,
    ),
  ];
}

/** Zero lost orders, zero duplicate numbers, every ticket printed once, no failed requests. */
export function integrityProblems(phase: PhaseResult): string[] {
  const i = phase.integrity;
  const problems: string[] = [];
  if (i.ordersInDb !== phase.orders)
    problems.push(`${String(phase.orders)} orders sent, ${String(i.ordersInDb)} in the database`);
  if (i.duplicateNumbers > 0)
    problems.push(`${String(i.duplicateNumbers)} duplicate order numbers`);
  if (i.ticketsPrinted !== i.ticketsExpected)
    problems.push(
      `${String(i.ticketsExpected)} kitchen tickets expected, ${String(i.ticketsPrinted)} printed`,
    );
  if (i.duplicatePrints > 0) problems.push(`${String(i.duplicatePrints)} tickets printed twice`);
  if (i.failedRequests > 0) problems.push(`${String(i.failedRequests)} requests failed`);
  return problems;
}

const ms = (v: number | undefined) => (v === undefined ? '–' : `${String(Math.round(v))} ms`);

/** The report as Markdown (docs/audits/LOAD_TEST_REPORT.md). */
export function reportMarkdown(input: {
  when: string;
  machine: string;
  phases: PhaseResult[];
  notes: string[];
}): string {
  const lines = [
    '# Load test report (M10-T06)',
    '',
    `Run ${input.when} on ${input.machine}. BLUEPRINT §15.3 targets; §15.4 Friday rush.`,
    'Generated by `pnpm --filter @cassidys/test-e2e load`; numbers are measured, not estimated.',
    '',
  ];
  for (const phase of input.phases) {
    const rows = verdicts(phase);
    const problems = integrityProblems(phase);
    const pass = rows.every((r) => r.pass) && problems.length === 0;
    lines.push(
      `## ${phase.name}: ${pass ? 'PASS' : 'FAIL'}`,
      '',
      `${String(phase.orders)} orders from ${String(phase.terminals)} terminals in ${String(Math.round(phase.seconds))} s (${(phase.orders / (phase.seconds / 3600)).toFixed(0)} orders an hour).`,
      '',
      '| Measure | Samples | p50 | p95 | Max | Target (p95) | Result |',
      '|---|---|---|---|---|---|---|',
      ...rows.map(
        (r) =>
          `| ${r.label} | ${String(r.n)} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.max)} | < ${String(r.target)} ms | ${r.pass ? 'pass' : '**FAIL**'} |`,
      ),
      '',
      `Integrity: ${String(phase.integrity.ordersInDb)} orders in the database, ${String(phase.integrity.duplicateNumbers)} duplicate numbers, ${String(phase.integrity.ticketsPrinted)}/${String(phase.integrity.ticketsExpected)} kitchen tickets printed, ${String(phase.integrity.duplicatePrints)} printed twice, ${String(phase.integrity.failedRequests)} failed requests${problems.length ? `: **${problems.join('; ')}**` : '.'}`,
      '',
    );
  }
  if (input.notes.length) lines.push('## Notes', '', ...input.notes.map((n) => `- ${n}`), '');
  return lines.join('\n');
}
