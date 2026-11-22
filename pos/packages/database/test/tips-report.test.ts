import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import type { OrderSnapshot } from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { OrderStore } from '../src/orders/store';
import { DriverShiftStore } from '../src/delivery/driver-shifts';
import { DispatchStore } from '../src/delivery/dispatch';
import { CashStore } from '../src/accounting/cash';
import { ConfirmedCardStore } from '../src/accounting/confirmed-card';
import { DailyCloseStore } from '../src/reports/daily-close';
import { TipsReportStore } from '../src/reports/tips';
import { businessDayFixture } from './helpers/business-day-fixture';
import { readyDriver } from './helpers/ready-driver';

/** Every table a money read could touch by mistake; the report must leave each one alone. */
const TABLES = [
  'payments',
  'journal_transactions',
  'journal_postings',
  'money_accounts',
  'money_commands',
  'driver_cash_states',
  'driver_cash_movements',
  'driver_tip_allocations',
  'driver_settlements',
  'business_days',
  'audit_logs',
  'outbox_events',
  'orders',
  'order_revisions',
] as const;

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('tips by employee from recorded driver tips (M6-T12d)', () => {
  let db: Db;
  beforeAll(async () => {
    db = createDb({ connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_tips') });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });
  const counts = async () => {
    const out: Record<string, number> = {};
    for (const table of TABLES)
      out[table] = Number(
        (await sql<{ n: string }>`SELECT count(*)::text AS n FROM ${sql.table(table)}`.execute(db))
          .rows[0]?.n,
      );
    return out;
  };

  async function shop() {
    const clock = fakeClock('2026-11-10T20:00:00Z'), // 12:00 in Los Angeles, Nov 10
      location = systemIdGen.next(),
      actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: location,
        name: 'Synthetic tips',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: actor.deviceId,
        location_id: location,
        kind: 'TERMINAL',
        name: 'Synthetic',
        token_hash: actor.deviceId,
      })
      .execute();
    const employee = (id: string, name: string, role: 'MANAGER' | 'DRIVER') =>
      db
        .insertInto('employees')
        .values({
          id,
          location_id: location,
          display_name: name,
          role_id: role,
          pin_hash: 'fixture',
          active: true,
          failed_pin_attempts: 0,
          locked_until: null,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
    await employee(actor.employeeId, 'Synthetic manager', 'MANAGER');
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    const menuId = (await menus.publish(location)).id;
    const orders = new OrderStore(db, clock, systemIdGen),
      cards = new ConfirmedCardStore(db, clock, systemIdGen),
      shifts = new DriverShiftStore(db, clock, systemIdGen),
      dispatch = new DispatchStore(db, clock, systemIdGen),
      cash = new CashStore(db, clock, systemIdGen);
    const manage = () => ({ actor, key: systemIdGen.next(), canManage: true });
    const drawerId = systemIdGen.next();
    await cash.execute(
      location,
      { type: 'CREATE_DRAWER', drawerId, name: 'Payout drawer', openingCents: 10000 },
      manage(),
    );
    const revision = async (orderId: string) =>
      (
        await db
          .selectFrom('orders')
          .select('revision')
          .where('id', '=', orderId)
          .executeTakeFirstOrThrow()
      ).revision;
    const cashVersion = async (shiftId: string) =>
      (
        await db
          .selectFrom('driver_cash_states')
          .select('version')
          .where('shift_id', '=', shiftId)
          .executeTakeFirst()
      )?.version ?? 0;
    async function driver(name: string) {
      const id = systemIdGen.next(),
        shiftId = systemIdGen.next();
      await employee(id, name, 'DRIVER');
      await shifts.execute(
        location,
        { type: 'OPEN', shiftId, employeeId: id, bankCents: 0 },
        manage(),
      );
      // Q-82: a driver leaves only clocked in and with a bank.
      await readyDriver(db, { locationId: location, shiftId, employeeId: id, clock });
      return { id, shiftId };
    }
    /** A delivery order paid by card with a tip; returns its id. */
    async function cardDelivery(totalCents: number, tipCents: number) {
      const snapshot: OrderSnapshot = {
        id: systemIdGen.next(),
        locationId: location,
        revision: 1,
        channel: 'COUNTER',
        fulfillment: { type: 'DELIVERY' },
        fulfillmentStatus: 'READY',
        paymentStatus: 'UNPAID',
        displayNumber: null,
        businessDate: '2026-11-10',
        cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        menuVersionId: menuId,
        pricedAt: clock.nowIso(),
        submittedAt: clock.nowIso(),
        createdBy: actor,
        createdAt: clock.nowIso(),
        updatedAt: clock.nowIso(),
        quote: {
          ok: true,
          menuVersionId: menuId,
          lines: [],
          adjustments: [],
          fees: [],
          taxes: [],
          subtotalCents: totalCents,
          discountCents: 0,
          feeCents: 0,
          taxCents: 0,
          totalCents,
          explanation: [],
          complimentary: [],
          suggestions: [],
          warnings: [],
        },
      };
      await orders.create({
        snapshot,
        actor,
        occurredAt: clock.now(),
        events: [
          {
            type: 'OrderDrafted',
            channel: snapshot.channel,
            fulfillment: snapshot.fulfillment,
            cart: snapshot.cart,
          },
        ],
      });
      await cards.record(
        location,
        {
          status: 'CAPTURED',
          orderId: snapshot.id,
          expectedRevision: 1,
          providerAccountId: 'synthetic-account',
          providerRef: systemIdGen.next(),
          amountCents: totalCents,
          tipCents,
          capturedAt: clock.nowIso(),
        },
        { actor },
      );
      return snapshot.id;
    }
    /** The driver takes the order out and delivers it: the card tip becomes theirs. */
    async function deliver(d: { shiftId: string }, orderId: string) {
      const runId = systemIdGen.next();
      const shift = await db
        .selectFrom('driver_shifts')
        .select('version')
        .where('id', '=', d.shiftId)
        .executeTakeFirstOrThrow();
      const run = (command: Parameters<DispatchStore['execute']>[1]) =>
        dispatch.execute(location, command, manage());
      await run({
        type: 'DEPART',
        runId,
        shiftId: d.shiftId,
        expectedShiftVersion: shift.version,
        stops: [{ orderId, expectedRevision: await revision(orderId) }],
      });
      await run({
        type: 'DELIVER',
        runId,
        expectedVersion: 1,
        orderId,
        expectedRevision: await revision(orderId),
      });
      await run({ type: 'RETURN', runId, expectedVersion: 2 });
    }
    async function declare(d: { id: string; shiftId: string }, amountCents: number) {
      await cash.execute(
        location,
        {
          type: 'DECLARE_CASH_TIPS',
          shiftId: d.shiftId,
          expectedVersion: await cashVersion(d.shiftId),
          amountCents,
        },
        { actor: { ...actor, employeeId: d.id }, key: systemIdGen.next(), canManage: false },
      );
    }
    async function pay(d: { shiftId: string }, amountCents: number) {
      const unpaid = (await cash.get(location, d.shiftId))!.projection.unpaidCardTips;
      let left = amountCents;
      const allocations = [];
      for (const tip of unpaid) {
        if (left === 0) break;
        const part = Math.min(left, tip.remainingCents);
        allocations.push({ tipEntryId: tip.tipEntryId, amountCents: part });
        left -= part;
      }
      await cash.execute(
        location,
        {
          type: 'PAY_CARD_TIPS',
          shiftId: d.shiftId,
          expectedVersion: await cashVersion(d.shiftId),
          drawerId,
          allocations,
        },
        manage(),
      );
    }
    const tips = (date?: string) => new TipsReportStore(db).report(location, date, clock.now());
    const close = (date?: string) => new DailyCloseStore(db).preview(location, date, clock.now());
    return { clock, location, driver, cardDelivery, deliver, declare, pay, tips, close };
  }

  it('reports card tips, cash tips, payouts and what is owed per driver, across midnight and days', async () => {
    const s = await shop();
    const ana = await s.driver('Ana'),
      ben = await s.driver('Ben');
    // Nov 10, noon. Ana delivers a $20.00 order with a $5.00 card tip; a $15.00 order with a
    // $3.00 tip is paid but not out yet. Ana declares $7.00 cash tips and is paid $2.00.
    await s.deliver(ana, await s.cardDelivery(2000, 500));
    const waiting = await s.cardDelivery(1500, 300);
    await s.declare(ana, 700);
    await s.pay(ana, 200);
    // 01:30 on Nov 11 in Los Angeles is still business day Nov 10 (cutoff 04:00).
    s.clock.set('2026-11-11T09:30:00Z');
    await s.deliver(ana, await s.cardDelivery(1000, 400));
    await s.declare(ana, 100);
    const nov10 = await s.tips('2026-11-10');
    // Ana: cash 700 + 100 = 800; card 500 + 400 = 900; tips 1700; paid 200; owed 900 - 200 = 700.
    expect(nov10.employees).toEqual([
      {
        employeeId: ana.id,
        displayName: 'Ana',
        cashTipsDeclaredCents: 800,
        cardTipsCents: 900,
        tipsCents: 1700,
        cardTipsPaidCents: 200,
        cardTipsOwedCents: 700,
      },
    ]);
    expect(nov10.unassignedCardTipsCents).toBe(300);
    // Agreement with the daily close: card tips 900 + 300 unassigned = 1200; paid 200.
    const close10 = await s.close('2026-11-10');
    const t = close10.totals.tenders;
    expect(t.cash.tipCents + t.credit.tipCents + t.online.tipCents + t.otherCard.tipCents).toBe(
      nov10.totals.cardTipsCents + nov10.unassignedCardTipsCents,
    );
    expect(close10.totals.register.cardTipsPaidCents).toBe(nov10.totals.cardTipsPaidCents);
    expect(nov10).toMatchObject({
      businessDate: '2026-11-10',
      periodStart: close10.periodStart,
      periodEnd: close10.periodEnd,
      asOf: close10.asOf,
    });

    // Nov 11, noon: Ben delivers the waiting order (its tip was paid on Nov 10, so it stays on
    // Nov 10's card tips, but Ben is owed it now) and Ana is paid the $7.00 she is owed.
    s.clock.set('2026-11-11T20:00:00Z');
    await s.deliver(ben, waiting);
    await s.pay(ana, 700);
    const nov11 = await s.tips('2026-11-11');
    expect(
      nov11.employees.map((e) => [e.displayName, e.cardTipsPaidCents, e.cardTipsOwedCents]),
    ).toEqual([
      ['Ana', 700, 0],
      ['Ben', 0, 300],
    ]);
    expect(nov11.totals).toEqual({
      cashTipsDeclaredCents: 0,
      cardTipsCents: 0,
      tipsCents: 0,
      cardTipsPaidCents: 700,
      cardTipsOwedCents: 300,
    });
    expect(nov11.unassignedCardTipsCents).toBe(0);
    expect((await s.close('2026-11-11')).totals.register.cardTipsPaidCents).toBe(700);
    // Nov 10 read again after it ended gives the same figures: nothing later leaks in.
    const again = await s.tips('2026-11-10');
    expect(again.asOf).toBe('2026-11-11T11:59:59.999Z');
    expect({ ...again, generatedAt: '', asOf: '' }).toEqual({
      ...nov10,
      generatedAt: '',
      asOf: '',
    });
    // Omitting the date means today at the shop.
    expect((await s.tips()).businessDate).toBe('2026-11-11');
    await expect(s.tips('2026-11-12')).rejects.toMatchObject({ kind: 'FUTURE_DAY' });
  });

  it('refuses when the close counts a tip payout journal that has no payout allocations', async () => {
    // The database allows a CARD_TIP_PAID journal on a drawer without a CARD_TIP_PAID cash
    // movement (the payout trigger only fires on driver_cash_movements). The close counts it
    // as card tips paid; the report's allocations do not. The report must refuse, not agree
    // with itself.
    const s = await shop();
    const d = await s.driver('Ana');
    await s.deliver(d, await s.cardDelivery(1000, 250));
    await s.pay(d, 100);
    expect((await s.tips('2026-11-10')).totals.cardTipsPaidCents).toBe(100);
    const account = (kind: 'DRAWER_CASH' | 'OPENING_EQUITY') =>
      db
        .selectFrom('money_accounts')
        .select('id')
        .where('location_id', '=', s.location)
        .where('kind', '=', kind)
        .executeTakeFirstOrThrow();
    const drawer = await account('DRAWER_CASH'),
      equity = await account('OPENING_EQUITY');
    const journalId = systemIdGen.next();
    await db.transaction().execute(async (trx) => {
      await trx
        .insertInto('journal_transactions')
        .values({
          id: journalId,
          location_id: s.location,
          command_key: `orphan-payout:${journalId}`,
          command_hash: 'a'.repeat(64),
          source_type: 'CARD_TIP_PAID',
          source_id: systemIdGen.next(),
          reason: 'Synthetic payout journal without allocations',
          business_date: '2026-11-10',
          recorded_at: s.clock.now(),
          actor_id: systemIdGen.next(),
          device_id: 'synthetic',
        })
        .execute();
      await trx
        .insertInto('journal_postings')
        .values([
          {
            transaction_id: journalId,
            location_id: s.location,
            position: 1,
            account_id: drawer.id,
            delta_cents: -40,
          },
          {
            transaction_id: journalId,
            location_id: s.location,
            position: 2,
            account_id: equity.id,
            delta_cents: 40,
          },
        ])
        .execute();
    });
    expect((await s.close('2026-11-10')).totals.register.cardTipsPaidCents).toBe(140);
    await expect(s.tips('2026-11-10')).rejects.toMatchObject({ kind: 'CARD_TIPS_PAID' });
  });

  it('shows nothing for a day without tips and keeps other shops out', async () => {
    const s = await shop(),
      other = await shop();
    const d = await other.driver('Other shop driver');
    await other.deliver(d, await other.cardDelivery(1000, 250));
    expect(await s.tips('2026-11-10')).toMatchObject({
      employees: [],
      unassignedCardTipsCents: 0,
      totals: { tipsCents: 0, cardTipsOwedCents: 0 },
    });
    expect((await other.tips('2026-11-10')).totals.cardTipsOwedCents).toBe(250);
  });

  it('writes nothing when read, and a closed day stays exactly as closed', async () => {
    const f = await businessDayFixture(db);
    const order = await f.order(1500);
    await f.record(order);
    await f.complete(order.id);
    const closed = await f.close();
    const before = await counts(),
      rows = await db
        .selectFrom('business_days')
        .selectAll()
        .where('location_id', '=', f.locationId)
        .execute();
    const report = await new TipsReportStore(db).report(
      f.locationId,
      closed.businessDate,
      f.clock.now(),
    );
    expect(report.employees).toEqual([]);
    expect(await counts()).toEqual(before);
    expect(
      await db
        .selectFrom('business_days')
        .selectAll()
        .where('location_id', '=', f.locationId)
        .execute(),
    ).toEqual(rows);
    // And with tips, a payout and money owed on the day.
    const s = await shop();
    const d = await s.driver('Ana');
    await s.deliver(d, await s.cardDelivery(1000, 250));
    await s.pay(d, 100);
    const setUp = await counts();
    expect((await s.tips('2026-11-10')).totals.cardTipsOwedCents).toBe(150);
    await s.tips();
    expect(await counts()).toEqual(setUp);
  });
});
