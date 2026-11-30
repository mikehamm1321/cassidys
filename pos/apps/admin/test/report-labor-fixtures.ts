import {
  EXCEPTION_KIND_LABELS,
  type ExceptionKind,
  type ExceptionRow,
  type ExceptionsReport,
  type LaborHourlyReport,
  type LaborHourlySlot,
  type LaborOvertimeReport,
  type LaborScheduleReport,
  type TimeEditsReport,
} from '@cassidys/contracts';

/**
 * Small answers from the labor and exceptions reports, worked out by hand from
 * docs/specifications/LABOR_REPORTS.md and EXCEPTIONS_REPORT.md (not read back from the hub).
 */

const ANA = { id: '019a0000-0000-7000-8000-0000000000a1', displayName: 'Ana' };
const BEN = { id: '019a0000-0000-7000-8000-0000000000b2', displayName: 'Ben' };
const CY = { id: '019a0000-0000-7000-8000-0000000000c3', displayName: 'Cy' };
const DI = { id: '019a0000-0000-7000-8000-0000000000d4', displayName: 'Di' };
const EVE = { id: '00000000-0000-7000-8000-00000000000e', displayName: 'Eve' };

const pad = (n: number) => String(n).padStart(2, '0');
const wall = (minutes: number) => `${pad(Math.floor(minutes / 60) % 24)}:${pad(minutes % 60)}`;

/**
 * Net sales $350.00 over 14 orders, $99.00 of labor over 6 worked hours:
 *   11:00  120 min, $30.00 labor, $200.00 net, 8 orders -> 15.00 %, $100.00 and 4.00 orders
 *          per labor hour, $3.75 per order
 *   15:00   60 min, $15.00 labor, no sales              -> labor % and cost per order are null
 *   18:00  180 min, $54.00 labor, $125.00 net, 5 orders -> 43.20 % (above the 26 % target),
 *          $41.67 and 1.67 orders per labor hour, $10.80 per order
 *   plus 1 untimed order ($25.00). Totals: 28.29 %, $58.33, 2.33 orders, $7.07.
 * In the 15-minute view each busy hour's figures sit in the slot that starts on the hour.
 */
export function laborHourly(from: string, to: string, step: 60 | 15 = 60): LaborHourlyReport {
  const busy: Record<string, Partial<LaborHourlySlot>> = {
    '11:00': {
      workedMinutes: 120,
      laborCents: 3000,
      netSalesCents: 20_000,
      orders: 8,
      laborBps: 1500,
      salesPerLaborHourCents: 10_000,
      ordersPerLaborHourHundredths: 400,
      laborCentsPerOrder: 375,
    },
    '15:00': {
      workedMinutes: 60,
      laborCents: 1500,
      salesPerLaborHourCents: 0,
      ordersPerLaborHourHundredths: 0,
    },
    '18:00': {
      workedMinutes: 180,
      laborCents: 5400,
      netSalesCents: 12_500,
      orders: 5,
      laborBps: 4320,
      salesPerLaborHourCents: 4167,
      ordersPerLaborHourHundredths: 167,
      laborCentsPerOrder: 1080,
    },
  };
  const slots: LaborHourlySlot[] = [];
  // Rows run from the 4 AM cutoff round to 3:45 AM.
  for (let i = 0; i < 1440 / step; i++) {
    const start = (4 * 60 + i * step) % 1440;
    slots.push({
      start: wall(start),
      end: wall(start + step),
      workedMinutes: 0,
      laborCents: 0,
      unpricedMinutes: 0,
      netSalesCents: 0,
      orders: 0,
      laborBps: null,
      salesPerLaborHourCents: null,
      ordersPerLaborHourHundredths: null,
      laborCentsPerOrder: null,
      ...busy[wall(start)],
    });
  }
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-29T20:00:00.000Z',
    stepMinutes: step,
    laborTargetBps: 2600,
    slots,
    untimed: { orders: 1, netSalesCents: 2500 },
    totals: {
      workedMinutes: 360,
      laborCents: 9900,
      unpricedMinutes: 0,
      netSalesCents: 35_000,
      orders: 14,
      laborBps: 2829,
      salesPerLaborHourCents: 5833,
      ordersPerLaborHourHundredths: 233,
      laborCentsPerOrder: 707,
    },
    missingRates: ['Zed'],
    openShifts: [{ name: 'Ana', since: '2026-11-29T17:00:00-08:00' }],
    rule: 'Overtime and double time are spread over the day’s worked hours in proportion to the time worked.',
    excludes: 'Not included: tips, payroll taxes and benefits.',
  };
}

/** Planned 17:00 (480 + 0 + 300 + 240 = 1020 min), worked 11:30 (450 + 240 = 690), −5:30. */
export function laborSchedule(from: string, to: string): LaborScheduleReport {
  const row = (
    employee: { id: string; displayName: string },
    plannedMinutes: number,
    workedMinutes: number,
    status: LaborScheduleReport['rows'][number]['status'],
  ) => ({
    date: from,
    employee,
    plannedMinutes,
    workedMinutes,
    differenceMinutes: workedMinutes - plannedMinutes,
    status,
  });
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-29T20:00:00.000Z',
    rows: [
      row(ANA, 480, 450, 'PLANNED_AND_WORKED'),
      row(BEN, 0, 240, 'UNPLANNED'),
      row(CY, 300, 0, 'NOT_CLOCKED_IN'),
      row(DI, 240, 0, 'UPCOMING'),
    ],
    days: [{ date: from, plannedMinutes: 1020, workedMinutes: 690, differenceMinutes: -330 }],
    totals: {
      plannedMinutes: 1020,
      workedMinutes: 690,
      differenceMinutes: -330,
      unplanned: 1,
      notClockedIn: 1,
    },
  };
}

/** Ana: 40:00 so far, 8:00 more planned, so 48:00 projected with 8:00 overtime. */
export function laborOvertime(week: string): LaborOvertimeReport {
  const hours = (worked: number, regular: number, overtime: number) => ({
    workedMinutes: worked,
    regularMinutes: regular,
    overtimeMinutes: overtime,
    doubleTimeMinutes: 0,
  });
  return {
    weekStart: week,
    weekEnd: '2026-12-06',
    timeZone: 'America/Los_Angeles',
    asOf: '2026-11-29T20:00:00.000Z',
    people: [
      {
        employee: ANA,
        clockedIn: false,
        soFar: hours(2400, 2400, 0),
        plannedRemainingMinutes: 480,
        projected: hours(2880, 2400, 480),
      },
      {
        employee: BEN,
        clockedIn: true,
        soFar: hours(600, 600, 0),
        plannedRemainingMinutes: 0,
        projected: hours(600, 600, 0),
      },
    ],
    totals: {
      soFar: hours(3000, 3000, 0),
      plannedRemainingMinutes: 480,
      projected: hours(3480, 3000, 480),
    },
  };
}

export function timeEdits(from: string, to: string): TimeEditsReport {
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-29T20:00:00.000Z',
    edits: [
      {
        id: '019a0000-0000-7000-8000-000000000e01',
        at: '2026-11-29T10:00:00-08:00',
        status: 'APPROVED',
        kind: 'CHANGED',
        shiftId: '019a0000-0000-7000-8000-000000000f01',
        employee: ANA,
        requestedBy: EVE,
        approvedBy: EVE,
        reason: 'Forgot to clock out',
        before: {
          clockInAt: '2026-11-28T09:00:00-08:00',
          clockOutAt: '2026-11-28T17:00:00-08:00',
          breaks: [],
        },
        after: {
          clockInAt: '2026-11-28T09:00:00-08:00',
          clockOutAt: '2026-11-28T17:30:00-08:00',
          breaks: [
            {
              kind: 'MEAL',
              startAt: '2026-11-28T12:00:00-08:00',
              endAt: '2026-11-28T12:30:00-08:00',
            },
          ],
        },
      },
      {
        id: '019a0000-0000-7000-8000-000000000e02',
        at: '2026-11-28T10:00:00-08:00',
        status: 'APPROVED',
        kind: 'ADDED',
        shiftId: '019a0000-0000-7000-8000-000000000f02',
        employee: BEN,
        requestedBy: EVE,
        approvedBy: EVE,
        reason: 'Never punched in',
        before: null,
        after: {
          clockInAt: '2026-11-27T10:00:00-08:00',
          clockOutAt: '2026-11-27T14:00:00-08:00',
          breaks: [],
        },
      },
    ],
  };
}

const KINDS = Object.keys(EXCEPTION_KIND_LABELS) as ExceptionKind[];
const emp = (id: string, name: string) => ({ id, kind: 'EMPLOYEE' as const, name });
const P_ANA = emp(ANA.id, 'Ana');
const P_BEN = emp(BEN.id, 'Ben');
const P_EVE = emp(EVE.id, 'Eve');

function row(
  kind: ExceptionKind,
  at: string,
  employee: ExceptionRow['employee'],
  rest: Partial<ExceptionRow> = {},
): ExceptionRow {
  return {
    kind,
    at,
    businessDate: '2026-11-29',
    orderId: null,
    orderNumber: null,
    employee,
    amountCents: null,
    reason: null,
    detail: null,
    action: null,
    approvedBy: null,
    ...rest,
  };
}

/**
 * Ana took 40 orders, Ben 30, Eve 25 (the website 12). No Sale: Ana 4 (10.00 per 100 orders),
 * Eve 1 (4.00), Ben 0: median 4.00, so Ana is above usual (4 events, at least twice 4.00).
 * Refunds: Ana 2 (5.00), not enough events to flag.
 */
export function exceptions(from: string, to: string): ExceptionsReport {
  const at = (h: number, m = 0) => `2026-11-29T${pad(h)}:${pad(m)}:00-08:00`;
  const rows: ExceptionRow[] = [
    row('CHANGED_AFTER_KITCHEN', at(12, 15), P_BEN, {
      orderNumber: 12,
      amountCents: 900,
      detail: 'Line removed',
    }),
    row('CHANGED_AFTER_KITCHEN', at(13), P_BEN, {
      orderNumber: 15,
      amountCents: 900,
      detail: 'Quantity lowered',
    }),
    row('PAYMENT_UNDONE', at(12, 20), P_BEN, {
      orderNumber: 12,
      amountCents: 2500,
      reason: 'Wrong button',
      detail: 'Cash',
    }),
    row('CANCELLED_AFTER_SALE', at(14), P_BEN, {
      orderNumber: 20,
      amountCents: 4100,
      reason: 'Customer complaint',
      detail: 'Was completed',
      approvedBy: 'Eve',
    }),
    row('REFUND', at(15), P_ANA, {
      orderNumber: 8,
      amountCents: 1200,
      reason: 'Quality',
      detail: 'Cash',
    }),
    row('REFUND', at(15, 30), P_ANA, {
      orderNumber: 9,
      amountCents: 1200,
      reason: 'Late',
      detail: 'Cash',
    }),
    ...[10, 11, 12, 13].map((h) => row('NO_SALE', at(h, 5), P_ANA)),
    row('NO_SALE', at(16), P_EVE),
    row('MANAGER_OVERRIDE', at(17), P_EVE, { action: 'ORDER_VOID_SENT', approvedBy: 'Cass' }),
  ];
  const count = (kind: ExceptionKind) => rows.filter((r) => r.kind === kind).length;
  const rates = (
    spec: Partial<Record<ExceptionKind, [count: number, rate: number, above?: boolean]>>,
  ) =>
    KINDS.map((kind) => {
      const s = spec[kind];
      return {
        kind,
        count: s?.[0] ?? 0,
        ratePer100Hundredths: s === undefined ? 0 : s[1],
        aboveUsual: s?.[2] ?? false,
      };
    });
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-29T20:00:00.000Z',
    label: 'TO_REVIEW',
    rows,
    truncated: false,
    totalRows: rows.length,
    totals: KINDS.map((kind) => ({
      kind,
      count: count(kind),
      amountCents: rows
        .filter((r) => r.kind === kind)
        .reduce((sum, r) => sum + (r.amountCents ?? 0), 0),
    })),
    employees: [
      {
        ...P_ANA,
        orders: 40,
        kinds: rates({ REFUND: [2, 500], NO_SALE: [4, 1000, true] }),
      },
      {
        ...P_BEN,
        orders: 30,
        kinds: rates({
          CHANGED_AFTER_KITCHEN: [2, 667],
          PAYMENT_UNDONE: [1, 333],
          CANCELLED_AFTER_SALE: [1, 333],
        }),
      },
      {
        ...P_EVE,
        orders: 25,
        kinds: rates({ NO_SALE: [1, 400], MANAGER_OVERRIDE: [1, 400] }),
      },
      {
        id: 'WEB',
        kind: 'CHANNEL',
        name: 'Website',
        orders: 12,
        kinds: rates({}),
      },
    ],
    medians: KINDS.map((kind) => ({
      kind,
      employeesCompared: 3,
      medianPer100Hundredths: kind === 'NO_SALE' ? 400 : 0,
    })),
    medianMinOrders: 20,
  };
}
