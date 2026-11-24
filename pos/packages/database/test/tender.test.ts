import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';
import { OrderSnapshotSchema, type OrderSnapshot } from '@cassidys/contracts';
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
import { LedgerStore } from '../src/accounting/ledger';
import { CashStore } from '../src/accounting/cash';
import { DriverShiftStore } from '../src/delivery/driver-shifts';
import { DispatchStore } from '../src/delivery/dispatch';
import { PaymentAttemptStore } from '../src/accounting/payment-attempts';
import { TenderError, TenderStore } from '../src/accounting/tender';
import { movesOnlyMoney } from '../src/production/routing';
import { departFor, planFor } from './helpers/plan-stop';
import { readyDriver } from './helpers/ready-driver';

/**
 * M6-T06 (ADR-0014): staff record how an order was paid, Cash at the counter or Credit on
 * the shop's own card terminal. Nothing is charged; the record, its journal and the order's
 * payment status are written together or not at all.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)(
  'recorded payments: cash at the counter, credit on the shop terminal',
  () => {
    let db: Db, menuId: string, orders: OrderStore, tenders: TenderStore, ledger: LedgerStore;
    const location = systemIdGen.next();
    const actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
    const clock = fakeClock('2026-11-10T20:00:00Z');
    const context = (key: string = systemIdGen.next()) => ({ actor, key, canRecord: true });

    beforeAll(async () => {
      const url = await ensureTestDatabase(base ?? '', 'cassidys_test_tender');
      db = createDb({ connectionString: url });
      await resetAndMigrate(db);
      await sql`INSERT INTO locations(id,slug,name,timezone,business_day_cutoff,currency,settings) VALUES(${location},${location},'Synthetic','UTC','04:00','USD','{}')`.execute(
        db,
      );
      const menus = new MenuStore(db, clock, systemIdGen);
      await menus.saveDraft(location, placeholderMenuInput(location), { updatedBy: null });
      menuId = (await menus.publish(location)).id;
      orders = new OrderStore(db, clock, systemIdGen);
      tenders = new TenderStore(db, clock, systemIdGen);
      ledger = new LedgerStore(db, clock, systemIdGen);
    });
    afterAll(async () => {
      await db.destroy();
    });

    /** A sent order the hub priced at `totalCents`. */
    async function order(
      totalCents = 2189,
      type: 'PICKUP' | 'DELIVERY' | 'DINE_IN' = 'PICKUP',
      fulfillmentStatus: OrderSnapshot['fulfillmentStatus'] = 'READY',
    ) {
      const id = systemIdGen.next();
      const now = clock.now().toISOString();
      const snapshot: OrderSnapshot = {
        id,
        locationId: location,
        revision: 1,
        channel: 'COUNTER',
        fulfillment: type === 'DINE_IN' ? { type, tableNumber: '4' } : { type },
        fulfillmentStatus,
        paymentStatus: 'UNPAID',
        displayNumber: null,
        businessDate: '2026-11-10',
        cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
        menuVersionId: menuId,
        pricedAt: now,
        submittedAt: now,
        createdBy: actor,
        createdAt: now,
        updatedAt: now,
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
      return id;
    }
    const balance = async (kind: string) =>
      (await ledger.balances(location)).find((b) => b.kind === kind)?.balanceCents ?? 0;
    const payments = (orderId: string) =>
      db
        .selectFrom('payments')
        .select(['tender_type', 'amount_cents', 'tendered_cents', 'change_cents', 'shift_id'])
        .where('order_id', '=', orderId)
        .execute();
    const status = async (orderId: string) => (await orders.get(orderId))?.paymentStatus;

    it('records cash at the counter: change worked out, order paid, cash in the register', async () => {
      const orderId = await order(2189);
      const before = await balance('REGISTER_CASH');
      const key = systemIdGen.next();
      const request = {
        orderId,
        expectedRevision: 1,
        tender: 'CASH' as const,
        amountCents: 2189,
        tenderedCents: 4000,
      };
      const saved = await tenders.record(location, request, context(key));
      expect(saved).toMatchObject({
        orderId,
        orderRevision: 2,
        tender: 'CASH',
        amountCents: 2189,
        changeCents: 1811,
      });
      expect(await status(orderId)).toBe('PAID');
      expect(await payments(orderId)).toEqual([
        {
          tender_type: 'CASH',
          amount_cents: 2189,
          tendered_cents: 4000,
          change_cents: 1811,
          shift_id: null,
        },
      ]);
      // Only the sale stays in the register, never the change.
      expect((await balance('REGISTER_CASH')) - before).toBe(2189);
      // The same press again (a lost reply): the same answer, nothing recorded twice.
      expect(await tenders.record(location, request, context(key))).toEqual(saved);
      expect(await payments(orderId)).toHaveLength(1);
      expect((await balance('REGISTER_CASH')) - before).toBe(2189);
      // The same key for something else is refused.
      await expect(
        tenders.record(location, { ...request, tenderedCents: 2189 }, context(key)),
      ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
      // A second press with a new key finds the order paid.
      await expect(
        tenders.record(location, { ...request, expectedRevision: 2 }, context()),
      ).rejects.toMatchObject({ kind: 'ORDER_UNAVAILABLE' });
    });

    it("records credit: a card charged on the shop's own terminal, no cash anywhere", async () => {
      const orderId = await order(4250, 'DINE_IN');
      const cash = await balance('REGISTER_CASH');
      const card = await balance('EXTERNAL_CARD');
      const saved = await tenders.record(
        location,
        { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 4250 },
        context(),
      );
      expect(saved).toMatchObject({ tender: 'CREDIT', amountCents: 4250, changeCents: 0 });
      expect(await status(orderId)).toBe('PAID');
      expect(await payments(orderId)).toEqual([
        {
          tender_type: 'CARD_EXTERNAL',
          amount_cents: 4250,
          tendered_cents: null,
          change_cents: null,
          shift_id: null,
        },
      ]);
      expect((await balance('EXTERNAL_CARD')) - card).toBe(4250);
      expect(await balance('REGISTER_CASH')).toBe(cash);
      const event = await db
        .selectFrom('order_events')
        .select('type')
        .where('order_id', '=', orderId)
        .where('revision', '=', 2)
        .executeTakeFirstOrThrow();
      expect(event.type).toBe('OrderExternalCardRecorded');
    });

    it('takes only the whole balance the cashier saw, on the revision the cashier saw', async () => {
      const orderId = await order(3000);
      const ask = (over: Record<string, unknown>) =>
        tenders.record(
          location,
          { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 3000, ...over },
          context(),
        );
      await expect(ask({ amountCents: 2999 })).rejects.toMatchObject({ kind: 'AMOUNT_MISMATCH' });
      await expect(ask({ amountCents: 3001 })).rejects.toMatchObject({ kind: 'AMOUNT_MISMATCH' });
      await expect(ask({ expectedRevision: 2 })).rejects.toMatchObject({ kind: 'CONFLICT' });
      await expect(
        tenders.record(
          location,
          { orderId: systemIdGen.next(), expectedRevision: 1, tender: 'CREDIT', amountCents: 3000 },
          context(),
        ),
      ).rejects.toMatchObject({ kind: 'NOT_FOUND' });
      // Cash handed over must cover it; credit has no cash handed over.
      await expect(ask({ tender: 'CASH', tenderedCents: 2000 })).rejects.toThrow();
      await expect(ask({ tender: 'CASH' })).rejects.toThrow();
      await expect(ask({ tenderedCents: 3000 })).rejects.toThrow();
      expect(await payments(orderId)).toEqual([]);
      expect(await status(orderId)).toBe('UNPAID');
      // Without the permission nothing is recorded.
      await expect(
        tenders.record(
          location,
          { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 3000 },
          { ...context(), canRecord: false },
        ),
      ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
      await ask({});
      expect(await status(orderId)).toBe('PAID');
    });

    it('refuses a draft, a cancelled or a completed order', async () => {
      for (const state of ['DRAFT', 'CANCELLED', 'COMPLETED'] as const) {
        const orderId = await order(1500, 'PICKUP', state);
        await expect(
          tenders.record(
            location,
            { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 1500 },
            context(),
          ),
          state,
        ).rejects.toMatchObject({ kind: 'ORDER_UNAVAILABLE' });
      }
    });

    it('a delivery planned for a driver who has not left takes cash or credit at the counter (Q-83, Q-88)', async () => {
      const orderId = await order(5120, 'DELIVERY');
      await planFor(db, clock, location, orderId, actor);
      await expect(
        tenders.record(
          location,
          { orderId, expectedRevision: 1, tender: 'CASH', amountCents: 5120, tenderedCents: 6000 },
          context(),
        ),
      ).resolves.toMatchObject({ tender: 'CASH', changeCents: 880 });
      expect(await status(orderId)).toBe('PAID');
      const byCard = await order(5120, 'DELIVERY');
      await planFor(db, clock, location, byCard, actor);
      await tenders.record(
        location,
        { orderId: byCard, expectedRevision: 1, tender: 'CREDIT', amountCents: 5120 },
        context(),
      );
      expect(await status(byCard)).toBe('PAID');
      // Once its driver has left with it, its cash is the driver's: Credit only at the counter.
      const out = await order(4000, 'DELIVERY');
      await departFor(db, clock, location, out, actor);
      await expect(
        tenders.record(
          location,
          {
            orderId: out,
            expectedRevision: 1,
            tender: 'CASH',
            amountCents: 4000,
            tenderedCents: 4000,
          },
          context(),
        ),
      ).rejects.toMatchObject({ kind: 'DRIVER_COLLECTS' });
      expect(await status(out)).toBe('UNPAID');
      await tenders.record(
        location,
        { orderId: out, expectedRevision: 1, tender: 'CREDIT', amountCents: 4000 },
        context(),
      );
      expect(await status(out)).toBe('PAID');
      // Back in the shop (its stop is no longer live, as when a delivery that failed is sent
      // round again): its cash is the counter's to take once more.
      const back = await order(3500, 'DELIVERY');
      await departFor(db, clock, location, back, actor);
      await db
        .updateTable('delivery_run_stops')
        .set({ active: false })
        .where('order_id', '=', back)
        .execute();
      await expect(
        tenders.record(
          location,
          {
            orderId: back,
            expectedRevision: 1,
            tender: 'CASH',
            amountCents: 3500,
            tenderedCents: 3500,
          },
          context(),
        ),
      ).resolves.toMatchObject({ tender: 'CASH' });
      expect(await status(back)).toBe('PAID');
      // On no run and no driver's plan: the counter takes its cash ("take payment first").
      const offRun = await order(3000, 'DELIVERY');
      await expect(
        tenders.record(
          location,
          {
            orderId: offRun,
            expectedRevision: 1,
            tender: 'CASH',
            amountCents: 3000,
            tenderedCents: 3000,
          },
          context(),
        ),
      ).resolves.toMatchObject({ tender: 'CASH', changeCents: 0 });
      expect(await status(offRun)).toBe('PAID');
    });

    it('a driver`s settlement shows credit card deliveries beside the cash, and owes only the cash', async () => {
      const driver = systemIdGen.next(),
        shiftId = systemIdGen.next();
      await db
        .insertInto('employees')
        .values({
          id: driver,
          location_id: location,
          display_name: 'Synthetic driver',
          role_id: 'DRIVER',
          active: true,
          pin_hash: 'test',
          failed_pin_attempts: 0,
          locked_until: null,
          created_at: clock.now(),
          updated_at: clock.now(),
        })
        .execute();
      const manage = { actor, key: systemIdGen.next(), canManage: true };
      await new DriverShiftStore(db, clock, systemIdGen).execute(
        location,
        { type: 'OPEN', shiftId, employeeId: driver, bankCents: 2000 },
        manage,
      );
      // Q-82: a driver leaves only clocked in and with a bank ($0: no cash moves).
      await readyDriver(db, { locationId: location, shiftId, employeeId: driver, clock });
      // Two deliveries: one paid by card over the phone (keyed into the shop terminal), one cash.
      const credit = await order(5120, 'DELIVERY');
      const cashOrder = await order(3000, 'DELIVERY');
      await tenders.record(
        location,
        { orderId: credit, expectedRevision: 1, tender: 'CREDIT', amountCents: 5120 },
        context(),
      );
      await new DispatchStore(db, clock, systemIdGen).execute(
        location,
        {
          type: 'DEPART',
          runId: systemIdGen.next(),
          shiftId,
          expectedShiftVersion: 1,
          stops: [
            { orderId: credit, expectedRevision: 2 },
            { orderId: cashOrder, expectedRevision: 1 },
          ],
        },
        { ...manage, key: systemIdGen.next() },
      );
      const cash = new CashStore(db, clock, systemIdGen);
      const view = await cash.view(location, shiftId);
      expect(view?.creditCents).toBe(5120);
      const byId = new Map(view?.orders.map((o) => [o.orderId, o]));
      expect(byId.get(credit)).toMatchObject({
        paymentStatus: 'PAID',
        creditCents: 5120,
        dueCents: 0,
        collectible: false,
      });
      expect(byId.get(cashOrder)).toMatchObject({
        paymentStatus: 'UNPAID',
        creditCents: 0,
        dueCents: 3000,
        collectible: true,
      });
      // The driver owes nothing for the credit order.
      expect(view?.cash.projection.cashBalanceCents).toBe(0);
    });

    it('never records beside a card payment the hub itself is running', async () => {
      const orderId = await order(6000);
      await new PaymentAttemptStore(db, clock, systemIdGen).reserve(
        location,
        {
          attemptId: systemIdGen.next(),
          orderId,
          expectedRevision: 1,
          baseCents: 6000,
          tipCents: 0,
          currency: 'usd',
          captureMode: 'AUTOMATIC',
          binding: {
            provider: 'stripe',
            environment: 'TEST',
            accountId: 'synthetic',
            terminalLocationId: 'synthetic',
            readerId: 'synthetic',
          },
        },
        { actor, key: systemIdGen.next(), canCollect: true },
      );
      await expect(
        tenders.record(
          location,
          { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 6000 },
          context(),
        ),
      ).rejects.toMatchObject({ kind: 'CARD_PAYMENT_OPEN' });
    });

    it('two terminals pressing at once record one payment', async () => {
      const orderId = await order(1999);
      const press = (tender: 'CASH' | 'CREDIT') =>
        tenders
          .record(
            location,
            {
              orderId,
              expectedRevision: 1,
              tender,
              amountCents: 1999,
              ...(tender === 'CASH' ? { tenderedCents: 2000 } : {}),
            },
            context(),
          )
          .then(
            () => 'recorded',
            (e: unknown) => (e instanceof TenderError ? e.kind : 'error'),
          );
      const outcomes = await Promise.all([press('CASH'), press('CREDIT')]);
      expect(outcomes.filter((o) => o === 'recorded')).toHaveLength(1);
      expect(outcomes.filter((o) => o === 'CONFLICT')).toHaveLength(1);
      expect(await payments(orderId)).toHaveLength(1);
      expect(await status(orderId)).toBe('PAID');
    });

    /**
     * The store's own transaction written by hand, with one thing wrong at a time: what the
     * database refuses when code forgets a rule (or someone writes SQL).
     */
    async function forge(
      orderId: string,
      wrong: {
        tender?: 'CASH' | 'CARD_EXTERNAL';
        amountCents?: number;
        commandOrderId?: string;
        journalSourceId?: string;
        eventPaymentId?: string;
      } = {},
    ) {
      const tender = wrong.tender ?? 'CARD_EXTERNAL';
      const cash = tender === 'CASH';
      await db.transaction().execute(async (trx) => {
        const row = await trx
          .selectFrom('orders as o')
          .innerJoin('order_revisions as r', (j) =>
            j.onRef('r.order_id', '=', 'o.id').onRef('r.revision', '=', 'o.revision'),
          )
          .select('r.snapshot')
          .where('o.id', '=', orderId)
          .forUpdate('o')
          .executeTakeFirstOrThrow();
        const current = OrderSnapshotSchema.parse(row.snapshot);
        if (!current.quote.ok) throw new Error('unpriced fixture');
        const total = current.quote.totalCents;
        const amount = wrong.amountCents ?? total;
        const paymentId = systemIdGen.next(),
          commandId = systemIdGen.next(),
          key = `forged:${systemIdGen.next()}`,
          now = clock.now();
        const journal = await ledger.postInTransaction(
          trx,
          location,
          {
            sourceType: cash ? 'COUNTER_CASH_RECORDED' : 'EXTERNAL_CARD_RECORDED',
            sourceId: wrong.journalSourceId ?? paymentId,
            reason: 'forged',
            postings: [
              { account: { kind: cash ? 'REGISTER_CASH' : 'EXTERNAL_CARD' }, deltaCents: amount },
              { account: { kind: 'ORDER_CLEARING' }, deltaCents: -amount },
            ],
          },
          { actor, key },
        );
        await trx
          .insertInto('payments')
          .values({
            id: paymentId,
            location_id: location,
            order_id: orderId,
            shift_id: null,
            command_id: commandId,
            journal_id: journal.transactionId,
            tender_type: tender,
            state: 'CAPTURED',
            amount_cents: amount,
            tip_cents: 0,
            tendered_cents: cash ? amount : null,
            change_cents: cash ? 0 : null,
            provider_account_id: null,
            provider_ref: null,
            provider_name: null,
            provider_environment: null,
            attempt_id: null,
            order_revision: current.revision + 1,
            captured_at: now,
          })
          .execute();
        await orders.reviseInTransaction(trx, orderId, current.revision, {
          snapshot: {
            ...current,
            revision: current.revision + 1,
            paymentStatus: amount === total ? 'PAID' : 'PARTIALLY_PAID',
            updatedAt: now.toISOString(),
          },
          events: [
            {
              type: cash ? 'OrderCashCaptured' : 'OrderExternalCardRecorded',
              paymentId: wrong.eventPaymentId ?? paymentId,
              amountCents: amount,
              capturedCents: amount,
              totalCents: total,
            },
          ],
          actor,
          occurredAt: now,
        });
        await trx
          .insertInto('money_commands')
          .values({
            id: commandId,
            location_id: location,
            shift_id: null,
            command_key: key,
            command_hash: 'f'.repeat(64),
            type: 'RECORD_TENDER',
            request: JSON.stringify({
              type: 'RECORD_TENDER',
              orderId: wrong.commandOrderId ?? orderId,
              expectedRevision: current.revision,
              tender: cash ? 'CASH' : 'CREDIT',
              amountCents: amount,
              ...(cash ? { tenderedCents: amount } : {}),
            }),
            result: '{}',
            actor_id: actor.employeeId,
            device_id: actor.deviceId,
            recorded_at: now,
          })
          .execute();
      });
    }

    it('the database refuses each broken rule on its own, whoever writes the rows', async () => {
      // The hand-written transaction is accepted when nothing is wrong with it...
      const fine = await order(2500);
      await forge(fine);
      expect(await status(fine)).toBe('PAID');
      // ...so each refusal below is the rule named, not a broken fixture.
      const refused = async (
        wrong: Parameters<typeof forge>[1],
        message: RegExp,
        type: 'PICKUP' | 'DELIVERY' = 'PICKUP',
        state: OrderSnapshot['fulfillmentStatus'] = 'READY',
      ) => {
        const orderId = await order(2500, type, state);
        await expect(forge(orderId, wrong), String(message)).rejects.toThrow(message);
        expect(await status(orderId)).toBe('UNPAID');
        expect(await payments(orderId)).toEqual([]);
      };
      await refused({ amountCents: 2499 }, /whole balance/);
      await refused({ commandOrderId: fine }, /match its command/);
      await refused({ journalSourceId: systemIdGen.next() }, /match its journal/);
      await refused({ eventPaymentId: systemIdGen.next() }, /matching payment event/);
      // Counter cash on a delivery whose driver has left with it (Q-83, Q-88), and a payment
      // on an order that is closed.
      const out = await order(2500, 'DELIVERY');
      await departFor(db, clock, location, out, actor);
      await expect(forge(out, { tender: 'CASH' })).rejects.toThrow(/matching payment event/);
      expect(await status(out)).toBe('UNPAID');
      // Planned for a driver who has not left: the database lets the counter take it (Q-88).
      const planned = await order(2500, 'DELIVERY');
      await planFor(db, clock, location, planned, actor);
      await forge(planned, { tender: 'CASH' });
      expect(await status(planned)).toBe('PAID');
      await refused({}, /matching payment event/, 'PICKUP', 'CANCELLED');
      await refused({}, /matching payment event/, 'PICKUP', 'COMPLETED');
      // Counter cash on a pickup order is fine by the same hand, and on a delivery on no run.
      const cashOrder = await order(2500);
      await forge(cashOrder, { tender: 'CASH' });
      expect(await status(cashOrder)).toBe('PAID');
      const offRun = await order(2500, 'DELIVERY');
      await forge(offRun, { tender: 'CASH' });
      expect(await status(offRun)).toBe('PAID');
    });

    it('another employee or terminal using the same key gets nobody else`s record', async () => {
      const orderId = await order(1200);
      const key = systemIdGen.next();
      const request = {
        orderId,
        expectedRevision: 1,
        tender: 'CREDIT' as const,
        amountCents: 1200,
      };
      const saved = await tenders.record(location, request, context(key));
      await expect(
        tenders.record(location, request, {
          actor: { employeeId: systemIdGen.next(), deviceId: actor.deviceId },
          key,
          canRecord: true,
        }),
      ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
      expect(await tenders.record(location, request, context(key))).toEqual(saved);
      expect(await payments(orderId)).toHaveLength(1);
    });

    it('a payment moves only money: nothing for the kitchen to make or print', () => {
      const paid = {
        paymentId: systemIdGen.next(),
        amountCents: 1,
        capturedCents: 1,
        totalCents: 1,
      };
      expect(movesOnlyMoney([{ type: 'OrderCashCaptured', ...paid }])).toBe(true);
      expect(movesOnlyMoney([{ type: 'OrderExternalCardRecorded', ...paid }])).toBe(true);
      expect(movesOnlyMoney([{ type: 'OrderCardCaptured', ...paid }])).toBe(true);
      expect(movesOnlyMoney([{ type: 'OrderCardRefunded' }])).toBe(true);
      expect(movesOnlyMoney([{ type: 'OrderPaymentReversed' }])).toBe(true);
      expect(movesOnlyMoney([{ type: 'OrderExternalCardRecorded' }, { type: 'OrderFired' }])).toBe(
        false,
      );
      expect(movesOnlyMoney([{ type: 'OrderFired' }])).toBe(false);
      expect(movesOnlyMoney([])).toBe(false);
    });

    it('the database itself refuses a payment row without its command, journal and order event', async () => {
      const orderId = await order(2500);
      const saved = await tenders.record(
        location,
        { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 2500 },
        context(),
      );
      const real = await db
        .selectFrom('payments')
        .selectAll()
        .where('id', '=', saved.paymentId)
        .executeTakeFirstOrThrow();
      // A copy of a real row for another order: its command, journal and event are not its own.
      const other = await order(2500);
      await expect(
        db
          .insertInto('payments')
          .values({
            ...real,
            id: systemIdGen.next(),
            order_id: other,
            command_id: real.command_id,
            journal_id: real.journal_id,
            created_txid: undefined,
          })
          .execute(),
      ).rejects.toThrow();
      expect(await status(other)).toBe('UNPAID');
      // Recorded payments cannot be edited or removed afterwards.
      await expect(
        db
          .updateTable('payments')
          .set({ amount_cents: 1 })
          .where('id', '=', saved.paymentId)
          .execute(),
      ).rejects.toThrow();
      await expect(
        db.deleteFrom('payments').where('id', '=', saved.paymentId).execute(),
      ).rejects.toThrow();
    });
  },
);
