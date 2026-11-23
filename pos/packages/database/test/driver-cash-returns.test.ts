import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sql, type Transaction } from 'kysely';
import {
  RecordTenderRequestSchema,
  type OrderEventBody,
  type OrderSnapshot,
  type RecordedTenderResult,
} from '@cassidys/contracts';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { createDb, type Db } from '../src/db';
import type { Database } from '../src/schema';
import { resetAndMigrate } from '../src/migrate';
import { MenuStore } from '../src/menu/store';
import { OrderStore } from '../src/orders/store';
import { TenderStore, type TenderContext } from '../src/accounting/tender';
import * as tenderRules from '../src/accounting/tender';
import { TenderRefundStore } from '../src/accounting/tender-refund';
import { LedgerStore } from '../src/accounting/ledger';
import { CashStore } from '../src/accounting/cash';
import { DriverShiftStore } from '../src/delivery/driver-shifts';
import { DispatchStore } from '../src/delivery/dispatch';
import { readyDriver } from './helpers/ready-driver';
import { DispatchPlanStore } from '../src/delivery/dispatch-plans';
import { DailyCloseStore } from '../src/reports/daily-close';
import { SettlementStore } from '../src/reports/settlements';
import { JournalExportStore } from '../src/reports/journal';
import { BusinessDayStore } from '../src/reports/business-day';

/**
 * Owner, 2026-11-22 (Q-83, Q-81). Counter cash for a delivery that is on no run and on no
 * planned run; and cash a driver collected, given back from the register drawer once the
 * driver is cashed out. Worked by hand (a $30.00 order, the driver hands in all of it):
 *   collected +3000 (driver), handed in +3000 (drawer), given back -3000 (register).
 *   Same day: cash received 3000, given back 3000, net 0; driver cash 3000, counter -3000.
 */
const base = testDatabaseBaseUrl();
const KM = (6371008.8 * Math.PI) / 180 / 1000;
const TOTAL = 3000;

/** TenderStore's own transaction body, to hold a payment open across a planner run. */
interface Internal {
  recordInTransaction: (
    trx: Transaction<Database>,
    locationId: string,
    request: ReturnType<typeof RecordTenderRequestSchema.parse>,
    context: TenderContext,
  ) => Promise<RecordedTenderResult>;
}

describe.skipIf(!base)('counter cash off a run, and driver cash given back', () => {
  let db: Db;
  const clock = fakeClock('2026-11-10T20:00:00Z');
  const ids = systemIdGen;
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_driver_returns'),
    });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function world() {
    clock.set('2026-11-10T20:00:00Z');
    const location = ids.next(),
      deviceId = ids.next(),
      cashier = ids.next(),
      manager = ids.next(),
      driver = ids.next(),
      printer = ids.next(),
      drawerId = ids.next();
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings)
      VALUES(${location},${location},'Synthetic','UTC','04:00','USD',${JSON.stringify({
        routeSuggestions: { shop: { latitude: 0, longitude: 0 } },
      })})`.execute(db);
    await db
      .insertInto('printers')
      .values({
        id: printer,
        location_id: location,
        name: 'Receipt',
        profile: 'escpos',
        transport: 'TCP',
        host: '192.0.2.10',
        port: 9100,
        enabled: true,
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: deviceId,
        location_id: location,
        kind: 'TERMINAL',
        name: 'Front',
        token_hash: deviceId,
        drawer_printer_id: printer,
      })
      .execute();
    for (const [id, name, role] of [
      [cashier, 'Sam', 'CASHIER'],
      [manager, 'Riley', 'MANAGER'],
      [driver, 'Dana', 'DRIVER'],
    ] as const)
      await db
        .insertInto('employees')
        .values({
          id,
          location_id: location,
          display_name: name,
          role_id: role,
          pin_hash: 'x',
          active: true,
          failed_pin_attempts: 0,
          locked_until: null,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
    const menus = new MenuStore(db, clock, ids);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    const menuId = (await menus.publish(location)).id;
    const orders = new OrderStore(db, clock, ids),
      tenders = new TenderStore(db, clock, ids),
      refunds = new TenderRefundStore(db, clock, ids),
      cash = new CashStore(db, clock, ids),
      dispatch = new DispatchStore(db, clock, ids),
      plans = new DispatchPlanStore(db, clock, ids);
    const asCashier = { employeeId: cashier, deviceId },
      asManager = { employeeId: manager, deviceId },
      asDriver = { employeeId: driver, deviceId };
    const manage = () => ({ actor: asManager, key: ids.next(), canManage: true });
    await cash.execute(
      location,
      { type: 'CREATE_DRAWER', drawerId, name: 'Register', openingCents: 0 },
      manage(),
    );
    const shiftId = ids.next();
    await new DriverShiftStore(db, clock, ids).execute(
      location,
      { type: 'OPEN', shiftId, employeeId: driver, bankCents: 0 },
      manage(),
    );
    // Q-82: a driver leaves only when clocked in and given a bank ($0 here: it moves no money).
    await readyDriver(db, { locationId: location, shiftId, employeeId: driver, clock, ids });

    /** A READY delivery 1 km north of the shop, with one priced line (the journal reads it). */
    const order = async (): Promise<OrderSnapshot> => {
      const at = clock.nowIso();
      const snapshot: OrderSnapshot = {
        id: ids.next(),
        locationId: location,
        revision: 1,
        channel: 'PHONE',
        fulfillment: { type: 'DELIVERY' },
        fulfillmentStatus: 'READY',
        paymentStatus: 'UNPAID',
        displayNumber: null,
        businessDate: '2026-11-10',
        cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        menuVersionId: menuId,
        pricedAt: at,
        submittedAt: at,
        createdBy: asCashier,
        createdAt: at,
        updatedAt: at,
        customer: null,
        delivery: {
          menuVersionId: menuId,
          checkedAt: at,
          eligibility: { status: 'OUTSIDE' },
          notices: [],
          location: {
            status: 'MATCH',
            coordinates: { latitude: 1 / KM, longitude: 0 },
            precision: 'ROOFTOP',
            provider: 'synthetic',
            lookedUpAt: at,
            freshUntil: '2027-11-14T19:00:00.000Z',
            source: 'CACHE',
            stale: false,
          },
        },
        quote: {
          ok: true,
          menuVersionId: menuId,
          lines: [
            {
              lineId: 'l1',
              itemId: 'synthetic',
              itemName: 'Synthetic item',
              variantId: 'regular',
              variantName: 'Regular',
              sizeKey: 'regular',
              quantity: 1,
              taxCategoryId: 'food',
              components: [],
              unitCents: TOTAL,
              extendedCents: TOTAL,
              discountCents: 0,
              taxableCents: TOTAL,
              toppingCount: 0,
              kitchen: { name: 'Synthetic item', modifiers: [] },
            },
          ],
          adjustments: [],
          fees: [],
          taxes: [],
          subtotalCents: TOTAL,
          discountCents: 0,
          feeCents: 0,
          taxCents: 0,
          totalCents: TOTAL,
          explanation: [],
          complimentary: [],
          suggestions: [],
          warnings: [],
        },
      };
      await orders.create({
        snapshot,
        events: [
          {
            type: 'OrderDrafted',
            channel: snapshot.channel,
            fulfillment: snapshot.fulfillment,
            cart: snapshot.cart,
          },
        ],
        actor: asCashier,
        occurredAt: clock.now(),
      });
      return snapshot;
    };
    const current = async (id: string) => {
      const o = await orders.get(id);
      if (!o) throw new Error('missing order');
      return o;
    };
    const step = async (id: string, event: OrderEventBody, patch: Partial<OrderSnapshot>) => {
      const o = await current(id);
      return orders.revise(id, o.revision, {
        snapshot: { ...o, ...patch, revision: o.revision + 1, updatedAt: clock.nowIso() },
        events: [event],
        actor: asManager,
        occurredAt: clock.now(),
      });
    };
    const cashVersion = async () =>
      (
        await db
          .selectFrom('driver_cash_states')
          .select('version')
          .where('shift_id', '=', shiftId)
          .executeTakeFirst()
      )?.version ?? 0;
    const runId = ids.next();
    const shiftVersion = async () =>
      (
        await db
          .selectFrom('driver_shifts')
          .select('version')
          .where('id', '=', shiftId)
          .executeTakeFirstOrThrow()
      ).version;
    /** Out on a run, delivered, the driver records the cash, back at the shop. */
    const collected = async (orderId: string, collect = true, amountCents = TOTAL) => {
      const runId = ids.next();
      await dispatch.execute(
        location,
        {
          type: 'DEPART',
          runId,
          shiftId,
          expectedShiftVersion: await shiftVersion(),
          stops: [{ orderId, expectedRevision: (await current(orderId)).revision }],
        },
        manage(),
      );
      await dispatch.execute(
        location,
        {
          type: 'DELIVER',
          runId,
          expectedVersion: 1,
          orderId,
          expectedRevision: (await current(orderId)).revision,
        },
        manage(),
      );
      const saved = collect
        ? await cash.execute(
            location,
            {
              type: 'CAPTURE_CASH',
              shiftId,
              expectedVersion: await cashVersion(),
              orderId,
              expectedRevision: (await current(orderId)).revision,
              amountCents,
              tenderedCents: amountCents,
            },
            { actor: asDriver, key: ids.next(), canManage: false },
          )
        : undefined;
      await dispatch.execute(location, { type: 'RETURN', runId, expectedVersion: 2 }, manage());
      return saved?.paymentId ?? '';
    };
    /** The driver hands in what they hold and is cashed out. */
    const cashOut = async (handInCents = TOTAL) => {
      if (handInCents > 0)
        await cash.execute(
          location,
          {
            type: 'HAND_IN',
            shiftId,
            expectedVersion: await cashVersion(),
            drawerId,
            amountCents: handInCents,
            reason: 'End of run',
          },
          manage(),
        );
      return cash.execute(
        location,
        {
          type: 'SETTLE',
          shiftId,
          expectedVersion: await cashVersion(),
          expectedBalanceCents: 0,
          receiptsReceived: true,
          allCashReceived: true,
        },
        manage(),
      );
    };
    const complete = (id: string) =>
      step(id, { type: 'OrderCompleted' }, { fulfillmentStatus: 'COMPLETED' });
    const cancelAfterSale = (id: string) =>
      step(
        id,
        {
          type: 'OrderCancelledAfterSale',
          reason: 'Customer complaint',
          from: 'DELIVERED',
          approvedBy: manager,
        },
        { fulfillmentStatus: 'CANCELLED' },
      );
    const payCash = async (orderId: string, key: string = ids.next()) =>
      tenders.record(
        location,
        {
          orderId,
          expectedRevision: (await current(orderId)).revision,
          tender: 'CASH',
          amountCents: TOTAL,
          tenderedCents: TOTAL,
        },
        { actor: asCashier, key, canRecord: true },
      );
    const undo = async (orderId: string, paymentId: string, reason = 'MONEY_RETURNED') =>
      tenders.undo(
        location,
        {
          paymentId,
          orderId,
          expectedRevision: (await current(orderId)).revision,
          reason,
        },
        { actor: asManager, key: ids.next(), canRecord: true, canRefund: true },
      );
    const refund = async (
      orderId: string,
      paymentId: string,
      amountCents = TOTAL,
      over: { key?: string; expectedRevision?: number } = {},
    ) =>
      refunds.refund(
        location,
        {
          paymentId,
          orderId,
          expectedRevision: over.expectedRevision ?? (await current(orderId)).revision,
          amountCents,
          reason: 'Cold pizza',
        },
        { actor: asManager, key: over.key ?? ids.next(), canRefund: true },
      );
    const close = (date: string) =>
      new DailyCloseStore(db).preview(location, date, clock.now()).then((p) => p.totals);
    const settlement = (date: string) =>
      new SettlementStore(db, clock, ids).day(location, date).then((d) => d.pos);
    const journal = (date: string) =>
      new JournalExportStore(db)
        .export(location, { from: date, to: date }, new Date('2026-11-13T05:00:00Z'))
        .then((j) => j.days.map((d) => d.entry.lines));
    const opens = () =>
      db
        .selectFrom('drawer_opens')
        .select(['reason', 'payment_id'])
        .where('location_id', '=', location)
        .orderBy('requested_at')
        .execute();
    const planStop = (orderId: string) =>
      db
        .selectFrom('delivery_plan_stops')
        .select('shift_id')
        .where('order_id', '=', orderId)
        .executeTakeFirst();
    return {
      location,
      deviceId,
      manager,
      driver,
      shiftId,
      runId,
      drawerId,
      orders,
      tenders,
      cash,
      dispatch,
      plans,
      asCashier,
      asManager,
      asDriver,
      cashVersion,
      manage,
      order,
      current,
      collected,
      cashOut,
      complete,
      cancelAfterSale,
      payCash,
      undo,
      refund,
      close,
      settlement,
      journal,
      opens,
      planStop,
    };
  }

  /** Backends of this database waiting on a row lock (the interleaving tests' gate). */
  const lockWaiters = async () =>
    Number(
      (
        await sql<{ n: string }>`SELECT count(*)::text AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`.execute(db)
      ).rows[0]?.n ?? 0,
    );
  const waitFor = async (check: () => Promise<boolean>) => {
    for (let i = 0; i < 200; i++) {
      if (await check()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting');
  };
  const settlesWithin = async <T>(work: Promise<T>, ms: number) =>
    Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      new Promise<boolean>((resolve) => {
        setTimeout(() => {
          resolve(false);
        }, ms);
      }),
    ]);
  /** Hold the shop's row lock in another transaction until `release`. */
  async function holdShopLock(location: string) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const done = db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('locations')
        .select('id')
        .where('id', '=', location)
        .forNoKeyUpdate()
        .execute();
      locked();
      await released;
    });
    await isLocked;
    return {
      release: async () => {
        release();
        await done;
      },
    };
  }

  describe('Part A: counter cash for a delivery on no run (Q-83)', () => {
    it('takes cash at the counter; the delivery goes out paid and the driver collects nothing', async () => {
      const w = await world();
      const o = await w.order();
      const paid = await w.payCash(o.id);
      expect(paid).toMatchObject({ tender: 'CASH', amountCents: TOTAL, remainingCents: 0 });
      expect(await w.current(o.id)).toMatchObject({ paymentStatus: 'PAID' });
      // Cash goes in the register: its drawer opens.
      expect(await w.opens()).toEqual([{ reason: 'CASH_PAYMENT', payment_id: paid.paymentId }]);
      // It can still be planned; the planned stop says it is paid (the phone shows no "Collect").
      await w.plans.plan(w.location);
      expect(await w.planStop(o.id)).toEqual({ shift_id: w.shiftId });
      const board = await w.plans.board(w.location);
      const stop =
        board.status === 'OK'
          ? board.runs.flatMap((r) => r.stops).find((s) => s.order.id === o.id)
          : undefined;
      expect(stop?.order).toMatchObject({ paymentStatus: 'PAID' });
      // Out and delivered: nothing to collect on the driver's cash screen.
      await w.collected(o.id, false);
      const view = await w.cash.view(w.location, w.shiftId);
      expect(view?.orders).toMatchObject([
        { orderId: o.id, dueCents: 0, collectible: false, paymentStatus: 'PAID' },
      ]);
      expect(view?.cash.projection.cashBalanceCents).toBe(0);
      // The settlement expects no cash for it.
      await w.cashOut(0);
      const settled = await w.cash.get(w.location, w.shiftId);
      expect(settled?.settlement).toMatchObject({ cashCapturedCents: 0, varianceCents: 0 });
      const totals = await w.close('2026-11-10');
      expect(totals.tenders).toMatchObject({ counterCashCents: TOTAL, driverCashCents: 0 });
      expect(totals.register.movementCents).toBe(TOTAL);
    });

    // Q-88 (owner, 2026-11-23): with automatic assignment every ready delivery is on a
    // driver's plan within seconds, so "planned" refused nearly every walk-in payment.
    it('takes cash at the counter for a delivery that is only planned; refuses it once the driver has left (Q-88)', async () => {
      const w = await world();
      const planned = await w.order();
      await w.plans.plan(w.location);
      expect(await w.planStop(planned.id)).toBeTruthy();
      await expect(w.payCash(planned.id)).resolves.toMatchObject({ tender: 'CASH' });
      expect(await w.current(planned.id)).toMatchObject({ paymentStatus: 'PAID' });
      // It stays on the driver's plan; what the driver is told to collect is read from the
      // order, which is paid.
      expect(await w.planStop(planned.id)).toBeTruthy();
      // On a run that is out: the driver collects it.
      const out = await w.order();
      await w.dispatch.execute(
        w.location,
        {
          type: 'DEPART',
          runId: w.runId,
          shiftId: w.shiftId,
          expectedShiftVersion: 1,
          stops: [{ orderId: out.id, expectedRevision: 1 }],
        },
        w.manage(),
      );
      await expect(w.payCash(out.id)).rejects.toMatchObject({ kind: 'DRIVER_COLLECTS' });
      expect(await w.current(out.id)).toMatchObject({ paymentStatus: 'UNPAID' });
    });

    it('the database refuses counter cash on a delivery whose run is out when the payment commits', async () => {
      const w = await world();
      const o = await w.order();
      const request = RecordTenderRequestSchema.parse({
        orderId: o.id,
        expectedRevision: 1,
        tender: 'CASH',
        amountCents: TOTAL,
        tenderedCents: TOTAL,
      });
      await expect(
        db.transaction().execute(async (trx) => {
          await (w.tenders as unknown as Internal).recordInTransaction(trx, w.location, request, {
            actor: w.asCashier,
            key: systemIdGen.next(),
            canRecord: true,
          });
          // Code that forgot the rule: the order leaves on a run in the same transaction.
          await trx
            .insertInto('delivery_runs')
            .values({
              id: w.runId,
              location_id: w.location,
              shift_id: w.shiftId,
              employee_id: w.driver,
              version: 1,
              status: 'DEPARTED',
              departed_at: clock.now(),
              returned_at: null,
            })
            .execute();
          await trx
            .insertInto('delivery_run_stops')
            .values({
              location_id: w.location,
              run_id: w.runId,
              order_id: o.id,
              position: 1,
              delivered_at: null,
              active: true,
            })
            .execute();
        }),
      ).rejects.toThrow(/matching payment event/);
      expect(await w.current(o.id)).toMatchObject({ paymentStatus: 'UNPAID' });
    });

    it('planner first: a payment waiting on the planner is taken once the order is planned (Q-88)', async () => {
      const w = await world();
      const o = await w.order();
      // The planner takes the order's row (key share), then waits for the shop's row.
      const shop = await holdShopLock(w.location);
      const planning = w.plans.plan(w.location);
      await waitFor(async () => (await lockWaiters()) >= 1);
      // The payment locks the order row first: it waits behind the planner.
      const paying = w.payCash(o.id);
      await waitFor(async () => (await lockWaiters()) >= 2);
      expect(await settlesWithin(paying, 300)).toBe(false);
      await shop.release();
      await planning;
      expect(await w.planStop(o.id)).toBeTruthy();
      await expect(paying).resolves.toMatchObject({ tender: 'CASH' });
      expect(await w.current(o.id)).toMatchObject({ paymentStatus: 'PAID' });
      expect(await w.planStop(o.id)).toBeTruthy();
      // The driver then takes it out and delivers it with nothing to collect: the money is
      // in the register, not in the driver's hand-in, and the books agree to the cent.
      await w.collected(o.id, false);
      // The same money cannot be taken twice: a driver who tries to record cash for it all
      // the same (a phone that had not caught up) is refused, and owes nothing for it.
      await expect(
        w.cash.execute(
          w.location,
          {
            type: 'CAPTURE_CASH',
            shiftId: w.shiftId,
            expectedVersion: await w.cashVersion(),
            orderId: o.id,
            expectedRevision: (await w.current(o.id)).revision,
            amountCents: TOTAL,
            tenderedCents: TOTAL,
          },
          { actor: w.asDriver, key: systemIdGen.next(), canManage: false },
        ),
      ).rejects.toMatchObject({ kind: 'ORDER_UNAVAILABLE' });
      const view = await w.cash.view(w.location, w.shiftId);
      expect(view?.orders).toMatchObject([{ orderId: o.id, dueCents: 0, collectible: false }]);
      expect(view?.cash.projection.cashBalanceCents).toBe(0);
      await w.cashOut(0);
      const settled = await w.cash.get(w.location, w.shiftId);
      expect(settled?.settlement).toMatchObject({ cashCapturedCents: 0, varianceCents: 0 });
      const totals = await w.close('2026-11-10');
      expect(totals.tenders).toMatchObject({ counterCashCents: TOTAL, driverCashCents: 0 });
      expect(totals.register.movementCents).toBe(TOTAL);
    });

    it('departure first: a payment waiting on the departure sees the run and is refused (Q-88)', async () => {
      const w = await world();
      const o = await w.order();
      // The departure takes the order's row, then waits for the shop's row.
      const shop = await holdShopLock(w.location);
      const leaving = w.dispatch.execute(
        w.location,
        {
          type: 'DEPART',
          runId: w.runId,
          shiftId: w.shiftId,
          expectedShiftVersion: 1,
          stops: [{ orderId: o.id, expectedRevision: 1 }],
        },
        w.manage(),
      );
      await waitFor(async () => (await lockWaiters()) >= 1);
      const paying = w.payCash(o.id);
      await waitFor(async () => (await lockWaiters()) >= 2);
      expect(await settlesWithin(paying, 300)).toBe(false);
      await shop.release();
      await leaving;
      // The departure changed the order (it is out for delivery), so the payment made
      // against the order as it was is refused as stale...
      await expect(paying).rejects.toMatchObject({ kind: 'CONFLICT' });
      expect(await w.current(o.id)).toMatchObject({ paymentStatus: 'UNPAID' });
      // ...and asked again against the order as it is now, it is refused by the rule itself.
      await expect(w.payCash(o.id)).rejects.toMatchObject({ kind: 'DRIVER_COLLECTS' });
      expect(await w.current(o.id)).toMatchObject({ paymentStatus: 'UNPAID' });
    });

    it('payment first: the planner waits, then plans a paid order with nothing to collect', async () => {
      const w = await world();
      const o = await w.order();
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let recorded!: () => void;
      const isRecorded = new Promise<void>((resolve) => (recorded = resolve));
      const paying = db.transaction().execute(async (trx) => {
        const r = await (w.tenders as unknown as Internal).recordInTransaction(
          trx,
          w.location,
          RecordTenderRequestSchema.parse({
            orderId: o.id,
            expectedRevision: 1,
            tender: 'CASH',
            amountCents: TOTAL,
            tenderedCents: TOTAL,
          }),
          { actor: w.asCashier, key: systemIdGen.next(), canRecord: true },
        );
        recorded();
        await released;
        return r;
      });
      await isRecorded;
      const planning = w.plans.plan(w.location);
      await waitFor(async () => (await lockWaiters()) >= 1);
      expect(await settlesWithin(planning, 300)).toBe(false);
      release();
      await paying;
      await planning;
      expect(await w.current(o.id)).toMatchObject({ paymentStatus: 'PAID' });
      expect(await w.planStop(o.id)).toBeTruthy();
      await w.collected(o.id, false);
      const view = await w.cash.view(w.location, w.shiftId);
      expect(view?.orders).toMatchObject([{ orderId: o.id, dueCents: 0, collectible: false }]);
    });

    it('the payment list says whether the counter may take cash, by the payment`s own check', async () => {
      const w = await world();
      const free = await w.order();
      // On no run and no plan: yes, and the payment agrees.
      expect(await w.tenders.forOrder(w.location, free.id)).toMatchObject({
        counterCashAllowed: true,
      });
      // Planned for a driver who has not left: still yes (Q-88), and the payment agrees.
      await w.plans.plan(w.location);
      expect(await w.planStop(free.id)).toBeTruthy();
      expect(await w.tenders.forOrder(w.location, free.id)).toMatchObject({
        counterCashAllowed: true,
      });
      await expect(w.payCash(free.id)).resolves.toMatchObject({ tender: 'CASH' });
      // On a run that is out: no.
      const out = await w.order();
      expect(await w.tenders.forOrder(w.location, out.id)).toMatchObject({
        counterCashAllowed: true,
      });
      await w.dispatch.execute(
        w.location,
        {
          type: 'DEPART',
          runId: w.runId,
          shiftId: w.shiftId,
          expectedShiftVersion: 1,
          stops: [{ orderId: out.id, expectedRevision: 1 }],
        },
        w.manage(),
      );
      expect(await w.tenders.forOrder(w.location, out.id)).toMatchObject({
        counterCashAllowed: false,
      });
      await expect(w.payCash(out.id)).rejects.toMatchObject({ kind: 'DRIVER_COLLECTS' });
    });
  });

  describe('Part B: cash a driver collected, given back from the drawer (Q-81)', () => {
    // Q-89 (owner, 2026-11-23): money back while the driver still holds the cash comes off
    // what the driver hands in. Before, the answer was "cash the driver out first".
    it('before the driver is cashed out: a refund comes off what the driver hands in, and everything ties (Q-89)', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.complete(o.id);
      expect((await w.tenders.forOrder(w.location, o.id))?.payments).toMatchObject([
        {
          paymentId,
          tender: 'DRIVER_CASH',
          canUndo: false,
          canRefund: true,
          refundFromDriver: true,
          driverNotCashedOut: true,
        },
      ]);
      expect((await w.cash.view(w.location, w.shiftId))?.cash.projection.cashBalanceCents).toBe(
        TOTAL,
      );
      const refunded = await w.refund(o.id, paymentId, 1000);
      expect(refunded).toMatchObject({
        tender: 'CASH',
        amountCents: 1000,
        remainingCents: TOTAL - 1000,
      });
      expect(await w.current(o.id)).toMatchObject({
        fulfillmentStatus: 'COMPLETED',
        paymentStatus: 'PARTIALLY_REFUNDED',
      });
      // The money is in the driver's hand, not in the register: no drawer opens.
      expect(await w.opens()).toEqual([]);
      // The driver owes exactly that much less.
      const view = await w.cash.view(w.location, w.shiftId);
      expect(view?.cash.projection.cashBalanceCents).toBe(TOTAL - 1000);
      // Handing in the full collection would now be an overage; what is left settles to zero.
      await w.cashOut(TOTAL - 1000);
      const settled = await w.cash.get(w.location, w.shiftId);
      expect(settled?.settlement).toMatchObject({
        cashCapturedCents: TOTAL,
        cashReturnedCents: 1000,
        cashHandedInCents: TOTAL - 1000,
        varianceCents: 0,
        varianceReason: null,
      });
      // The close: cash received, given back and kept; all of it the driver's, none the counter's.
      const totals = await w.close('2026-11-10');
      expect(totals.tenders.cash).toMatchObject({
        receivedCents: TOTAL,
        refundedCents: 1000,
        netCents: TOTAL - 1000,
      });
      expect(totals.tenders).toMatchObject({
        driverCashCents: TOTAL - 1000,
        counterCashCents: 0,
      });
      // The register only ever saw what was handed in.
      expect(totals.register).toMatchObject({
        movementCents: TOTAL - 1000,
        handedInCents: TOTAL - 1000,
      });
      expect(totals.sales).toMatchObject({ orders: 1, totalCents: TOTAL });
      // The bookkeeper's journal for the day: the sale, what was given back, and the cash
      // that was kept. Debits equal credits.
      expect(await w.journal('2026-11-10')).toEqual([
        [
          {
            account: 'CASH',
            debitCents: TOTAL - 1000,
            creditCents: 0,
            memo: '1 cash payment, 1 driver hand-in, 1 recorded refund',
          },
          { account: 'REFUNDS', debitCents: 1000, creditCents: 0, memo: '1 order' },
          {
            account: 'SALES',
            taxCategoryId: 'food',
            debitCents: 0,
            creditCents: TOTAL,
            memo: '1 order',
          },
        ],
      ]);
      // Once cashed out, the rest of that payment is in the drawer: a further refund is a
      // register refund, as before, and its drawer opens.
      const later = await w.refund(o.id, paymentId, 500);
      expect(later).toMatchObject({ amountCents: 500, remainingCents: TOTAL - 1500 });
      expect(await w.opens()).toEqual([{ reason: 'CASH_RETURNED', payment_id: paymentId }]);
      const after = await w.close('2026-11-10');
      expect(after.tenders).toMatchObject({
        driverCashCents: TOTAL - 1000,
        counterCashCents: -500,
      });
      expect(after.register.movementCents).toBe(TOTAL - 1500);
      // The driver's settled figures did not move.
      expect((await w.cash.get(w.location, w.shiftId))?.settlement).toMatchObject({
        cashReturnedCents: 1000,
        varianceCents: 0,
      });
    });

    it('a refund off the driver is held to what that payment brought in, and a stale settlement is refused (Q-89)', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.complete(o.id);
      await expect(w.refund(o.id, paymentId, TOTAL + 1)).rejects.toMatchObject({
        kind: 'AMOUNT_EXCEEDED',
      });
      const versionBefore = await w.cashVersion();
      await w.refund(o.id, paymentId, TOTAL - 100);
      await expect(w.refund(o.id, paymentId, 101)).rejects.toMatchObject({
        kind: 'AMOUNT_EXCEEDED',
      });
      expect((await w.cash.view(w.location, w.shiftId))?.cash.projection.cashBalanceCents).toBe(
        100,
      );
      // A hand-in or settlement worked out on the cash page as it was before the money was
      // given back is refused as stale: the page has to be read again.
      expect(await w.cashVersion()).toBe(versionBefore + 1);
      await expect(
        w.cash.execute(
          w.location,
          {
            type: 'HAND_IN',
            shiftId: w.shiftId,
            expectedVersion: versionBefore,
            drawerId: w.drawerId,
            amountCents: TOTAL,
            reason: 'End of run',
          },
          w.manage(),
        ),
      ).rejects.toMatchObject({ kind: 'CONFLICT' });
      expect((await w.cash.get(w.location, w.shiftId))?.settlement ?? null).toBeNull();
      // The whole of what is left: the payment is refunded in full and the driver owes nothing.
      await w.refund(o.id, paymentId, 100);
      expect(await w.current(o.id)).toMatchObject({ paymentStatus: 'REFUNDED' });
      expect((await w.cash.view(w.location, w.shiftId))?.cash.projection.cashBalanceCents).toBe(0);
    });

    it('paid part at the counter and part to a driver: each part goes back from where its money is (Q-89)', async () => {
      const w = await world();
      const o = await w.order();
      const card = await w.tenders.record(
        w.location,
        {
          orderId: o.id,
          expectedRevision: 1,
          tender: 'CREDIT',
          amountCents: 1000,
          dueCents: TOTAL,
        },
        { actor: w.asCashier, key: systemIdGen.next(), canRecord: true },
      );
      const cashId = await w.collected(o.id, true, TOTAL - 1000);
      await w.complete(o.id);
      const list = await w.tenders.forOrder(w.location, o.id);
      expect(list?.payments.find((p) => p.paymentId === card.paymentId)).toMatchObject({
        tender: 'CREDIT',
        canRefund: false,
      });
      expect(list?.payments.find((p) => p.paymentId === cashId)).toMatchObject({
        tender: 'DRIVER_CASH',
        canRefund: true,
        refundFromDriver: true,
      });
      // The counter's part is a register refund: it still waits for the driver's cash-out.
      await expect(w.refund(o.id, card.paymentId, 500)).rejects.toMatchObject({
        kind: 'DRIVER_NOT_SETTLED',
      });
      // The driver's part comes off the driver.
      await expect(w.refund(o.id, cashId, 700)).resolves.toMatchObject({
        tender: 'CASH',
        remainingCents: TOTAL - 1000 - 700,
      });
      expect((await w.cash.view(w.location, w.shiftId))?.cash.projection.cashBalanceCents).toBe(
        TOTAL - 1000 - 700,
      );
      await w.cashOut(TOTAL - 1000 - 700);
      // Cashed out: the counter's part can go back now, on the card terminal.
      await expect(w.refund(o.id, card.paymentId, 500)).resolves.toMatchObject({
        tender: 'CREDIT',
        remainingCents: 500,
      });
      expect(await w.opens()).toEqual([]);
    });

    it('said twice under one key it is one refund: one entry, one step of the cash page, and the page is told to read again (Q-89)', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.complete(o.id);
      const told = async () =>
        (
          await db
            .selectFrom('outbox_events')
            .select('id')
            .where('location_id', '=', w.location)
            .where('event_type', '=', 'cash.changed')
            .execute()
        ).length;
      const before = { version: await w.cashVersion(), told: await told() };
      const expectedRevision = (await w.current(o.id)).revision;
      const first = await w.refund(o.id, paymentId, 1000, { key: 'one-press', expectedRevision });
      // The driver's phone and the cash page are told the cash changed.
      expect(await told()).toBe(before.told + 1);
      expect(await w.cashVersion()).toBe(before.version + 1);
      // The same press again (its answer was lost): the saved answer, and nothing more.
      const again = await w.refund(o.id, paymentId, 1000, { key: 'one-press', expectedRevision });
      expect(again).toEqual(first);
      expect(await w.cashVersion()).toBe(before.version + 1);
      expect(await told()).toBe(before.told + 1);
      expect((await w.cash.view(w.location, w.shiftId))?.returnedCents).toBe(1000);
      expect((await w.cash.view(w.location, w.shiftId))?.cash.projection.cashBalanceCents).toBe(
        TOTAL - 1000,
      );
    });

    it('the database refuses a register refund of cash the driver still holds, whatever the store believes (Q-89)', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.complete(o.id);
      // Store code that is wrong about the cash-out: it writes a register refund (from
      // REGISTER_CASH, no entry on the driver's page, no shift on its command).
      const believed = vi.spyOn(tenderRules, 'shiftSettled').mockResolvedValue(true);
      try {
        await expect(w.refund(o.id, paymentId, 1000)).rejects.toThrow(
          /A refund needs its matching money command/,
        );
      } finally {
        believed.mockRestore();
      }
      expect(await w.current(o.id)).toMatchObject({ paymentStatus: 'PAID' });
      expect(await w.opens()).toEqual([]);
      expect((await w.cash.view(w.location, w.shiftId))?.cash.projection.cashBalanceCents).toBe(
        TOTAL,
      );
    });

    it('the database refuses a refund off the driver whose journal takes the money from the register (Q-89)', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.complete(o.id);
      // Store code that posts to the wrong account: everything else of a refund off the
      // driver is there (the shift on its command, the entry on the cash page).
      // The real method, called below with the store's own `this`.
      // eslint-disable-next-line @typescript-eslint/unbound-method
      const post = LedgerStore.prototype.postInTransaction;
      const wrong = vi
        .spyOn(LedgerStore.prototype, 'postInTransaction')
        .mockImplementation(function (this: LedgerStore, trx, locationId, input, context) {
          return post.call(
            this,
            trx,
            locationId,
            input.sourceType === 'TENDER_REFUNDED'
              ? {
                  ...input,
                  postings: input.postings.map((posting) =>
                    posting.account.kind === 'DRIVER_CASH'
                      ? { ...posting, account: { kind: 'REGISTER_CASH' as const } }
                      : posting,
                  ),
                }
              : input,
            context,
          );
        });
      try {
        await expect(w.refund(o.id, paymentId, 1000)).rejects.toThrow(
          /A refund must return equal cents from the effective tender/,
        );
      } finally {
        wrong.mockRestore();
      }
      expect(await w.current(o.id)).toMatchObject({ paymentStatus: 'PAID' });
      expect((await w.cash.view(w.location, w.shiftId))?.cash.projection.cashBalanceCents).toBe(
        TOTAL,
      );
    });

    it('the database refuses a refund off the driver that leaves no entry on the driver`s cash page (Q-89)', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.complete(o.id);
      // Store code that forgets the cash page: the journal already took the money from the
      // driver's cash, so the driver would be asked to hand in what was given back.
      const forgot = vi
        .spyOn(
          TenderRefundStore.prototype as unknown as { cashReturned: () => Promise<void> },
          'cashReturned',
        )
        .mockResolvedValue(undefined);
      try {
        await expect(w.refund(o.id, paymentId, 1000)).rejects.toThrow(
          /A refund off the driver needs its matching cash entry/,
        );
        expect(forgot).toHaveBeenCalledTimes(1);
      } finally {
        forgot.mockRestore();
      }
      expect(await w.current(o.id)).toMatchObject({ paymentStatus: 'PAID' });
      expect((await w.cash.view(w.location, w.shiftId))?.cash.projection.cashBalanceCents).toBe(
        TOTAL,
      );
    });

    it('the database refuses an entry on the cash page that is not the refund`s own amount (Q-89)', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.complete(o.id);
      type Write = (trx: unknown, input: { amountCents: number }) => Promise<void>;
      const store = TenderRefundStore.prototype as unknown as { cashReturned: Write };
      const write = store.cashReturned;
      // Store code that takes a cent more off the driver than it gives the customer.
      const wrong = vi.spyOn(store, 'cashReturned').mockImplementation(function (
        this: unknown,
        trx,
        input,
      ) {
        return write.call(this, trx, { ...input, amountCents: input.amountCents + 1 });
      });
      try {
        await expect(w.refund(o.id, paymentId, 1000)).rejects.toThrow(
          /belongs to its refund|needs its matching cash entry/,
        );
      } finally {
        wrong.mockRestore();
      }
      expect(await w.current(o.id)).toMatchObject({ paymentStatus: 'PAID' });
      expect((await w.cash.view(w.location, w.shiftId))?.cash.projection.cashBalanceCents).toBe(
        TOTAL,
      );
    });

    it('the database refuses a refund off the driver of cash that driver has handed in (Q-89)', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.cashOut();
      await w.complete(o.id);
      // Store code that is wrong the other way: it writes an entry on a settled cash page.
      const believed = vi.spyOn(tenderRules, 'shiftSettled').mockResolvedValue(false);
      try {
        await expect(w.refund(o.id, paymentId, 1000)).rejects.toThrow(
          /Settled cash history cannot receive new movements/,
        );
      } finally {
        believed.mockRestore();
      }
      expect(await w.current(o.id)).toMatchObject({ paymentStatus: 'PAID' });
      const settled = await w.cash.get(w.location, w.shiftId);
      expect(settled?.settlement).toMatchObject({ cashCapturedCents: TOTAL, varianceCents: 0 });
      expect(settled?.settlement?.cashReturnedCents).toBeUndefined();
      // Told the truth, the same refund is a register refund and its drawer opens.
      await expect(w.refund(o.id, paymentId, 1000)).resolves.toMatchObject({ amountCents: 1000 });
      expect(await w.opens()).toEqual([{ reason: 'CASH_RETURNED', payment_id: paymentId }]);
    });

    it('the database refuses a cash-returned entry that has no refund behind it (Q-89)', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.complete(o.id);
      const commandId = systemIdGen.next(),
        journalId = (
          await db
            .selectFrom('payments')
            .select('journal_id')
            .where('id', '=', paymentId)
            .executeTakeFirstOrThrow()
        ).journal_id;
      // Written by hand, as code that forgot the rule would: a command for the shift and an
      // entry that lowers what the driver owes, with no refund of any payment.
      await expect(
        db.transaction().execute(async (trx) => {
          await trx
            .insertInto('money_commands')
            .values({
              id: commandId,
              location_id: w.location,
              shift_id: w.shiftId,
              command_key: `forged:${commandId}`,
              command_hash: 'a'.repeat(64),
              type: 'REFUND_TENDER',
              request: JSON.stringify({ type: 'REFUND_TENDER' }),
              result: JSON.stringify({}),
              actor_id: w.manager,
              device_id: w.deviceId,
              recorded_at: clock.now(),
            })
            .execute();
          await trx
            .insertInto('driver_cash_movements')
            .values({
              id: systemIdGen.next(),
              location_id: w.location,
              shift_id: w.shiftId,
              driver_id: w.driver,
              command_id: commandId,
              payload: JSON.stringify({
                type: 'CASH_RETURNED',
                paymentId,
                orderId: o.id,
                amountCents: 1000,
              }),
              journal_id: journalId,
              payment_id: null,
              drawer_id: null,
              recorded_at: clock.now(),
            })
            .execute();
        }),
      ).rejects.toThrow(/belongs to its refund/);
      // Nothing changed: the driver still owes all of it.
      expect((await w.cash.view(w.location, w.shiftId))?.cash.projection.cashBalanceCents).toBe(
        TOTAL,
      );
    });

    it('before the driver is cashed out an undo is still refused, and so is cancelling after the sale', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      expect((await w.tenders.forOrder(w.location, o.id))?.payments).toMatchObject([
        { paymentId, tender: 'DRIVER_CASH', canUndo: false, driverNotCashedOut: true },
      ]);
      await expect(w.tenders.cancelAfterSaleRefusal(w.location, o.id, '2026-11-10')).resolves.toBe(
        'DRIVER_CASH',
      );
    });

    it('settled, refunded the same day: the close, the settlement guard and the journal tie', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.cashOut();
      await w.complete(o.id);
      expect((await w.tenders.forOrder(w.location, o.id))?.payments).toMatchObject([
        { paymentId, tender: 'DRIVER_CASH', canUndo: false, canRefund: true },
      ]);
      const refunded = await w.refund(o.id, paymentId);
      expect(refunded).toMatchObject({ tender: 'CASH', amountCents: TOTAL, remainingCents: 0 });
      expect(await w.current(o.id)).toMatchObject({
        fulfillmentStatus: 'COMPLETED',
        paymentStatus: 'REFUNDED',
      });
      // The money comes out of the register: its drawer opens.
      expect(await w.opens()).toEqual([{ reason: 'CASH_RETURNED', payment_id: paymentId }]);
      const totals = await w.close('2026-11-10');
      expect(totals.tenders.cash).toMatchObject({
        receivedCents: TOTAL,
        refundedCents: TOTAL,
        netCents: 0,
      });
      expect(totals.tenders).toMatchObject({ driverCashCents: TOTAL, counterCashCents: -TOTAL });
      expect(totals.register).toMatchObject({ movementCents: 0, handedInCents: TOTAL });
      expect(totals.sales).toMatchObject({ orders: 1, totalCents: TOTAL });
      // The Credit guard does not throw: no Credit moved.
      expect(await w.settlement('2026-11-10')).toEqual({
        salesCount: 0,
        salesCents: 0,
        refundsCount: 0,
        refundsCents: 0,
      });
      // Journal: the sale and its refund; the cash nets to nothing.
      expect(await w.journal('2026-11-10')).toEqual([
        [
          { account: 'REFUNDS', debitCents: TOTAL, creditCents: 0, memo: '1 order' },
          {
            account: 'SALES',
            taxCategoryId: 'food',
            debitCents: 0,
            creditCents: TOTAL,
            memo: '1 order',
          },
        ],
      ]);
    });

    it('settled, refunded the next business day after the payment`s day closed', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.cashOut();
      await w.complete(o.id);
      const days = new BusinessDayStore(db, clock, systemIdGen);
      const review = await days.review(w.location, '2026-11-10');
      expect(review.readiness.ready).toBe(true);
      const closed = await days.close(
        w.location,
        { businessDate: '2026-11-10', reviewToken: review.reviewToken },
        { actor: w.asManager, key: systemIdGen.next(), canClose: true },
      );
      clock.set('2026-11-11T20:00:00Z');
      await w.refund(o.id, paymentId, 1200);
      // The closed day stays as it was closed.
      expect((await days.review(w.location, '2026-11-10')).report).toEqual(closed.report);
      const day1 = await w.close('2026-11-10');
      expect(day1.tenders.cash).toMatchObject({ receivedCents: TOTAL, netCents: TOTAL });
      expect(day1.tenders).toMatchObject({ driverCashCents: TOTAL, counterCashCents: 0 });
      // Today: 1200 given back from the register.
      const day2 = await w.close('2026-11-11');
      expect(day2.tenders.cash).toMatchObject({
        receivedCents: 0,
        refundedCents: 1200,
        netCents: -1200,
      });
      expect(day2.tenders).toMatchObject({ driverCashCents: 0, counterCashCents: -1200 });
      expect(day2.register.movementCents).toBe(-1200);
      expect(day2.sales.orders).toBe(0);
      expect(day2.earlierOrderChanges.orders).toBe(0);
      expect(await w.settlement('2026-11-11')).toMatchObject({ salesCents: 0, refundsCents: 0 });
      expect(await w.journal('2026-11-10')).toEqual([
        [
          {
            account: 'CASH',
            debitCents: TOTAL,
            creditCents: 0,
            memo: '1 cash payment, 1 driver hand-in',
          },
          {
            account: 'SALES',
            taxCategoryId: 'food',
            debitCents: 0,
            creditCents: TOTAL,
            memo: '1 order',
          },
        ],
      ]);
      expect(await w.journal('2026-11-11')).toEqual([
        [
          { account: 'CASH', debitCents: 0, creditCents: 1200, memo: '1 recorded refund' },
          { account: 'REFUNDS', debitCents: 1200, creditCents: 0, memo: '1 order' },
        ],
      ]);
      // What is left can still be refunded.
      expect((await w.tenders.forOrder(w.location, o.id))?.payments).toMatchObject([
        { refundedCents: 1200, canRefund: true },
      ]);
    });

    it('settled, cancelled after the sale: the undo gives it back from the drawer and the day can close', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      // Not cashed out yet: the cancel is refused (the undo after it could not be recorded).
      expect(await w.tenders.cancelAfterSaleRefusal(w.location, o.id, '2026-11-10')).toBe(
        'DRIVER_CASH',
      );
      await expect(w.undo(o.id, paymentId)).rejects.toMatchObject({ kind: 'DRIVER_NOT_SETTLED' });
      await w.cashOut();
      expect(await w.tenders.cancelAfterSaleRefusal(w.location, o.id, '2026-11-10')).toBeNull();
      await w.cancelAfterSale(o.id);
      expect((await w.tenders.forOrder(w.location, o.id))?.payments).toMatchObject([
        { paymentId, tender: 'DRIVER_CASH', canUndo: true, canRefund: false },
      ]);
      // Only money given back: a "wrong button" would take cash out of the books that the
      // driver already handed in.
      await expect(w.undo(o.id, paymentId, 'WRONG_BUTTON')).rejects.toMatchObject({
        kind: 'DRIVER_CASH_RETURN_ONLY',
      });
      const undone = await w.undo(o.id, paymentId);
      expect(undone).toMatchObject({ tender: 'CASH', amountCents: TOTAL });
      expect(await w.current(o.id)).toMatchObject({
        fulfillmentStatus: 'CANCELLED',
        paymentStatus: 'UNPAID',
      });
      expect(await w.opens()).toEqual([{ reason: 'CASH_RETURNED', payment_id: undone.reversalId }]);
      const reversal = await db
        .selectFrom('payments')
        .select(['shift_id', 'tender_type', 'amount_cents'])
        .where('id', '=', undone.reversalId)
        .executeTakeFirstOrThrow();
      expect(reversal).toEqual({ shift_id: null, tender_type: 'CASH', amount_cents: -TOTAL });
      const totals = await w.close('2026-11-10');
      expect(totals.tenders.cash).toMatchObject({
        receivedCents: TOTAL,
        refundedCents: TOTAL,
        netCents: 0,
      });
      expect(totals.tenders).toMatchObject({ driverCashCents: TOTAL, counterCashCents: -TOTAL });
      expect(totals.register).toMatchObject({ movementCents: 0, handedInCents: TOTAL });
      expect(totals.sales).toMatchObject({ orders: 0, voidedOrders: 1, voidedCents: TOTAL });
      expect(await w.settlement('2026-11-10')).toMatchObject({ salesCents: 0, refundsCents: 0 });
      // Sold and given back on one day: nothing for the bookkeeper.
      expect(await w.journal('2026-11-10')).toEqual([]);
      const review = await new BusinessDayStore(db, clock, systemIdGen).review(
        w.location,
        '2026-11-10',
      );
      expect(review.readiness.ready).toBe(true);
    });

    it('settled but not cancelled: an undo is refused; the order is completed and refunded instead', async () => {
      const w = await world();
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.cashOut();
      await expect(w.undo(o.id, paymentId)).rejects.toMatchObject({
        kind: 'DRIVER_CASH_RETURN_ONLY',
      });
      expect((await w.tenders.forOrder(w.location, o.id))?.payments).toMatchObject([
        { canUndo: false, canRefund: false },
      ]);
      await w.complete(o.id);
      await expect(w.refund(o.id, paymentId, 500)).resolves.toMatchObject({ amountCents: 500 });
    });

    it('the payment list offers only the undo reasons the hub takes, and says when the driver must be cashed out first', async () => {
      const w = await world();
      // Counter cash on a delivery on no run: every reason, as for any counter payment.
      const counter = await w.order();
      await w.payCash(counter.id);
      expect((await w.tenders.forOrder(w.location, counter.id))?.payments).toMatchObject([
        {
          tender: 'CASH',
          canUndo: true,
          undoReasons: ['WRONG_BUTTON', 'NOT_PAID', 'MONEY_RETURNED'],
        },
      ]);
      expect(
        (await w.tenders.forOrder(w.location, counter.id))?.payments[0]?.driverNotCashedOut,
      ).not.toBe(true);
      // Driver cash, the driver not cashed out: no undo yet, and the list says why; a refund
      // is offered and said to come off the driver's hand-in (Q-89).
      const o = await w.order();
      const paymentId = await w.collected(o.id);
      await w.complete(o.id);
      expect((await w.tenders.forOrder(w.location, o.id))?.payments).toMatchObject([
        {
          paymentId,
          canUndo: false,
          canRefund: true,
          refundFromDriver: true,
          undoReasons: [],
          driverNotCashedOut: true,
        },
      ]);
      // Cashed out, cancelled after the sale: only money given back.
      const c = await w.order();
      const cashId = await w.collected(c.id);
      await w.cashOut(TOTAL * 2);
      const settledList = await w.tenders.forOrder(w.location, o.id);
      expect(settledList?.payments).toMatchObject([
        { paymentId, driverNotCashedOut: false, canRefund: true, undoReasons: [] },
      ]);
      // From the drawer now: the list no longer says "off the driver".
      expect(settledList?.payments[0]?.refundFromDriver).toBeUndefined();
      await w.cancelAfterSale(c.id);
      expect((await w.tenders.forOrder(w.location, c.id))?.payments).toMatchObject([
        {
          paymentId: cashId,
          canUndo: true,
          undoReasons: ['MONEY_RETURNED'],
          driverNotCashedOut: false,
        },
      ]);
      // What the list offers is what the hub takes.
      await expect(w.undo(c.id, cashId, 'NOT_PAID')).rejects.toMatchObject({
        kind: 'DRIVER_CASH_RETURN_ONLY',
      });
      await expect(w.undo(c.id, cashId, 'MONEY_RETURNED')).resolves.toMatchObject({
        amountCents: TOTAL,
      });
    });
  });
});
