import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import type { DispatchCommand, OrderSnapshot } from '@cassidys/contracts';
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
import { DispatchPlanStore } from '../src/delivery/dispatch-plans';
import { TimeClockStore } from '../src/staff/time-clock';
import { clockInDriver, issueDriverBank, settleDriverBank } from './helpers/ready-driver';
import { CashStore } from '../src/accounting/cash';
import { LedgerStore } from '../src/accounting/ledger';

/**
 * Q-82 (owner, 2026-11-22): a driver cannot leave on a run until clocked in and given a cash
 * bank. Every way a run starts (a manager's DEPART, a planned run's START from the board or
 * the phone) is refused with the driver's name and the fix.
 */
const base = testDatabaseBaseUrl();
const ids = systemIdGen;
describe.skipIf(!base)('a driver leaves only clocked in and with a bank', () => {
  let db: Db, menuId: string;
  const clock = fakeClock('2026-11-22T19:00:00Z');
  const location = ids.next();
  const actor = { deviceId: ids.next(), employeeId: ids.next() };
  let orders: OrderStore, shifts: DriverShiftStore, dispatch: DispatchStore;
  let plans: DispatchPlanStore, time: TimeClockStore;
  const manager = () => ({ actor, key: ids.next(), canManage: true });
  const depart = (command: DispatchCommand) => dispatch.execute(location, command, manager());
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_readiness'),
    });
    await resetAndMigrate(db);
    const shop = { latitude: 0, longitude: 0 };
    await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD',${JSON.stringify({ routeSuggestions: { shop } })})`.execute(
      db,
    );
    const menus = new MenuStore(db, clock, ids);
    await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
    menuId = (await menus.publish(location)).id;
    orders = new OrderStore(db, clock, ids);
    shifts = new DriverShiftStore(db, clock, ids);
    dispatch = new DispatchStore(db, clock, ids);
    plans = new DispatchPlanStore(db, clock, ids);
    time = new TimeClockStore(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function driver(name: string) {
    const employeeId = ids.next(),
      shiftId = ids.next();
    await db
      .insertInto('employees')
      .values({
        id: employeeId,
        location_id: location,
        display_name: name,
        role_id: 'DRIVER',
        active: true,
        pin_hash: 'test-only',
        locked_until: null,
        failed_pin_attempts: 0,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    await shifts.execute(
      location,
      { type: 'OPEN', shiftId, employeeId, bankCents: 0 },
      { actor, key: ids.next(), canManage: true },
    );
    clock.advanceMinutes(1);
    return {
      employeeId,
      shiftId,
      clockIn: () => clockInDriver(db, { locationId: location, employeeId, clock }),
      bank: () => issueDriverBank(db, { locationId: location, shiftId, clock, bankCents: 2500 }),
      punch: (action: 'CLOCK_OUT' | 'CLOCK_IN' | 'MEAL_START' | 'BREAK_END') =>
        time.punch({
          locationId: location,
          employeeId,
          deviceId: null,
          action,
          now: clock.now(),
          newId: () => ids.next(),
        }),
    };
  }
  async function ready(): Promise<OrderSnapshot> {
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
      businessDate: '2026-11-22',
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
        subtotalCents: 0,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: 0,
        explanation: [],
        complimentary: [],
        suggestions: [],
        warnings: [],
      },
    };
    // Store-layer fixture: a confirmed, priced READY delivery.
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
  const departOf = async (shiftId: string, order: OrderSnapshot) => {
    const shift = await shifts.get(location, shiftId);
    return {
      type: 'DEPART' as const,
      runId: ids.next(),
      shiftId,
      expectedShiftVersion: shift?.version ?? 1,
      stops: [{ orderId: order.id, expectedRevision: order.revision }],
    };
  };
  const nothingLeft = async (order: OrderSnapshot, runId: string) => {
    expect(await orders.get(order.id)).toMatchObject({ revision: 1, fulfillmentStatus: 'READY' });
    expect(
      await db.selectFrom('delivery_runs').select('id').where('id', '=', runId).execute(),
    ).toEqual([]);
  };

  it('DEPART without a clock-in is refused with the name and the fix, and nothing changes', async () => {
    const d = await driver('Riley Synthetic');
    await d.bank();
    const order = await ready();
    const command = await departOf(d.shiftId, order);
    const refusal = depart(command);
    await expect(refusal).rejects.toMatchObject({
      kind: 'DRIVER_NOT_CLOCKED_IN',
      apiCode: 'DRIVER_NOT_CLOCKED_IN',
      message: 'Riley Synthetic is not clocked in. Clock in first.',
    });
    await nothingLeft(order, command.runId);
  });

  it('DEPART without a bank is refused with the name and where to issue it', async () => {
    const d = await driver('Sam Synthetic');
    await d.clockIn();
    const order = await ready();
    const command = await departOf(d.shiftId, order);
    await expect(depart(command)).rejects.toMatchObject({
      kind: 'DRIVER_BANK_NOT_ISSUED',
      apiCode: 'DRIVER_BANK_NOT_ISSUED',
      message: 'Give Sam Synthetic their cash bank first (Drivers, Sam Synthetic, Issue bank).',
    });
    await nothingLeft(order, command.runId);
    // The fix is the bank; the same departure then leaves.
    await d.bank();
    await expect(depart(await departOf(d.shiftId, order))).resolves.toMatchObject({ version: 1 });
  });

  it('a $0 bank counts: no money moves, no journal, the fact and the version are kept', async () => {
    const d = await driver('Zed Synthetic');
    await d.clockIn();
    const cash = new CashStore(db, clock, ids);
    const before = await new LedgerStore(db, clock, ids).balances(location);
    const { drawerId, version } = await issueDriverBank(db, {
      locationId: location,
      shiftId: d.shiftId,
      clock,
      bankCents: 0,
    });
    expect(version).toBe(1);
    const fact = await db
      .selectFrom('driver_cash_movements')
      .select(['payload', 'journal_id'])
      .where('shift_id', '=', d.shiftId)
      .executeTakeFirstOrThrow();
    expect(fact).toEqual({
      payload: { type: 'BANK_ISSUED', drawerId, amountCents: 0 },
      journal_id: null,
    });
    // The drawer opened with $0 too: the books are as they were.
    expect(await new LedgerStore(db, clock, ids).balances(location)).toEqual(before);
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      status: 'OPEN',
      version: 1,
      projection: { cashBalanceCents: 0 },
    });
    const order = await ready();
    const run = await departOf(d.shiftId, order);
    await depart(run);
    await dispatch.execute(
      location,
      {
        type: 'DELIVER',
        runId: run.runId,
        expectedVersion: 1,
        orderId: order.id,
        expectedRevision: 2,
      },
      manager(),
    );
    await dispatch.execute(
      location,
      { type: 'RETURN', runId: run.runId, expectedVersion: 2 },
      manager(),
    );
    // Settles at nothing owed, with the $0 bank in its summary.
    await settleDriverBank(db, { locationId: location, shiftId: d.shiftId, clock, drawerId });
    expect(await cash.get(location, d.shiftId)).toMatchObject({
      status: 'SETTLED',
      settlement: { bankIssuedCents: 0, varianceCents: 0 },
    });
  });

  it('the database still refuses a bank above $0 with no journal, and a $0 bank with one', async () => {
    const d = await driver('Ivy Synthetic');
    const { drawerId } = await issueDriverBank(db, {
      locationId: location,
      shiftId: d.shiftId,
      clock,
      bankCents: 500,
    });
    const real = await db
      .selectFrom('driver_cash_movements')
      .selectAll()
      .where('shift_id', '=', d.shiftId)
      .executeTakeFirstOrThrow();
    expect(real.journal_id).not.toBeNull();
    // A bank above $0 without its journal, then a $0 bank with one: both refused.
    await expect(
      db
        .insertInto('driver_cash_movements')
        .values({
          id: ids.next(),
          location_id: location,
          shift_id: d.shiftId,
          driver_id: d.employeeId,
          command_id: ids.next(),
          payload: JSON.stringify({ type: 'BANK_ISSUED', drawerId, amountCents: 500 }),
          journal_id: null,
          payment_id: null,
          drawer_id: drawerId,
          recorded_at: clock.now(),
        })
        .execute(),
    ).rejects.toThrow(/cash_payload_shape/);
    await expect(
      db
        .insertInto('driver_cash_movements')
        .values({
          id: ids.next(),
          location_id: location,
          shift_id: d.shiftId,
          driver_id: d.employeeId,
          command_id: ids.next(),
          payload: JSON.stringify({ type: 'BANK_ISSUED', drawerId, amountCents: 0 }),
          journal_id: real.journal_id,
          payment_id: null,
          drawer_id: drawerId,
          recorded_at: clock.now(),
        })
        .execute(),
    ).rejects.toThrow(/cash_payload_shape/);
  });

  it('with neither, asks for the clock-in first', async () => {
    const d = await driver('Ari Synthetic');
    const order = await ready();
    await expect(depart(await departOf(d.shiftId, order))).rejects.toMatchObject({
      kind: 'DRIVER_NOT_CLOCKED_IN',
    });
  });

  it('a bank stays for the whole shift: clocking out and back in, and a second run, still leave', async () => {
    const d = await driver('Kai Synthetic');
    await d.clockIn();
    await d.bank();
    const first = await ready();
    const run1 = await departOf(d.shiftId, first);
    await depart(run1);
    await dispatch.execute(
      location,
      {
        type: 'DELIVER',
        runId: run1.runId,
        expectedVersion: 1,
        orderId: first.id,
        expectedRevision: 2,
      },
      manager(),
    );
    await dispatch.execute(
      location,
      { type: 'RETURN', runId: run1.runId, expectedVersion: 2 },
      manager(),
    );
    clock.advanceMinutes(5);
    await d.punch('CLOCK_OUT');
    clock.advanceMinutes(5);
    const second = await ready();
    await expect(depart(await departOf(d.shiftId, second))).rejects.toMatchObject({
      kind: 'DRIVER_NOT_CLOCKED_IN',
    });
    await d.punch('CLOCK_IN');
    await expect(depart(await departOf(d.shiftId, second))).resolves.toMatchObject({
      version: 1,
    });
    // One bank for the shift, never a second one asked for.
    expect(
      await db
        .selectFrom('driver_cash_movements')
        .select('id')
        .where('shift_id', '=', d.shiftId)
        .where(sql<string>`payload->>'type'`, '=', 'BANK_ISSUED')
        .execute(),
    ).toHaveLength(1);
  });

  it('a driver on a break still has an open time entry and may leave', async () => {
    const d = await driver('Bea Synthetic');
    await d.clockIn();
    await d.bank();
    clock.advanceMinutes(1);
    await d.punch('MEAL_START');
    const order = await ready();
    await expect(depart(await departOf(d.shiftId, order))).resolves.toMatchObject({ version: 1 });
  });

  it('two drivers are judged each on their own', async () => {
    const ok = await driver('Ola Synthetic'),
      notYet = await driver('Nia Synthetic');
    await ok.clockIn();
    await ok.bank();
    await notYet.clockIn();
    const a = await ready(),
      b = await ready();
    await expect(depart(await departOf(notYet.shiftId, b))).rejects.toMatchObject({
      kind: 'DRIVER_BANK_NOT_ISSUED',
      message: expect.stringContaining('Nia Synthetic') as unknown,
    });
    await expect(depart(await departOf(ok.shiftId, a))).resolves.toMatchObject({ version: 1 });
  });

  it('a run already on the road (from before this rule) still delivers and returns', async () => {
    const d = await driver('Lee Synthetic');
    await d.clockIn();
    await d.bank();
    const order = await ready();
    const run = await departOf(d.shiftId, order);
    await depart(run);
    // A run that left before the rule: no open time entry while it is out.
    await sql`UPDATE time_entries SET clock_out_at = ${clock.now()} WHERE employee_id = ${d.employeeId} AND clock_out_at IS NULL`.execute(
      db,
    );
    await dispatch.execute(
      location,
      {
        type: 'DELIVER',
        runId: run.runId,
        expectedVersion: 1,
        orderId: order.id,
        expectedRevision: 2,
      },
      manager(),
    );
    await expect(
      dispatch.execute(
        location,
        { type: 'RETURN', runId: run.runId, expectedVersion: 2 },
        manager(),
      ),
    ).resolves.toMatchObject({ version: 3 });
  });

  it('a clock-out racing a departure: exactly one wins, never a run out with nobody clocked in', async () => {
    for (let i = 0; i < 4; i++) {
      const d = await driver(`Race ${String(i)} Synthetic`);
      await d.clockIn();
      await d.bank();
      const order = await ready();
      const command = await departOf(d.shiftId, order);
      const [left, out] = await Promise.allSettled([depart(command), d.punch('CLOCK_OUT')]);
      const open = await time.openShift(location, d.employeeId);
      if (left.status === 'fulfilled') {
        expect(out).toMatchObject({ status: 'rejected', reason: { code: 'ACTIVE_RUN' } });
        expect(open).toBeDefined();
      } else {
        expect(left.reason).toMatchObject({ kind: 'DRIVER_NOT_CLOCKED_IN' });
        expect(out.status).toBe('fulfilled');
        expect(open).toBeUndefined();
      }
    }
  });

  describe('the automatic planner', () => {
    it('a driver given the bank late joins the line then, behind one ready before', async () => {
      const here = ids.next();
      await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${here},${here},'Synthetic','UTC','04:00','USD',${JSON.stringify({ routeSuggestions: { shop: { latitude: 0, longitude: 0 } } })})`.execute(
        db,
      );
      const open = async (name: string) => {
        const employeeId = ids.next(),
          shiftId = ids.next();
        await db
          .insertInto('employees')
          .values({
            id: employeeId,
            location_id: here,
            display_name: name,
            role_id: 'DRIVER',
            active: true,
            pin_hash: 'test-only',
            locked_until: null,
            failed_pin_attempts: 0,
            created_at: clock.now(),
            updated_at: clock.now(),
          })
          .execute();
        await shifts.execute(
          here,
          { type: 'OPEN', shiftId, employeeId, bankCents: 0 },
          { actor, key: ids.next(), canManage: true },
        );
        await clockInDriver(db, { locationId: here, employeeId, clock });
        clock.advanceMinutes(1);
        return { employeeId, shiftId };
      };
      const early = await open('Early Synthetic'),
        later = await open('Later Synthetic');
      await issueDriverBank(db, { locationId: here, shiftId: later.shiftId, clock });
      clock.advanceMinutes(1);
      await issueDriverBank(db, { locationId: here, shiftId: early.shiftId, clock });
      const board = await plans.board(here);
      if (board.status !== 'OK') throw new Error(board.status);
      expect(board.drivers.map((d) => [d.shiftId, d.lineNumber])).toEqual([
        [later.shiftId, 1],
        [early.shiftId, 2],
      ]);
    });

    it('plans no run for a driver who cannot leave and shows why; the order waits as NO_DRIVER', async () => {
      // A location of its own, so the drivers above do not stand in its line.
      const here = ids.next();
      await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${here},${here},'Synthetic','UTC','04:00','USD',${JSON.stringify({ routeSuggestions: { shop: { latitude: 0, longitude: 0 } } })})`.execute(
        db,
      );
      const menus = new MenuStore(db, clock, ids);
      await menus.saveDraft(here, placeholderMenuInput(here), { updatedBy: null });
      const hereMenu = (await menus.publish(here)).id;
      const make = async (name: string) => {
        const employeeId = ids.next(),
          shiftId = ids.next();
        await db
          .insertInto('employees')
          .values({
            id: employeeId,
            location_id: here,
            display_name: name,
            role_id: 'DRIVER',
            active: true,
            pin_hash: 'test-only',
            locked_until: null,
            failed_pin_attempts: 0,
            created_at: clock.now(),
            updated_at: clock.now(),
          })
          .execute();
        await shifts.execute(
          here,
          { type: 'OPEN', shiftId, employeeId, bankCents: 0 },
          { actor, key: ids.next(), canManage: true },
        );
        clock.advanceMinutes(1);
        return { employeeId, shiftId };
      };
      const noBank = await make('Pat Synthetic'),
        notIn = await make('Jo Synthetic');
      await clockInDriver(db, { locationId: here, employeeId: noBank.employeeId, clock });
      await issueDriverBank(db, { locationId: here, shiftId: notIn.shiftId, clock });
      const at = clock.now().toISOString();
      const order: OrderSnapshot = {
        id: ids.next(),
        locationId: here,
        revision: 1,
        channel: 'PHONE',
        fulfillment: { type: 'DELIVERY' },
        fulfillmentStatus: 'READY',
        paymentStatus: 'UNPAID',
        displayNumber: null,
        businessDate: '2026-11-22',
        cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        menuVersionId: hereMenu,
        pricedAt: at,
        submittedAt: at,
        createdBy: actor,
        createdAt: at,
        updatedAt: at,
        quote: {
          ok: true,
          menuVersionId: hereMenu,
          lines: [],
          adjustments: [],
          fees: [],
          taxes: [],
          subtotalCents: 0,
          discountCents: 0,
          feeCents: 0,
          taxCents: 0,
          totalCents: 0,
          explanation: [],
          complimentary: [],
          suggestions: [],
          warnings: [],
        },
      };
      await orders.create({
        snapshot: order,
        events: [
          {
            type: 'OrderDrafted',
            channel: order.channel,
            fulfillment: order.fulfillment,
            cart: order.cart,
          },
        ],
        actor,
        occurredAt: clock.now(),
      });
      await plans.plan(here);
      let board = await plans.board(here);
      if (board.status !== 'OK') throw new Error(board.status);
      expect(board.runs).toEqual([]);
      expect(board.waiting).toEqual([
        expect.objectContaining({
          order: expect.objectContaining({ id: order.id }) as unknown,
          reason: 'NO_DRIVER',
        }),
      ]);
      expect(board.drivers).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            shiftId: noBank.shiftId,
            state: 'UNAVAILABLE',
            lineNumber: null,
            needs: ['CASH_BANK'],
          }),
          expect.objectContaining({
            shiftId: notIn.shiftId,
            state: 'UNAVAILABLE',
            lineNumber: null,
            needs: ['CLOCK_IN'],
          }),
        ]),
      );
      // The phone says what is missing instead of a place in line.
      expect(await plans.assignment(here, noBank.employeeId)).toEqual({
        next: null,
        line: null,
        needs: ['CASH_BANK'],
      });
      expect(await plans.assignment(here, notIn.employeeId)).toEqual({
        next: null,
        line: null,
        needs: ['CLOCK_IN'],
      });
      // A manager cannot put the order on their run by hand either: the same plain reason.
      await expect(
        plans.execute(
          here,
          { type: 'ASSIGN', orderId: order.id, shiftId: noBank.shiftId },
          { actor, key: ids.next(), canManage: true },
        ),
      ).rejects.toMatchObject({ kind: 'DRIVER_BANK_NOT_ISSUED' });
      // The bank is issued: the driver joins the line and the run is planned for them.
      await issueDriverBank(db, { locationId: here, shiftId: noBank.shiftId, clock });
      await plans.plan(here);
      board = await plans.board(here);
      if (board.status !== 'OK') throw new Error(board.status);
      expect(board.runs).toEqual([expect.objectContaining({ shiftId: noBank.shiftId })]);
      const pat = board.drivers.find((d) => d.shiftId === noBank.shiftId);
      expect(pat).toMatchObject({ state: 'AT_SHOP', lineNumber: 1 });
      expect(pat?.needs).toBeUndefined();
      // Clocking out takes the driver out of line again and their planned run goes.
      clock.advanceMinutes(1);
      await time.punch({
        locationId: here,
        employeeId: noBank.employeeId,
        deviceId: null,
        action: 'CLOCK_OUT',
        now: clock.now(),
        newId: () => ids.next(),
      });
      const planned = board.runs[0]!;
      // START with the plan the phone still shows: the real reason, and no food marked ready.
      await expect(
        plans.execute(
          here,
          {
            type: 'START',
            shiftId: noBank.shiftId,
            expectedVersion: planned.version,
            runId: ids.next(),
            foodInHand: true,
          },
          {
            actor: { deviceId: ids.next(), employeeId: noBank.employeeId },
            key: ids.next(),
            canManage: false,
          },
        ),
      ).rejects.toMatchObject({
        kind: 'DRIVER_NOT_CLOCKED_IN',
        message: 'Pat Synthetic is not clocked in. Clock in first.',
      });
      expect(await orders.get(order.id)).toMatchObject({ revision: 1, fulfillmentStatus: 'READY' });
      await plans.plan(here);
      board = await plans.board(here);
      if (board.status !== 'OK') throw new Error(board.status);
      expect(board.runs).toEqual([]);
      expect(board.drivers.find((d) => d.shiftId === noBank.shiftId)?.needs).toEqual(['CLOCK_IN']);
    });
  });
});
