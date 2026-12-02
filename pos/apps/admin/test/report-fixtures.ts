import type {
  CustomersReport,
  DeliveryReport,
  HourlyReport,
  LaborReport,
  OperationsReport,
  SalesReport,
  ServiceReport,
  SummaryChange,
  SummaryReport,
  TillReport,
  TrendReport,
} from '@cassidys/contracts';
import { addDays } from '../src/api/reports';
import type { FakeHub } from './fake-hub';
import { PRINCIPAL } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import {
  exceptions,
  laborHourly,
  laborOvertime,
  laborSchedule,
  timeEdits,
} from './report-labor-fixtures';

/**
 * One small, valid answer from every report the Reports view asks for, for the tab tests: a
 * single order day at 6 PM, Monday 2026-11-09 style. The numbers are easy to read, not a
 * model of a real day: the report tests next to this one hold the real figures.
 */

export const OWNER = {
  ...PRINCIPAL,
  permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW', 'PAY_RATES_MANAGE', 'CUSTOMER_VIEW'],
};
export const MANAGER = { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW'] };

const ANA = '019a0000-0000-7000-8000-0000000000a1';
const EVE = '00000000-0000-7000-8000-00000000000e';

const change = (now: number, before: number): SummaryChange => ({
  now,
  before,
  change: now - before,
  changeBps: before === 0 ? null : Math.round(((now - before) * 10_000) / before),
});

const dates = (from: string, to: string): string[] => {
  const out: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
};

export function sales(from: string, to: string): SalesReport {
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T04:00:00.000Z',
    totals: {
      orders: 3,
      grossCents: 11635,
      discountCents: 300,
      netCents: 11335,
      taxCents: 1105,
      feeCents: 0,
      totalCents: 12440,
    },
    productMix: [
      {
        itemId: 'pizza_combination',
        itemName: 'Combination',
        variantId: 'large',
        variantName: 'Large',
        quantity: 3,
        grossCents: 10287,
        discountCents: 300,
        netCents: 9987,
        shareBps: 8811,
      },
    ],
    discounts: [{ kind: 'MANUAL', label: 'Manual discount', uses: 1, orders: 1, cents: 300 }],
    hourly: Array.from({ length: 24 }, (_, hour) => ({
      hour,
      orders: hour === 18 ? 2 : hour === 19 ? 1 : 0,
      netCents: hour === 18 ? 7906 : hour === 19 ? 3429 : 0,
    })),
    channels: [
      {
        channel: 'COUNTER',
        fulfillmentType: 'PICKUP',
        orders: 2,
        netCents: 9987,
        averageCents: 4994,
      },
    ],
  };
}

export function summary(from: string, to: string): SummaryReport {
  const length = dates(from, to).length;
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T04:00:00.000Z',
    previous: { from: addDays(from, -length), to: addDays(from, -1) },
    hadPreviousSales: true,
    totals: {
      orders: 3,
      grossCents: 15059,
      discountCents: 300,
      netCents: 14759,
      taxCents: 1439,
      feeCents: 300,
      totalCents: 16498,
    },
    figures: {
      netCents: change(14759, 3348),
      grossCents: change(15059, 3348),
      discountCents: change(300, 0),
      taxCents: change(1439, 327),
      deliveryFeeCents: change(300, 0),
      orders: change(3, 2),
      averageTicketCents: change(4920, 1674),
      itemsPerOrderHundredths: change(200, 100),
    },
    channels: [
      { channel: 'COUNTER', orders: 2, netCents: 11831, shareBps: 8016, averageCents: 5916 },
      { channel: 'WEB', orders: 1, netCents: 2928, shareBps: 1984, averageCents: 2928 },
    ],
    orderTypes: [
      { fulfillmentType: 'PICKUP', orders: 2, netCents: 11831, shareBps: 8016, averageCents: 5916 },
      {
        fulfillmentType: 'DELIVERY',
        orders: 1,
        netCents: 2928,
        shareBps: 1984,
        averageCents: 2928,
      },
    ],
    groups: [
      {
        categoryId: 'specialty_pizza',
        name: 'Specialty Pizzas',
        units: 2,
        unitShareBps: 6667,
        netCents: 11831,
        shareBps: 8016,
      },
      {
        categoryId: null,
        name: 'Other',
        units: 1,
        unitShareBps: 3333,
        netCents: 2928,
        shareBps: 1984,
      },
    ],
    specialties: [
      {
        itemId: 'pizza_combination',
        name: 'Combination',
        specialty: true,
        unitsTwelfths: 24,
        unitShareBps: 10_000,
        netCents: 11831,
        shareBps: 10_000,
        sizes: [{ variantId: 'large', name: 'Large', unitsTwelfths: 24, netCents: 11831 }],
      },
    ],
    ingredients: [
      {
        modifierId: 'pepperoni',
        name: 'Pepperoni',
        timesTwelfths: 24,
        recipeTwelfths: 24,
        addedTwelfths: 0,
        extraTwelfths: 0,
        lightTwelfths: 0,
        removedTwelfths: 0,
      },
    ],
    items: [
      {
        itemId: 'pizza_combination',
        itemName: 'Combination',
        variantId: 'large',
        variantName: 'Large',
        quantity: 2,
        grossCents: 12131,
        discountCents: 300,
        netCents: 11831,
        shareBps: 8016,
        unitShareBps: 6667,
      },
    ],
    dayparts: (['EARLY', 'LUNCH', 'AFTERNOON', 'DINNER', 'LATE'] as const).map((daypart, i) => ({
      daypart,
      startsAt: ['04:00', '11:00', '14:00', '17:00', '21:00'][i] ?? '',
      endsAt: ['11:00', '14:00', '17:00', '21:00', '04:00'][i] ?? '',
      orders: daypart === 'DINNER' ? 3 : 0,
      netCents: daypart === 'DINNER' ? 14759 : 0,
      shareBps: daypart === 'DINNER' ? 10_000 : 0,
      averageCents: daypart === 'DINNER' ? 4920 : 0,
    })),
    coupons: [
      {
        kind: 'MANUAL',
        label: 'Manual discount',
        uses: 1,
        orders: 1,
        discountCents: 300,
        netCents: 8027,
        averageCents: 8027,
        averageWithoutCents: 3366,
      },
    ],
  };
}

export function trend(from: string, to: string): TrendReport {
  const days = dates(from, to);
  const length = days.length;
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T04:00:00.000Z',
    totals: {
      orders: 3 * length,
      grossCents: 11635 * length,
      discountCents: 300 * length,
      netCents: 11335 * length,
    },
    days: days.map((date) => ({ date, orders: 3, netCents: 11335 })),
    previous: {
      from: addDays(from, -length),
      to: addDays(from, -1),
      totals: {
        orders: 2 * length,
        grossCents: 10_000 * length,
        discountCents: 0,
        netCents: 10_000 * length,
      },
      days: days.map((_, i) => ({ date: addDays(from, i - length), orders: 2, netCents: 10_000 })),
    },
    categories: [
      {
        categoryId: 'specialty_pizza',
        name: 'Specialty Pizzas',
        quantity: 3,
        netCents: 9987,
        shareBps: 8811,
      },
    ],
    sizes: [{ name: 'Large', quantity: 3, netCents: 9987, shareBps: 10_000 }],
    toppings: [
      {
        modifierId: 'pepperoni',
        name: 'Pepperoni',
        timesHundredths: 350,
        includedHundredths: 0,
        chargedCents: 310,
      },
    ],
    busy: [
      { weekday: 5, hour: 18, orders: 14, netCents: 41_250 },
      { weekday: 6, hour: 19, orders: 3, netCents: 8_000 },
    ],
  };
}

export function service(from: string, to: string): ServiceReport {
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T18:00:00.000Z',
    kitchen: {
      orders: 14,
      medianSeconds: 720,
      p90Seconds: 1140,
      notMeasured: 0,
      byType: [
        { type: 'PICKUP', orders: 14, medianSeconds: 720, p90Seconds: 1140, notMeasured: 0 },
      ],
      byHour: [
        { hour: 18, orders: 10, medianSeconds: 720, p90Seconds: 1140 },
        { hour: 19, orders: 4, medianSeconds: 900, p90Seconds: 1200 },
      ],
    },
    delivery: {
      deliveries: 3,
      notMeasured: 0,
      waitMedianSeconds: 300,
      waitP90Seconds: 444,
      roadMedianSeconds: 1200,
      roadP90Seconds: 1920,
      doorMedianSeconds: 3300,
      doorP90Seconds: 3540,
      lateThresholdSeconds: 2700,
      late: 2,
      lateBps: 6667,
    },
    drivers: [
      {
        employeeId: ANA,
        name: 'Ana',
        deliveries: 3,
        roadMedianSeconds: 1200,
        doorMedianSeconds: 3300,
      },
    ],
    pickup: { orders: 10, medianSeconds: 900, p90Seconds: 1140, notMeasured: 0 },
  };
}

export function delivery(from: string, to: string): DeliveryReport {
  const g = (
    deliveries: number,
    netCents: number,
    measured: number,
    onTimeBps: number | null,
    doorAverageSeconds: number | null,
  ) => ({ deliveries, netCents, measured, onTimeBps, doorAverageSeconds });
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T18:00:00.000Z',
    totals: {
      deliveries: 3,
      netCents: 9500,
      shareBps: 7000,
      allNetCents: 13_500,
      feeCents: 900,
      averageCents: 3167,
    },
    promise: {
      measured: 3,
      notMeasured: 0,
      onTime: 2,
      late: 1,
      onTimeBps: 6667,
      averageLateSeconds: 600,
    },
    late: [],
    drivers: [
      {
        employeeId: ANA,
        name: 'Ana',
        deliveries: 3,
        runs: 2,
        stopsPerRunHundredths: 150,
        roadAverageSeconds: 1560,
        doorAverageSeconds: 2660,
        measured: 3,
        onTimeBps: 6667,
      },
    ],
    zones: [{ zoneId: 'zone_a', name: 'Zone A', feeCents: 900, ...g(3, 9500, 3, 6667, 2660) }],
    distances: {
      shopKnown: true,
      noPosition: 0,
      rows: [{ band: 'UNDER_1', ...g(3, 9500, 3, 6667, 2660) }],
    },
    hours: [{ hour: 18, ...g(3, 9500, 3, 6667, 2660) }],
  };
}

const zero = {
  discountCount: 0,
  discountCents: 0,
  cancelledCount: 0,
  cancelledCents: 0,
  undoneCount: 0,
  undoneCents: 0,
  refundCount: 0,
  refundCents: 0,
  noSaleCount: 0,
};

export function operations(from: string, to: string): OperationsReport {
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T20:00:00.000Z',
    employees: [
      {
        ...zero,
        id: ANA,
        kind: 'EMPLOYEE',
        name: 'Ana',
        orders: 3,
        netCents: 5100,
        averageCents: 1700,
      },
    ],
    employeeTotals: { ...zero, orders: 3, netCents: 5100, averageCents: 1700 },
    cancellations: { count: 0, cents: 0, sentOrders: 3, shareBps: 0, byReason: [] },
    undone: { count: 0, cents: 0, byReason: [] },
    refunds: { count: 0, cents: 0, byReason: [], byTender: [] },
    tenders: {
      rows: [
        { tender: 'CASH', count: 3, cents: 5100, shareBps: 10_000 },
        { tender: 'CREDIT', count: 0, cents: 0, shareBps: 0 },
      ],
      cents: 5100,
      tipCents: 0,
    },
    discounts: {
      manual: { count: 0, cents: 0 },
      coupons: { count: 0, cents: 0 },
      totalCents: 0,
      grossCents: 5100,
      shareBps: 0,
    },
    noSaleCount: 0,
  };
}

export function customers(from: string, to: string): CustomersReport {
  return {
    from,
    to,
    generatedAt: '2026-11-10T18:00:00.000Z',
    summary: {
      knownOrders: 11,
      knownNetCents: 13_000,
      otherOrders: 2,
      otherNetCents: 3700,
      customers: 4,
      newCustomers: 2,
      returningCustomers: 2,
      repeatRateBps: 5000,
      ordersPerCustomerHundredths: 275,
      knownAverageCents: 1182,
      otherAverageCents: 1850,
    },
    top: [{ customerId: EVE, name: 'Eve', orders: 2, netCents: 5000, lastOrderDate: '2026-10-20' }],
    frequency: { once: 1, twice: 1, threeToFour: 1, fivePlus: 1 },
    lapsed: null,
  };
}

export function labor(from: string, to: string): LaborReport {
  return {
    from,
    to,
    days: [
      {
        date: from,
        workedMinutes: 720,
        laborCents: 14_400,
        netSalesCents: 17_145,
        laborBps: 8399,
        unpricedMinutes: 0,
        missingRates: [],
      },
    ],
    totals: {
      workedMinutes: 720,
      laborCents: 14_400,
      netSalesCents: 17_145,
      laborBps: 8399,
      unpricedMinutes: 0,
      missingRates: [],
    },
    openShifts: [],
    excludes: 'Not included: meal and rest break premiums, tips, payroll taxes and benefits.',
  };
}

/**
 * RPT-S3: hour by hour, the sales report's two hours above (6 PM: 2 orders, $79.06; 7 PM: 1,
 * $34.29), every order a pickup in the Specialty Pizzas group.
 */
export function hourly(from: string, to: string): HourlyReport {
  const half = (count: number, netCents: number) => ({ count, netCents });
  const hour = (h: number, orders: number, netCents: number, shareBps: number, units: number) => ({
    hour: h,
    orders,
    netCents,
    shareBps,
    first: half(orders, netCents),
    second: half(0, 0),
    groups: [
      {
        categoryId: 'specialty_pizza',
        name: 'Specialty Pizzas',
        fulfillmentType: 'PICKUP' as const,
        units,
        netCents,
        unitShareBps: units === 2 ? 6667 : 3333,
        first: half(units, netCents),
        second: half(0, 0),
      },
    ],
    tickets: [
      {
        fulfillmentType: 'PICKUP' as const,
        orders,
        netCents,
        averageCents: Math.round(netCents / orders),
        first: half(orders, netCents),
        second: half(0, 0),
      },
    ],
  });
  return {
    from,
    to,
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-10T04:00:00.000Z',
    totals: { orders: 3, netCents: 11335 },
    hours: [hour(18, 2, 7906, 6975, 2), hour(19, 1, 3429, 3025, 1)],
    untimed: { orders: 0, netCents: 0 },
  };
}

/** RPT-S4: the till of the last day asked for ($200.00 in, $215.50 left), the rest missing. */
export function till(from: string, to: string): TillReport {
  const days = dates(from, to);
  return {
    from,
    to,
    generatedAt: '2026-11-10T04:00:00.000Z',
    days: [
      {
        businessDate: to,
        openingCents: 20000,
        closingCents: 21550,
        differenceCents: 1550,
        updatedAt: '2026-11-10T04:00:00.000Z',
        updatedByName: 'Ana',
        closed: false,
      },
    ],
    missing: days.slice(0, -1),
    differenceCents: 1550,
  };
}

/** A hub that answers every report with the small fixtures above, for the dates asked. */
export function withEveryReport(hub: FakeHub, who: typeof OWNER = OWNER): FakeHub {
  const range = (url: string) => {
    const q = new URL(url, 'http://hub').searchParams;
    return [q.get('from') ?? '', q.get('to') ?? ''] as const;
  };
  const answer = (build: (from: string, to: string) => unknown) => (call: { url: string }) => ({
    status: 200,
    body: build(...range(call.url)),
  });
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: who })
    .on('GET', '/v1/reports/sales', answer(sales))
    .on('GET', '/v1/reports/summary', answer(summary))
    .on('GET', '/v1/reports/trend', answer(trend))
    .on('GET', '/v1/reports/service', answer(service))
    .on('GET', '/v1/reports/delivery', answer(delivery))
    .on('GET', '/v1/reports/operations', answer(operations))
    .on('GET', '/v1/reports/customers', answer(customers))
    .on('GET', '/v1/reports/labor', answer(labor))
    .on('GET', '/v1/reports/labor/hourly', (call) => ({
      status: 200,
      body: laborHourly(
        ...range(call.url),
        new URL(call.url, 'http://hub').searchParams.get('step') === '15' ? 15 : 60,
      ),
    }))
    .on('GET', '/v1/reports/labor/schedule', answer(laborSchedule))
    .on('GET', '/v1/reports/labor/overtime', (call) => ({
      status: 200,
      body: laborOvertime(new URL(call.url, 'http://hub').searchParams.get('week') ?? ''),
    }))
    .on('GET', '/v1/reports/time-edits', answer(timeEdits))
    .on('GET', '/v1/reports/exceptions', answer(exceptions))
    .on('GET', '/v1/reports/hourly', answer(hourly))
    .on('GET', '/v1/reports/till', answer(till));
}
