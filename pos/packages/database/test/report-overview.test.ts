import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import type { SummaryChange, SummaryFigures } from '@cassidys/contracts';
import { CALIFORNIA_LABOR, systemIdGen, type LaborPolicy } from '@cassidys/domain';
import { ensureTestDatabase, testDatabaseBaseUrl } from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import {
  NEEDS_A_LOOK_THRESHOLDS,
  OverviewReportStore,
  lateDeliveryCounts,
  needsALook,
  sharedSnapshot,
  type NeedsALookInput,
} from '../src/reports/overview';
import { LaborDetailStore } from '../src/reports/labor-detail';
import { ServiceReportStore } from '../src/reports/service';
import { SummaryReportStore } from '../src/reports/summary';
import {
  addEmployee,
  addEvents,
  driverShift,
  ITEMS,
  reportShop,
  trip,
  writeOrder,
  type ReportShop,
} from './helpers/report-orders';

// ---- the rules, on figures written by hand ------------------------------------------------

/** A figure against the one before, with its change in basis points worked out by hand. */
const c = (now: number, before: number, changeBps: number | null): SummaryChange => ({
  now,
  before,
  change: now - before,
  changeBps,
});
const flat = c(0, 0, null);

function figures(over: Partial<SummaryFigures> = {}): SummaryFigures {
  return {
    netCents: c(10_000, 10_000, 0),
    grossCents: c(10_000, 10_000, 0),
    discountCents: c(0, 0, null),
    taxCents: flat,
    deliveryFeeCents: flat,
    orders: c(10, 10, 0),
    averageTicketCents: c(1_000, 1_000, 0),
    itemsPerOrderHundredths: flat,
    ...over,
  };
}

/** Every figure exactly at its threshold: nothing fires. */
function quiet(over: Partial<NeedsALookInput> = {}): NeedsALookInput {
  return {
    days: 1,
    summary: { figures: figures(), hadPreviousSales: true },
    // 1 of 10 = 10.00%: at the 10% line, not above it.
    late: { deliveries: 10, late: 1, lateBps: 1_000, thresholdMinutes: 45 },
    kitchen: { p90Seconds: 1_500 },
    exceptions: {
      refunds: { now: 2, before: 0 },
      cancelledAfterSale: { now: 0, before: 0 },
      aboveUsual: [],
    },
    labor: {
      laborBps: 2_600,
      targetBps: 2_600,
      slots: [
        { start: '11:00', end: '12:00', laborBps: 2_600 },
        { start: '12:00', end: '13:00', laborBps: null },
      ],
    },
    ...over,
  };
}
const rules = (input: NeedsALookInput) => needsALook(input).map((i) => i.rule);

describe('Needs a look: the fixed rules', () => {
  it('keeps its fixed thresholds in one place', () => {
    expect(NEEDS_A_LOOK_THRESHOLDS).toEqual({
      lateShareBps: 1_000,
      kitchenP90Seconds: 1_500,
      discountShareBps: 1_000,
      exceptionRiseBps: 5_000,
      exceptionMinCount: 3,
      netDropBps: 1_500,
    });
  });

  it('fires nothing when every figure sits exactly on its line', () => {
    expect(needsALook(quiet())).toEqual([]);
  });

  it('labor above target: 26.01% fires, 26% does not; no sales (null) never fires', () => {
    const base = quiet().labor;
    if (base === undefined) throw new Error('fixture');
    const items = needsALook(quiet({ labor: { ...base, laborBps: 2_601 } }));
    expect(items).toEqual([
      {
        rule: 'labor-above-target',
        key: 'labor-above-target',
        sentence: 'Labor was 26.01% of net sales, above the 26% target.',
        figure: { value: 2_601, unit: 'BPS' },
        threshold: { value: 2_600, unit: 'BPS' },
        tab: 'labor',
      },
    ]);
    expect(rules(quiet({ labor: { ...base, laborBps: null } }))).toEqual([]);
  });

  it('hours above target: names each hour past the target, never an hour with no sales', () => {
    const items = needsALook(
      quiet({
        labor: {
          laborBps: 2_000,
          targetBps: 2_600,
          slots: [
            { start: '10:00', end: '11:00', laborBps: null },
            { start: '11:00', end: '12:00', laborBps: 5_000 },
            { start: '12:00', end: '13:00', laborBps: 2_600 },
            { start: '13:00', end: '14:00', laborBps: 3_333 },
          ],
        },
      }),
    );
    expect(items).toEqual([
      {
        rule: 'labor-hours-above-target',
        key: 'labor-hours-above-target',
        sentence:
          'Labor was above the 26% target in 2 hours of the day: 11:00 to 12:00 (50%), 13:00 to 14:00 (33.33%).',
        figure: { value: 2, unit: 'COUNT' },
        threshold: { value: 2_600, unit: 'BPS' },
        tab: 'labor',
      },
    ]);
  });

  it('hours above target: names six, then says how many more', () => {
    const slots = Array.from({ length: 8 }, (_, i) => ({
      start: `${String(10 + i)}:00`,
      end: `${String(11 + i)}:00`,
      laborBps: 2_700,
    }));
    const [item] = needsALook(quiet({ labor: { laborBps: 2_000, targetBps: 2_600, slots } }));
    expect(item?.sentence).toBe(
      'Labor was above the 26% target in 8 hours of the day: 10:00 to 11:00 (27%), 11:00 to 12:00 (27%), 12:00 to 13:00 (27%), 13:00 to 14:00 (27%), 14:00 to 15:00 (27%), 15:00 to 16:00 (27%), and 2 more.',
    );
    expect(item?.figure).toEqual({ value: 8, unit: 'COUNT' });
  });

  it('labor rules are absent with no labor part (a manager)', () => {
    const input = quiet();
    delete input.labor;
    expect(needsALook(input)).toEqual([]);
  });

  it('late deliveries above 10%: 1 of 9 (11.11%) fires, 1 of 10 does not, none delivered does not', () => {
    expect(
      needsALook(quiet({ late: { deliveries: 9, late: 1, lateBps: 1_111, thresholdMinutes: 50 } })),
    ).toEqual([
      {
        rule: 'late-deliveries',
        key: 'late-deliveries',
        sentence:
          '1 of 9 deliveries (11.11%) took over 50 minutes from sent to delivered, above 10%.',
        figure: { value: 1_111, unit: 'BPS' },
        threshold: { value: 1_000, unit: 'BPS' },
        tab: 'delivery',
      },
    ]);
    expect(
      rules(quiet({ late: { deliveries: 0, late: 0, lateBps: null, thresholdMinutes: 45 } })),
    ).toEqual([]);
    expect(rules(quiet({ late: null }))).toEqual([]);
  });

  it('kitchen 9 in 10 over 25 minutes: 25:01 fires, 25:00 does not, nothing timed does not', () => {
    expect(needsALook(quiet({ kitchen: { p90Seconds: 1_501 } }))).toEqual([
      {
        rule: 'kitchen-slow',
        key: 'kitchen-slow',
        sentence: '9 in 10 orders were ready within 25 min 01 s of being sent, over 25 minutes.',
        figure: { value: 1_501, unit: 'SECONDS' },
        threshold: { value: 1_500, unit: 'SECONDS' },
        tab: 'kitchen',
      },
    ]);
    expect(needsALook(quiet({ kitchen: { p90Seconds: 1_680 } }))[0]?.sentence).toBe(
      '9 in 10 orders were ready within 28 minutes of being sent, over 25 minutes.',
    );
    expect(rules(quiet({ kitchen: { p90Seconds: null } }))).toEqual([]);
  });

  it('discounts above 10% of gross: $10.01 of $100.00 fires, $10.00 does not, no gross does not', () => {
    const at = (discount: number, gross: number) =>
      quiet({
        summary: {
          figures: figures({
            grossCents: c(gross, gross, gross === 0 ? null : 0),
            discountCents: c(discount, discount, discount === 0 ? null : 0),
          }),
          hadPreviousSales: true,
        },
      });
    expect(needsALook(at(1_001, 10_000))).toEqual([
      {
        rule: 'discounts-high',
        key: 'discounts-high',
        // 1001 × 10000 / 10000 = 1001 bps.
        sentence: 'Discounts were $10.01, 10.01% of gross sales ($100.00), above 10%.',
        figure: { value: 1_001, unit: 'BPS' },
        threshold: { value: 1_000, unit: 'BPS' },
        tab: 'money',
      },
    ]);
    expect(rules(at(1_000, 10_000))).toEqual([]);
    expect(rules(at(0, 0))).toEqual([]);
  });

  it('refunds: 3 against 2 (+50%) fires; 2 against none does not (fewer than 3); 4 against 3 does not', () => {
    const refunds = (now: number, before: number) =>
      quiet({
        exceptions: {
          refunds: { now, before },
          cancelledAfterSale: { now: 0, before: 0 },
          aboveUsual: [],
        },
      });
    expect(needsALook(refunds(3, 2))).toEqual([
      {
        rule: 'refunds-up',
        key: 'refunds-up',
        sentence: '3 refunds, up 50% from 2 the day before.',
        figure: { value: 3, unit: 'COUNT' },
        // At least 3, and 2 × 1.5 = 3.
        threshold: { value: 3, unit: 'COUNT' },
        tab: 'loss',
      },
    ]);
    expect(rules(refunds(2, 0))).toEqual([]);
    // 3 × 1.5 = 4.5, so 5 is the fewest that fires: 4 does not, 5 (+66.67%) does.
    expect(rules(refunds(4, 3))).toEqual([]);
    expect(needsALook(refunds(5, 3))[0]).toMatchObject({
      sentence: '5 refunds, up 66.67% from 3 the day before.',
      threshold: { value: 5, unit: 'COUNT' },
    });
    expect(needsALook(refunds(3, 0))[0]?.sentence).toBe('3 refunds, against none the day before.');
  });

  it('cancelled after the sale: the same rise rule, over the 7 days before', () => {
    const input = quiet({
      days: 7,
      exceptions: {
        refunds: { now: 0, before: 0 },
        cancelledAfterSale: { now: 6, before: 4 },
        aboveUsual: [],
      },
    });
    expect(needsALook(input)).toEqual([
      {
        rule: 'cancelled-after-sale-up',
        key: 'cancelled-after-sale-up',
        sentence: '6 orders cancelled after the sale, up 50% from 4 the 7 days before.',
        figure: { value: 6, unit: 'COUNT' },
        threshold: { value: 6, unit: 'COUNT' },
        tab: 'loss',
      },
    ]);
    expect(
      rules({
        ...input,
        exceptions: { ...input.exceptions, cancelledAfterSale: { now: 5, before: 4 } },
      }),
    ).toEqual([]);
  });

  it('above usual: one item per person and kind the exceptions report marks, to review', () => {
    const items = needsALook(
      quiet({
        exceptions: {
          refunds: { now: 0, before: 0 },
          cancelledAfterSale: { now: 0, before: 0 },
          aboveUsual: [
            {
              employeeId: 'e-ana',
              name: 'Ana',
              kind: 'REFUND',
              count: 4,
              ratePer100Hundredths: 800,
              medianPer100Hundredths: 200,
            },
            {
              employeeId: 'e-ana',
              name: 'Ana',
              kind: 'NO_SALE',
              count: 3,
              ratePer100Hundredths: 1_250,
              medianPer100Hundredths: 500,
            },
          ],
        },
      }),
    );
    expect(items).toEqual([
      {
        rule: 'exception-above-usual',
        key: 'exception-above-usual:e-ana:REFUND',
        sentence:
          "To review: Ana, Refund, 4 times (8.00 per 100 orders), at least twice the shop's usual 2.00.",
        figure: { value: 800, unit: 'PER_100_ORDERS_HUNDREDTHS' },
        threshold: { value: 400, unit: 'PER_100_ORDERS_HUNDREDTHS' },
        tab: 'loss',
      },
      {
        rule: 'exception-above-usual',
        key: 'exception-above-usual:e-ana:NO_SALE',
        sentence:
          "To review: Ana, No Sale, 3 times (12.50 per 100 orders), at least twice the shop's usual 5.00.",
        figure: { value: 1_250, unit: 'PER_100_ORDERS_HUNDREDTHS' },
        threshold: { value: 1_000, unit: 'PER_100_ORDERS_HUNDREDTHS' },
        tab: 'loss',
      },
    ]);
  });

  it('net sales down more than 15%: $84.99 against $100.00 fires, $85.00 does not', () => {
    const at = (now: number, changeBps: number, had = true) =>
      quiet({
        summary: {
          figures: figures({ netCents: c(now, 10_000, changeBps) }),
          hadPreviousSales: had,
        },
      });
    expect(needsALook(at(8_499, -1_501))).toEqual([
      {
        rule: 'net-sales-down',
        key: 'net-sales-down',
        sentence: 'Net sales were $84.99, down 15.01% from $100.00 the day before.',
        figure: { value: -1_501, unit: 'BPS' },
        threshold: { value: -1_500, unit: 'BPS' },
        tab: 'sales',
      },
    ]);
    expect(rules(at(8_500, -1_500))).toEqual([]);
    // Nothing sold before: nothing to compare with.
    expect(rules(at(8_499, -1_501, false))).toEqual([]);
  });

  it('lists every rule that fires in the fixed order', () => {
    const input = quiet({
      summary: {
        figures: figures({
          netCents: c(5_000, 10_000, -5_000),
          grossCents: c(10_000, 10_000, 0),
          discountCents: c(5_000, 0, null),
        }),
        hadPreviousSales: true,
      },
      late: { deliveries: 4, late: 2, lateBps: 5_000, thresholdMinutes: 45 },
      kitchen: { p90Seconds: 2_000 },
      exceptions: {
        refunds: { now: 3, before: 0 },
        cancelledAfterSale: { now: 3, before: 1 },
        aboveUsual: [
          {
            employeeId: 'e1',
            name: 'Ben',
            kind: 'PAYMENT_UNDONE',
            count: 3,
            ratePer100Hundredths: 300,
            medianPer100Hundredths: 100,
          },
        ],
      },
      labor: {
        laborBps: 4_000,
        targetBps: 2_600,
        slots: [{ start: '11:00', end: '12:00', laborBps: 4_000 }],
      },
    });
    expect(rules(input)).toEqual([
      'labor-above-target',
      'labor-hours-above-target',
      'late-deliveries',
      'kitchen-slow',
      'discounts-high',
      'refunds-up',
      'cancelled-after-sale-up',
      'exception-above-usual',
      'net-sales-down',
    ]);
  });
});

// ---- against the database -----------------------------------------------------------------

/**
 * Monday 2026-11-09 in Watsonville (PST, UTC−8; the day runs to 4 AM), against Sunday the
 * 8th. Every figure is worked out by hand in the comments.
 *
 * Monday:
 * - P1 pickup $40.00 sent 11:10 AM, ready 12 minutes later.
 * - P2 pickup $60.00 sent 12:20 PM, ready in 20.
 * - D1–D5 deliveries $30.00 each, sent 5:00, 5:10, 5:20, 5:30, 5:40 PM, ready in 15, 15, 15,
 *   20 and 10; D1–D4 delivered 30:00, 45:00, 45:30 and 60:00 after being sent (door to door);
 *   D5 never delivered.
 * - Cara ($20.00/h) works 10 AM to 2 PM: 240 minutes, $80.00, $20.00 in each hour.
 * Sunday: one pickup $100.00 sent noon, ready in 30.
 *
 * Net $250.00 over 7 orders (average 25000 / 7 = 3571.43 → $35.71) against $100.00 over 1.
 * Kitchen minutes 10, 12, 15, 15, 15, 20, 20: 9 in 10 at 0.9 × 6 = 5.4 → 20 minutes (1200 s);
 * Sunday's 30 minutes (1800 s): −600 s, −600 / 1800 = −33.33% → −3333 bps.
 * Late over 45 minutes: D3 (2730 s) and D4 (3600 s): 2 of 4 delivered = 50%.
 * Labor 8000 / 25000 = 32%. By hour: 10–11 no sales (null), 11–12 2000 / 4000 = 50%,
 * 12–1 2000 / 6000 = 33.33%, 1–2 no sales (null).
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('Overview report (RPT-O)', () => {
  let db: Db, shop: ReportShop, store: OverviewReportStore;
  const day = '2026-11-09';
  const range = { from: day, to: day };
  const policy: LaborPolicy = {
    ...CALIFORNIA_LABOR,
    timeZone: 'America/Los_Angeles',
    workdayStart: '04:00',
  };
  const generatedAt = new Date('2026-11-10T20:00:00Z');
  const cara = systemIdGen.next();
  const at = (iso: string) => new Date(iso);
  const plus = (d: Date, minutes: number) => new Date(d.getTime() + minutes * 60_000);

  async function sold(opts: {
    type: 'PICKUP' | 'DELIVERY';
    cents: number;
    sentAt: string;
    readyMin: number;
    date?: string;
  }) {
    const id = await writeOrder(db, shop, {
      date: opts.date ?? day,
      type: opts.type,
      lines: [{ item: ITEMS.combination, cents: opts.cents }],
      sentAt: opts.sentAt,
    });
    await addEvents(db, shop, id, [['OrderReady', plus(at(opts.sentAt), opts.readyMin)]]);
    return id;
  }
  async function delivered(
    orderId: string,
    sentAt: string,
    departMin: number,
    doorSeconds: number,
  ) {
    const driver = systemIdGen.next();
    await addEmployee(db, shop.locationId, driver, `Driver ${driver.slice(-4)}`);
    const sent = at(sentAt);
    const shift = await driverShift(db, shop, driver, plus(sent, -60), plus(sent, 180));
    await trip(db, shop, { id: driver, shift }, plus(sent, departMin), [
      { orderId, delivered: new Date(sent.getTime() + doorSeconds * 1000) },
    ]);
  }
  const setTargets = (targets: Record<string, unknown> | undefined) =>
    db
      .updateTable('locations')
      .set({ settings: JSON.stringify(targets === undefined ? {} : { reportTargets: targets }) })
      .where('id', '=', shop.locationId)
      .execute();

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_report_overview'),
    });
    await resetAndMigrate(db);
    shop = await reportShop(db);
    store = new OverviewReportStore(db);

    await sold({ type: 'PICKUP', cents: 4_000, sentAt: '2026-11-09T19:10:00Z', readyMin: 12 });
    await sold({ type: 'PICKUP', cents: 6_000, sentAt: '2026-11-09T20:20:00Z', readyMin: 20 });
    const d = [
      ['2026-11-10T01:00:00Z', 15, 20, 1_800],
      ['2026-11-10T01:10:00Z', 15, 20, 2_700],
      ['2026-11-10T01:20:00Z', 15, 20, 2_730],
      ['2026-11-10T01:30:00Z', 20, 25, 3_600],
    ] as const;
    for (const [sentAt, readyMin, departMin, door] of d) {
      const id = await sold({ type: 'DELIVERY', cents: 3_000, sentAt, readyMin });
      await delivered(id, sentAt, departMin, door);
    }
    await sold({ type: 'DELIVERY', cents: 3_000, sentAt: '2026-11-10T01:40:00Z', readyMin: 10 });
    // Sunday.
    await sold({
      type: 'PICKUP',
      cents: 10_000,
      sentAt: '2026-11-08T20:00:00Z',
      readyMin: 30,
      date: '2026-11-08',
    });

    await addEmployee(db, shop.locationId, cara, 'Cara', 'CASHIER');
    await db
      .insertInto('employee_pay_rates')
      .values({
        id: systemIdGen.next(),
        location_id: shop.locationId,
        employee_id: cara,
        hourly_cents: 2_000,
        effective_from: '2026-11-01',
        set_by: shop.actor.employeeId,
        reason: 'Fixture',
        created_at: new Date('2026-10-01T00:00:00Z'),
      })
      .execute();
    await db
      .insertInto('time_entries')
      .values({
        id: systemIdGen.next(),
        location_id: shop.locationId,
        employee_id: cara,
        clock_in_at: at('2026-11-09T18:00:00Z'),
        clock_out_at: at('2026-11-09T22:00:00Z'),
        created_at: at('2026-11-09T18:00:00Z'),
        updated_at: at('2026-11-09T22:00:00Z'),
      })
      .execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  it("the owner's overview: the figures, the tiles and what needs a look, at the defaults", async () => {
    await setTargets(undefined);
    const r = await store.report(shop.locationId, range, {
      generatedAt,
      includeLabor: true,
      policy,
    });
    expect(r.previous).toEqual({ from: '2026-11-08', to: '2026-11-08' });
    expect(r.hadPreviousSales).toBe(true);
    expect(r.netSales).toEqual({ now: 25_000, before: 10_000, change: 15_000, changeBps: 15_000 });
    expect(r.orders).toEqual({ now: 7, before: 1, change: 6, changeBps: 60_000 });
    // 3571 − 10000 = −6429, −6429 / 10000 → −6429 bps.
    expect(r.averageTicket).toEqual({
      now: 3_571,
      before: 10_000,
      change: -6_429,
      changeBps: -6_429,
    });
    expect(r.lateDeliveries).toEqual({
      thresholdMinutes: 45,
      deliveries: 4,
      late: 2,
      lateBps: 5_000,
      // Sunday had no deliveries.
      change: { now: 2, before: 0, change: 2, changeBps: null },
    });
    expect(r.kitchen).toEqual({
      orders: 7,
      p90Seconds: 1_200,
      change: { now: 1_200, before: 1_800, change: -600, changeBps: -3_333 },
    });
    expect(r.labor).toEqual({
      status: 'MEASURED',
      laborBps: 3_200,
      targetBps: 2_600,
      missingRates: [],
      openShifts: 0,
    });
    expect(r.needsALook).toEqual([
      {
        rule: 'labor-above-target',
        key: 'labor-above-target',
        sentence: 'Labor was 32% of net sales, above the 26% target.',
        figure: { value: 3_200, unit: 'BPS' },
        threshold: { value: 2_600, unit: 'BPS' },
        tab: 'labor',
      },
      {
        rule: 'labor-hours-above-target',
        key: 'labor-hours-above-target',
        sentence:
          'Labor was above the 26% target in 2 hours of the day: 11:00 to 12:00 (50%), 12:00 to 13:00 (33.33%).',
        figure: { value: 2, unit: 'COUNT' },
        threshold: { value: 2_600, unit: 'BPS' },
        tab: 'labor',
      },
      {
        rule: 'late-deliveries',
        key: 'late-deliveries',
        sentence: '2 of 4 deliveries (50%) took over 45 minutes from sent to delivered, above 10%.',
        figure: { value: 5_000, unit: 'BPS' },
        threshold: { value: 1_000, unit: 'BPS' },
        tab: 'delivery',
      },
    ]);
  });

  it("a manager's overview has no labor part and no labor rule", async () => {
    await setTargets(undefined);
    const r = await store.report(shop.locationId, range, {
      generatedAt,
      includeLabor: false,
      policy,
    });
    expect(r).not.toHaveProperty('labor');
    expect(r.needsALook.map((i) => i.rule)).toEqual(['late-deliveries']);
  });

  it('the settings move the lines: a 32% target is not passed, 60 minutes has none late', async () => {
    await setTargets({ laborTargetBps: 3_200, lateDeliveryMinutes: 60 });
    const r = await store.report(shop.locationId, range, {
      generatedAt,
      includeLabor: true,
      policy,
    });
    expect(r.labor).toMatchObject({ laborBps: 3_200, targetBps: 3_200 });
    // Door to door over 3600 s: none (D4 is exactly 60:00).
    expect(r.lateDeliveries).toMatchObject({ thresholdMinutes: 60, late: 0, lateBps: 0 });
    expect(r.needsALook).toEqual([
      expect.objectContaining({
        rule: 'labor-hours-above-target',
        sentence:
          'Labor was above the 32% target in 2 hours of the day: 11:00 to 12:00 (50%), 12:00 to 13:00 (33.33%).',
        threshold: { value: 3_200, unit: 'BPS' },
      }),
    ]);
    await setTargets(undefined);
  });

  it('a bad late-delivery setting is the default, 45 minutes', async () => {
    await setTargets({ lateDeliveryMinutes: 5, laborTargetBps: 2_600 });
    const r = await store.report(shop.locationId, range, {
      generatedAt,
      includeLabor: false,
      policy,
    });
    expect(r.lateDeliveries).toMatchObject({ thresholdMinutes: 45, late: 2 });
    await setTargets(undefined);
  });

  it("the late count is the service report's at 45 minutes, from the same rows", async () => {
    const service = await new ServiceReportStore(db).report(shop.locationId, range, generatedAt);
    const counts = await db
      .transaction()
      .execute((trx) => lateDeliveryCounts(trx, shop.locationId, range, 45 * 60));
    expect(service.delivery).toMatchObject({ deliveries: 4, late: 2, lateBps: 5_000 });
    expect(counts).toEqual({
      deliveries: service.delivery?.deliveries,
      late: service.delivery?.late,
    });
    // At 30 minutes: over 1800 s are D2, D3 and D4 (D1 is exactly 30:00).
    expect(
      await db
        .transaction()
        .execute((trx) => lateDeliveryCounts(trx, shop.locationId, range, 30 * 60)),
    ).toEqual({ deliveries: 4, late: 3 });
  });

  it('the service report follows the late-delivery setting too (Q-130)', async () => {
    await setTargets({ lateDeliveryMinutes: 30, laborTargetBps: 2_600 });
    const service = await new ServiceReportStore(db).report(shop.locationId, range, generatedAt);
    // Over 1800 s: D2, D3 and D4 (D1 is exactly 30:00), as the count at 30 minutes above.
    expect(service.delivery).toMatchObject({ lateThresholdSeconds: 1_800, late: 3 });
    await setTargets(undefined);
    const back = await new ServiceReportStore(db).report(shop.locationId, range, generatedAt);
    expect(back.delivery).toMatchObject({ lateThresholdSeconds: 2_700, late: 2 });
  });

  it("its figures are the summary's, the service report's and the labor report's own", async () => {
    const r = await store.report(shop.locationId, range, {
      generatedAt,
      includeLabor: true,
      policy,
    });
    const summary = await new SummaryReportStore(db).report(shop.locationId, range, generatedAt);
    expect(r.netSales).toEqual(summary.figures.netCents);
    expect(r.orders).toEqual(summary.figures.orders);
    expect(r.averageTicket).toEqual(summary.figures.averageTicketCents);
    const service = await new ServiceReportStore(db).report(shop.locationId, range, generatedAt);
    expect(r.kitchen.p90Seconds).toBe(service.kitchen.p90Seconds);
    const hourly = await new LaborDetailStore(db).hourly(shop.locationId, {
      ...range,
      stepMinutes: 60,
      policy,
      now: generatedAt,
    });
    expect(hourly.totals).toMatchObject({ laborCents: 8_000, netSalesCents: 25_000 });
    expect(r.labor).toMatchObject({ laborBps: hourly.totals.laborBps });
  });

  it('labor is not read for more days than the labor reports cover (62)', async () => {
    // 2026-09-01 to 2026-11-09: 30 + 31 + 9 = 70 days.
    const r = await store.report(
      shop.locationId,
      { from: '2026-09-01', to: day },
      { generatedAt, includeLabor: true, policy },
    );
    expect(r.labor).toEqual({ status: 'RANGE_TOO_LONG', maxDays: 62, targetBps: 2_600 });
    expect(r.needsALook.map((i) => i.rule)).not.toContain('labor-above-target');
  });

  it('nothing needs a look on a day with no orders', async () => {
    const r = await store.report(
      shop.locationId,
      { from: '2026-11-03', to: '2026-11-03' },
      { generatedAt, includeLabor: true, policy },
    );
    expect(r.netSales).toEqual({ now: 0, before: 0, change: 0, changeBps: null });
    expect(r.lateDeliveries).toBeNull();
    expect(r.kitchen).toEqual({ orders: 0, p90Seconds: null, change: null });
    expect(r.labor).toMatchObject({ status: 'MEASURED', laborBps: null });
    expect(r.needsALook).toEqual([]);
  });

  it('the stores it calls read one snapshot: an order written meanwhile is not seen', async () => {
    const later = { from: '2026-11-20', to: '2026-11-20' };
    const outside = await db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        // The snapshot is taken at the first statement.
        await sql`SELECT 1`.execute(trx);
        await sold({
          type: 'PICKUP',
          cents: 1_000,
          sentAt: '2026-11-20T20:00:00Z',
          readyMin: 5,
          date: '2026-11-20',
        });
        const inside = await new ServiceReportStore(sharedSnapshot(trx)).report(
          shop.locationId,
          later,
          generatedAt,
        );
        return inside.kitchen.orders + inside.kitchen.notMeasured;
      });
    expect(outside).toBe(0);
    const after = await new ServiceReportStore(db).report(shop.locationId, later, generatedAt);
    expect(after.kitchen.orders).toBe(1);
  });
});
