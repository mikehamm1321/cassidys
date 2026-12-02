import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { CashCommandSchema, type CashCommand, type OrderSnapshot } from '@cassidys/contracts';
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
import { TenderStore } from '../src/accounting/tender';
import { DailyCloseStore } from '../src/reports/daily-close';
import { clockInDriver, issueDriverBank } from './helpers/ready-driver';

/**
 * Owner, 2026-11-25 (note 6, D-6): every driver starts with the same bank, nothing is issued
 * for it, and the manager ends the driver's cash with one press: total deliveries, minus what
 * was paid by card, is the cash the driver owes.
 */
const base = testDatabaseBaseUrl();
const ids = systemIdGen;
describe.skipIf(!base)('driver cash-out (one press)', () => {
  let db: Db, menuId: string;
  let cash: CashStore, orders: OrderStore, shifts: DriverShiftStore, dispatch: DispatchStore;
  let tenders: TenderStore;
  const location = ids.next();
  const actor = { employeeId: ids.next(), deviceId: ids.next() },
    clock = fakeClock('2026-11-25T20:00:00Z');
  const manager = () => ({ actor, key: ids.next(), canManage: true });
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_cash_out'),
    });
    await resetAndMigrate(db);
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
      db,
    );
    const menus = new MenuStore(db, clock, ids);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menus.publish(location)).id;
    cash = new CashStore(db, clock, ids);
    orders = new OrderStore(db, clock, ids);
    shifts = new DriverShiftStore(db, clock, ids);
    dispatch = new DispatchStore(db, clock, ids);
    tenders = new TenderStore(db, clock, ids);
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function driver() {
    const employeeId = ids.next(),
      shiftId = ids.next();
    await db
      .insertInto('employees')
      .values({
        id: employeeId,
        location_id: location,
        display_name: 'Synthetic driver',
        role_id: 'DRIVER',
        active: true,
        pin_hash: 'test-only',
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    await shifts.execute(
      location,
      { type: 'OPEN', shiftId, employeeId, bankCents: 2000 },
      manager(),
    );
    await clockInDriver(db, { locationId: location, employeeId, clock });
    return { employeeId, shiftId };
  }
  async function delivery(totalCents: number): Promise<OrderSnapshot> {
    const at = clock.now().toISOString();
    const snapshot: OrderSnapshot = {
      id: ids.next(),
      locationId: location,
      revision: 1,
      channel: 'PHONE',
      fulfillment: { type: 'DELIVERY' },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: '2026-11-25',
      cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
      menuVersionId: menuId,
      pricedAt: at,
      submittedAt: at,
      createdBy: actor,
      createdAt: at,
      updatedAt: at,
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
      events: [
        {
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
      actor,
      occurredAt: clock.now(),
    });
    return snapshot;
  }
  /** Paid by card on the shop's own terminal, at the counter, before the driver leaves. */
  async function paidByCard(order: OrderSnapshot) {
    await tenders.record(
      location,
      {
        orderId: order.id,
        expectedRevision: order.revision,
        tender: 'CREDIT',
        amountCents: order.quote.ok ? order.quote.totalCents : 0,
      },
      { actor, key: ids.next(), canRecord: true },
    );
    return (await orders.get(order.id))!;
  }
  /** Out on one run, every stop delivered, back at the shop. */
  async function deliverAll(shiftId: string, group: OrderSnapshot[], back = true) {
    const runId = ids.next();
    const shift = await shifts.get(location, shiftId);
    await dispatch.execute(
      location,
      {
        type: 'DEPART',
        runId,
        shiftId,
        expectedShiftVersion: shift?.version ?? 1,
        stops: group.map((o) => ({ orderId: o.id, expectedRevision: o.revision })),
      },
      manager(),
    );
    let version = 1;
    for (const order of group) {
      const current = (await orders.get(order.id))!;
      await dispatch.execute(
        location,
        {
          type: 'DELIVER',
          runId,
          expectedVersion: version,
          orderId: order.id,
          expectedRevision: current.revision,
        },
        manager(),
      );
      version++;
    }
    if (back)
      await dispatch.execute(
        location,
        { type: 'RETURN', runId, expectedVersion: version },
        manager(),
      );
    return runId;
  }
  const viewOf = async (shiftId: string) => {
    const view = await cash.view(location, shiftId);
    if (!view) throw new Error('no view');
    return view;
  };
  const cashOut = async (
    shiftId: string,
    owed: number,
    extra: Partial<Extract<CashCommand, { type: 'CASH_OUT' }>> = {},
    context = manager(),
  ) => {
    const view = await viewOf(shiftId);
    return cash.execute(
      location,
      {
        type: 'CASH_OUT',
        shiftId,
        expectedVersion: view.cash.version,
        expectedOwedCents: owed,
        handedInCents: owed,
        ...extra,
      },
      context,
    );
  };

  it('a driver leaves with no bank issued, and the cash-out reads total minus card', async () => {
    const d = await driver();
    const cashOrder = await delivery(3001),
      cardOrder = await paidByCard(await delivery(2500));
    await deliverAll(d.shiftId, [cashOrder, cardOrder]);
    const view = await viewOf(d.shiftId);
    expect(view.cashOut).toEqual({
      deliveriesTotalCents: 5501,
      paidByCardCents: 2500,
      handedInCents: 0,
      cashOwedCents: 3001,
      bankCents: 2000,
    });
    // Nothing was issued: no bank fact, no drawer, no journal.
    expect(
      await db
        .selectFrom('driver_cash_movements')
        .select('id')
        .where('shift_id', '=', d.shiftId)
        .execute(),
    ).toEqual([]);
  });

  it('one press collects, hands in, settles and completes; the daily close balances with no bank', async () => {
    const close = new DailyCloseStore(db);
    const before = await close.preview(location, '2026-11-25', clock.now());
    const d = await driver();
    const cashOrder = await delivery(3001),
      cardOrder = await paidByCard(await delivery(2500));
    await deliverAll(d.shiftId, [cashOrder, cardOrder]);
    const saved = await cashOut(d.shiftId, 3001);
    expect(saved.settlementId).toBeDefined();
    const after = await viewOf(d.shiftId);
    expect(after.cash.status).toBe('SETTLED');
    expect(after.cash.settlement).toMatchObject({
      bankIssuedCents: 0,
      cashCapturedCents: 3001,
      cashHandedInCents: 3001,
      varianceCents: 0,
      varianceReason: null,
    });
    expect(await orders.get(cashOrder.id)).toMatchObject({
      fulfillmentStatus: 'COMPLETED',
      paymentStatus: 'PAID',
    });
    expect(await orders.get(cardOrder.id)).toMatchObject({
      fulfillmentStatus: 'COMPLETED',
      paymentStatus: 'PAID',
    });
    // The lifecycle's own step, with its event.
    const completed = await db
      .selectFrom('order_events')
      .select('order_id')
      .where('order_id', 'in', [cashOrder.id, cardOrder.id])
      .where('type', '=', 'OrderCompleted')
      .execute();
    expect(completed).toHaveLength(2);
    // The driver's collection is a cash payment of this shift.
    expect(
      await db
        .selectFrom('payments')
        .select(['tender_type', 'amount_cents', 'shift_id'])
        .where('order_id', '=', cashOrder.id)
        .execute(),
    ).toEqual([{ tender_type: 'CASH', amount_cents: 3001, shift_id: d.shiftId }]);
    // The cash went into the shop's Register drawer, made without a count.
    const register = (await cash.drawers(location)).find((x) => x.name === 'Register');
    expect(register).toMatchObject({ active: true, balanceCents: 3001 });
    const day = await close.preview(location, '2026-11-25', clock.now());
    const delta = (pick: (t: typeof day.totals) => number) =>
      pick(day.totals) - pick(before.totals);
    expect(delta((t) => t.tenders.driverCashCents)).toBe(3001);
    expect(delta((t) => t.tenders.cash.netCents)).toBe(3001);
    expect(delta((t) => t.register.handedInCents)).toBe(3001);
    expect(delta((t) => t.register.movementCents)).toBe(3001);
    expect(delta((t) => t.register.bankIssuedCents)).toBe(0);
    expect(delta((t) => t.sales.totalCents)).toBe(5501);
  });

  it('cash the driver already recorded at the door is owed, not collected twice', async () => {
    const d = await driver();
    const order = await delivery(4000);
    await deliverAll(d.shiftId, [order]);
    const view = await viewOf(d.shiftId);
    const current = view.orders[0]!;
    await cash.execute(
      location,
      {
        type: 'CAPTURE_CASH',
        shiftId: d.shiftId,
        expectedVersion: view.cash.version,
        orderId: order.id,
        expectedRevision: current.revision,
        amountCents: 4000,
        tenderedCents: 5000,
      },
      { actor: { ...actor, employeeId: d.employeeId }, key: ids.next(), canManage: false },
    );
    expect((await viewOf(d.shiftId)).cashOut).toMatchObject({
      deliveriesTotalCents: 4000,
      paidByCardCents: 0,
      cashOwedCents: 4000,
    });
    await cashOut(d.shiftId, 4000);
    expect(
      await db
        .selectFrom('payments')
        .select('amount_cents')
        .where('order_id', '=', order.id)
        .execute(),
    ).toEqual([{ amount_cents: 4000 }]);
    expect(await orders.get(order.id)).toMatchObject({ fulfillmentStatus: 'COMPLETED' });
  });

  it('a different amount needs a reason and is kept as the difference, for review', async () => {
    expect(
      CashCommandSchema.safeParse({
        type: 'CASH_OUT',
        shiftId: ids.next(),
        expectedVersion: 0,
        expectedOwedCents: 3000,
        handedInCents: 2900,
      }).success,
    ).toBe(false);
    const d = await driver();
    const order = await delivery(3000);
    await deliverAll(d.shiftId, [order]);
    await cashOut(d.shiftId, 3000, { handedInCents: 2900, reason: 'Driver short a dollar' });
    expect((await viewOf(d.shiftId)).cash.settlement).toMatchObject({
      cashCapturedCents: 3000,
      cashHandedInCents: 2900,
      varianceCents: -100,
      varianceReason: 'Driver short a dollar',
    });
  });

  it('refuses a stale owed figure, a run still out and a driver, and writes nothing', async () => {
    const d = await driver();
    const order = await delivery(1500);
    await deliverAll(d.shiftId, [order]);
    await expect(cashOut(d.shiftId, 1400)).rejects.toMatchObject({ kind: 'CONFLICT' });
    await expect(
      cashOut(d.shiftId, 1500, {}, { actor, key: ids.next(), canManage: false }),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    const out = await driver();
    const onRoad = await delivery(1000);
    await deliverAll(out.shiftId, [onRoad], false);
    await expect(cashOut(out.shiftId, 1000)).rejects.toMatchObject({ kind: 'ACTIVE_RUN' });
    for (const shiftId of [d.shiftId, out.shiftId])
      expect(
        await db
          .selectFrom('money_commands')
          .select('id')
          .where('shift_id', '=', shiftId)
          .execute(),
      ).toEqual([]);
    expect(await orders.get(order.id)).toMatchObject({
      fulfillmentStatus: 'DELIVERED',
      paymentStatus: 'UNPAID',
    });
  });

  it('a repeated press answers with the first result and moves no more money', async () => {
    const d = await driver();
    const order = await delivery(2200);
    await deliverAll(d.shiftId, [order]);
    const view = await viewOf(d.shiftId);
    const command: CashCommand = {
      type: 'CASH_OUT',
      shiftId: d.shiftId,
      expectedVersion: view.cash.version,
      expectedOwedCents: 2200,
      handedInCents: 2200,
    };
    const context = manager();
    const first = await cash.execute(location, command, context);
    const again = await cash.execute(location, command, context);
    expect(again).toEqual(first);
    expect(
      await db.selectFrom('payments').select('id').where('order_id', '=', order.id).execute(),
    ).toHaveLength(1);
    await expect(
      cash.execute(location, { ...command, handedInCents: 2100, reason: 'x' }, context),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
  });

  it('an older shift with an issued bank still settles: the bank goes back into the register', async () => {
    const d = await driver();
    const { drawerId } = await issueDriverBank(db, {
      locationId: location,
      shiftId: d.shiftId,
      clock,
      bankCents: 2000,
    });
    const order = await delivery(1800);
    await deliverAll(d.shiftId, [order]);
    expect((await viewOf(d.shiftId)).cashOut).toMatchObject({
      deliveriesTotalCents: 1800,
      paidByCardCents: 0,
      cashOwedCents: 1800,
      bankCents: 2000,
    });
    const registerBefore =
      (await cash.drawers(location)).find((x) => x.name === 'Register')?.balanceCents ?? 0;
    await cashOut(d.shiftId, 1800);
    expect((await viewOf(d.shiftId)).cash.settlement).toMatchObject({
      bankIssuedCents: 2000,
      cashCapturedCents: 1800,
      cashHandedInCents: 3800,
      varianceCents: 0,
    });
    const drawers = await cash.drawers(location);
    expect(drawers.find((x) => x.id === drawerId)?.balanceCents).toBe(0);
    expect(drawers.find((x) => x.name === 'Register')?.balanceCents).toBe(registerBefore + 3800);
    // Still one Register drawer, however many cash-outs.
    expect(drawers.filter((x) => x.name === 'Register')).toHaveLength(1);
  });
});
