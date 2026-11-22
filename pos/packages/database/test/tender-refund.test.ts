import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
import { TenderStore } from '../src/accounting/tender';
import { TenderCorrectionStore } from '../src/accounting/tender-correction';
import { TenderRefundStore } from '../src/accounting/tender-refund';

import { DailyCloseStore } from '../src/reports/daily-close';
import { BusinessDayStore } from '../src/reports/business-day';
import { JournalExportStore } from '../src/reports/journal';
import { OutboxQueue } from '../src/outbox/queue';
import { movesOnlyMoney } from '../src/production/routing';
import { sql } from 'kysely';
import { ConfirmedCardStore } from '../src/accounting/confirmed-card';

const base = testDatabaseBaseUrl();
describe.skipIf(!base)('recorded tender refunds', () => {
  let db: Db, url: string;
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_tender_refund');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });
  async function fixture(
    tender: 'CASH' | 'CREDIT' = 'CASH',
    type: 'PICKUP' | 'DELIVERY' = 'PICKUP',
    complete = true,
    mixedReader = false,
  ) {
    const locationId = systemIdGen.next(),
      clock = fakeClock('2026-11-10T20:00:00Z');
    const actor = { deviceId: systemIdGen.next(), employeeId: systemIdGen.next() };
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: locationId,
        name: 'Synthetic correction',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    await db
      .insertInto('devices')
      .values({
        id: actor.deviceId,
        location_id: locationId,
        kind: 'TERMINAL',
        name: 'Synthetic correction',
        token_hash: actor.deviceId,
      })
      .execute();
    await db
      .insertInto('employees')
      .values({
        id: actor.employeeId,
        location_id: locationId,
        display_name: 'Synthetic manager',
        role_id: 'MANAGER',
        pin_hash: 'fixture',
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(locationId, placeholderMenuInput(locationId), { updatedBy: null });
    const menuId = (await menus.publish(locationId)).id;
    const orders = new OrderStore(db, clock, systemIdGen),
      tenders = new TenderStore(db, clock, systemIdGen);
    const snapshot: OrderSnapshot = {
      id: systemIdGen.next(),
      locationId,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type },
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
            unitCents: 2189,
            extendedCents: 2189,
            discountCents: 0,
            taxableCents: 2189,
            toppingCount: 0,
            kitchen: { name: 'Synthetic item', modifiers: [] },
          },
        ],
        adjustments: [],
        fees: [],
        taxes: [],
        subtotalCents: 2189,
        discountCents: 0,
        feeCents: 0,
        taxCents: 0,
        totalCents: 2189,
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
          channel: 'COUNTER',
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        },
      ],
    });
    if (mixedReader)
      await new ConfirmedCardStore(db, clock, systemIdGen).record(
        locationId,
        {
          status: 'CAPTURED',
          orderId: snapshot.id,
          expectedRevision: 1,
          providerAccountId: 'synthetic-old-reader',
          providerRef: systemIdGen.next(),
          amountCents: 500,
          tipCents: 0,
          capturedAt: clock.nowIso(),
        },
        { actor },
      );
    const receipt = await tenders.record(
      locationId,
      {
        orderId: snapshot.id,
        expectedRevision: mixedReader ? 2 : 1,
        tender,
        amountCents: mixedReader ? 1689 : 2189,
        ...(tender === 'CASH' ? { tenderedCents: 3000 } : {}),
      },
      { actor, key: systemIdGen.next(), canRecord: true },
    );
    if (complete) {
      const paid = await orders.get(snapshot.id);
      if (!paid) throw new Error('Missing fixture');
      await orders.revise(snapshot.id, paid.revision, {
        snapshot: { ...paid, revision: paid.revision + 1, fulfillmentStatus: 'COMPLETED' },
        actor,
        occurredAt: clock.now(),
        events: [{ type: 'OrderCompleted' }],
      });
    }
    const store = new TenderRefundStore(db, clock, systemIdGen);
    const request = {
      paymentId: receipt.paymentId,
      orderId: snapshot.id,
      expectedRevision: (complete ? 3 : 2) + (mixedReader ? 1 : 0),
      amountCents: 500,
      reason: 'Synthetic wrong button correction',
    };
    const context = { actor, key: systemIdGen.next(), canRefund: true };
    return {
      locationId,
      clock,
      actor,
      orders,
      tenders,
      store,
      request,
      context,
      payments: () =>
        db.selectFrom('payments').selectAll().where('order_id', '=', snapshot.id).execute(),
      refund: () => store.refund(locationId, request, context),
    };
  }

  it('records partial then full money returned, preserving the sale and capture; exact replay survives reconnect', async () => {
    const f = await fixture();
    const before = await f.orders.get(f.request.orderId);
    const payments = await f.payments();
    const first = await f.refund();
    expect(first).toMatchObject({
      tender: 'CASH',
      amountCents: 500,
      remainingCents: 1689,
      orderRevision: 4,
    });
    expect(await f.orders.get(f.request.orderId)).toMatchObject({
      quote: before?.quote,
      fulfillmentStatus: 'COMPLETED',
      paymentStatus: 'PARTIALLY_REFUNDED',
    });
    const other = createDb({ connectionString: url });
    try {
      expect(
        await new TenderRefundStore(other, f.clock, systemIdGen).refund(
          f.locationId,
          f.request,
          f.context,
        ),
      ).toEqual(first);
    } finally {
      await other.destroy();
    }
    expect(
      await f.store.refund(
        f.locationId,
        { ...f.request, expectedRevision: 4, amountCents: 1689 },
        { ...f.context, key: systemIdGen.next() },
      ),
    ).toMatchObject({ remainingCents: 0, orderRevision: 5 });
    expect((await f.orders.get(f.request.orderId))?.paymentStatus).toBe('REFUNDED');
    expect(await f.payments()).toEqual(payments);
  });
  it('a cash refund at the register`s terminal opens its drawer once; a credit refund does not (R-74)', async () => {
    const opens = (locationId: string) =>
      db
        .selectFrom('drawer_opens')
        .select(['reason', 'payment_id', 'employee_id', 'device_id', 'printer_id'])
        .where('location_id', '=', locationId)
        .where('reason', '=', 'CASH_RETURNED')
        .execute();
    const withDrawer = async (locationId: string, deviceId: string) => {
      const printer = systemIdGen.next();
      await db
        .insertInto('printers')
        .values({
          id: printer,
          location_id: locationId,
          name: 'Receipt',
          profile: 'escpos',
          transport: 'TCP',
          host: '192.0.2.10',
          port: 9100,
          enabled: true,
        })
        .execute();
      await db
        .updateTable('devices')
        .set({ drawer_printer_id: printer })
        .where('id', '=', deviceId)
        .execute();
      return printer;
    };
    const f = await fixture();
    const printer = await withDrawer(f.locationId, f.actor.deviceId);
    const saved = await f.refund();
    const expected = [
      {
        reason: 'CASH_RETURNED',
        payment_id: f.request.paymentId,
        employee_id: f.actor.employeeId,
        device_id: f.actor.deviceId,
        printer_id: printer,
      },
    ];
    expect(await opens(f.locationId)).toEqual(expected);
    // The same press again is the same refund: no second opening.
    expect(await f.refund()).toEqual(saved);
    expect(await opens(f.locationId)).toEqual(expected);
    // A second, partial cash refund opens it again: new money out of the register.
    await f.store.refund(
      f.locationId,
      { ...f.request, expectedRevision: 4, amountCents: 100 },
      { ...f.context, key: systemIdGen.next() },
    );
    expect(await opens(f.locationId)).toHaveLength(2);
    // Credit goes back on the card terminal: the drawer stays shut.
    const credit = await fixture('CREDIT');
    await withDrawer(credit.locationId, credit.actor.deviceId);
    await credit.refund();
    expect(await opens(credit.locationId)).toEqual([]);
  });

  it('the payment record lists each refund and what can still be refunded (M6-T06c2)', async () => {
    const f = await fixture();
    const tenders = new TenderStore(db, f.clock, systemIdGen);
    const list = async () => (await tenders.forOrder(f.locationId, f.request.orderId))?.payments;
    // A completed, paid order: nothing to undo any more, the whole payment can be refunded.
    expect(await list()).toMatchObject([
      { amountCents: 2189, canUndo: false, canRefund: true, refundedCents: 0, refunds: [] },
    ]);
    const first = await f.refund();
    expect(await list()).toMatchObject([
      {
        canRefund: true,
        refundedCents: 500,
        refunds: [
          {
            refundId: first.refundId,
            amountCents: 500,
            reason: f.request.reason,
            refundedAt: f.clock.now().toISOString(),
          },
        ],
      },
    ]);
    await f.store.refund(
      f.locationId,
      { ...f.request, expectedRevision: 4, amountCents: 1689 },
      { ...f.context, key: systemIdGen.next() },
    );
    const done = await list();
    expect(done).toMatchObject([{ canRefund: false, refundedCents: 2189 }]);
    expect(done?.[0]?.refunds.map((r) => r.amountCents)).toEqual([500, 1689]);
    // An order still in the shop is undone, not refunded; a mixed reader order is neither.
    const open = await fixture('CASH', 'PICKUP', false);
    expect(
      (
        await new TenderStore(db, open.clock, systemIdGen).forOrder(
          open.locationId,
          open.request.orderId,
        )
      )?.payments,
    ).toMatchObject([{ canUndo: true, canRefund: false }]);
    const mixed = await fixture('CASH', 'PICKUP', true, true);
    const mixedList = (
      await new TenderStore(db, mixed.clock, systemIdGen).forOrder(
        mixed.locationId,
        mixed.request.orderId,
      )
    )?.payments;
    expect(mixedList?.some((p) => p.canRefund)).toBe(false);
  });

  it('uses the corrected effective tender and includes refunds once in daily close', async () => {
    const f = await fixture();
    await new TenderCorrectionStore(db, f.clock, systemIdGen).correct(
      f.locationId,
      {
        paymentId: f.request.paymentId,
        orderId: f.request.orderId,
        expectedRevision: 3,
        tender: 'CREDIT',
        reason: 'Synthetic correction',
      },
      { actor: f.actor, key: systemIdGen.next(), canCorrect: true },
    );
    expect(
      await f.store.refund(f.locationId, { ...f.request, expectedRevision: 4 }, f.context),
    ).toMatchObject({ tender: 'CREDIT' });
    const report = await new DailyCloseStore(db).preview(f.locationId, '2026-11-10', f.clock.now());
    expect(report.totals.tenders.credit).toMatchObject({ netCents: 1689, refundedCents: 500 });
    expect(report.totals.tenders.cash.netCents).toBe(0);
  });
  it('refuses unauthorized, cross-location, stale, changed-key and excess refunds without side effects', async () => {
    const f = await fixture();
    await expect(
      f.store.refund(f.locationId, f.request, { ...f.context, canRefund: false }),
    ).rejects.toMatchObject({ kind: 'FORBIDDEN' });
    await expect(f.store.refund(systemIdGen.next(), f.request, f.context)).rejects.toMatchObject({
      kind: 'NOT_FOUND',
    });
    await expect(
      f.store.refund(f.locationId, { ...f.request, expectedRevision: 2 }, f.context),
    ).rejects.toMatchObject({ kind: 'CONFLICT' });
    await expect(
      f.store.refund(f.locationId, { ...f.request, amountCents: 2190 }, f.context),
    ).rejects.toMatchObject({ kind: 'AMOUNT_EXCEEDED' });
    await f.refund();
    await expect(
      f.store.refund(f.locationId, { ...f.request, amountCents: 499 }, f.context),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
  });
  it('serializes simultaneous refunds so they cannot spend the same remaining cents', async () => {
    const f = await fixture('CREDIT');
    const results = await Promise.allSettled(
      [1, 2].map(() =>
        f.store.refund(
          f.locationId,
          { ...f.request, amountCents: 1500 },
          { ...f.context, key: systemIdGen.next() },
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    await expect(
      f.store.refund(
        f.locationId,
        { ...f.request, expectedRevision: 4, amountCents: 690 },
        { ...f.context, key: systemIdGen.next() },
      ),
    ).rejects.toMatchObject({ kind: 'AMOUNT_EXCEEDED' });
  });
  it('requires a completed order and refuses direct mutation of a recorded refund', async () => {
    const open = await fixture('CASH', 'PICKUP', false);
    await expect(open.refund()).rejects.toMatchObject({ kind: 'NOT_REFUNDABLE' });
    const f = await fixture();
    const result = await f.refund();
    await expect(
      db
        .updateTable('tender_refunds')
        .set({ amount_cents: 1 })
        .where('id', '=', result.refundId)
        .execute(),
    ).rejects.toThrow();
    await expect(
      db.deleteFrom('tender_refunds').where('id', '=', result.refundId).execute(),
    ).rejects.toThrow();
  });
  it('a closed day rejects a new refund but permits exact replay; next-day refund leaves the frozen sale intact', async () => {
    const f = await fixture();
    const first = await f.refund();
    const days = new BusinessDayStore(db, f.clock, systemIdGen);
    const review = await days.review(f.locationId, '2026-11-10');
    const closed = await days.close(
      f.locationId,
      { businessDate: '2026-11-10', reviewToken: review.reviewToken },
      { actor: f.actor, key: systemIdGen.next(), canClose: true },
    );
    expect(await f.refund()).toEqual(first);
    await expect(
      f.store.refund(
        f.locationId,
        { ...f.request, expectedRevision: 4 },
        { ...f.context, key: systemIdGen.next() },
      ),
    ).rejects.toMatchObject({ code: 'PBD01' });
    f.clock.set('2026-11-11T20:00:00Z');
    await f.store.refund(
      f.locationId,
      { ...f.request, expectedRevision: 4 },
      { ...f.context, key: systemIdGen.next() },
    );
    expect((await days.review(f.locationId, '2026-11-10')).report).toEqual(closed.report);
    const today = await new DailyCloseStore(db).preview(f.locationId, '2026-11-11', f.clock.now());
    expect(today.totals.tenders.cash).toMatchObject({
      receivedCents: 0,
      refundedCents: 500,
      netCents: -500,
    });
    expect(today.totals.sales.orders).toBe(0);
    expect(today.totals.earlierOrderChanges.orders).toBe(0);
    expect(today.totals.register.movementCents).toBe(-500);
    const journal = await new JournalExportStore(db).export(
      f.locationId,
      { from: '2026-11-11', to: '2026-11-11' },
      new Date('2026-11-12T05:00:00Z'),
    );
    expect(journal.days[0]?.entry.lines).toHaveLength(2);
    // The money line names its source; the refund expense line names the affected order.
    expect(journal.days[0]?.entry.lines).toEqual(
      expect.arrayContaining([
        { account: 'CASH', debitCents: 0, creditCents: 500, memo: '1 recorded refund' },
        { account: 'REFUNDS', debitCents: 500, creditCents: 0, memo: '1 order' },
      ]),
    );
  });
  it('rolls back every refund fact if publication fails, then safely retries', async () => {
    const f = await fixture();
    const original = OutboxQueue.enqueue.bind(OutboxQueue);
    const spy = vi.spyOn(OutboxQueue, 'enqueue').mockImplementation((trx, input) => {
      if (input.eventType === 'tender.refunded') throw new Error('Synthetic publication failure');
      return original(trx, input);
    });
    try {
      await expect(f.refund()).rejects.toThrow('Synthetic publication failure');
    } finally {
      spy.mockRestore();
    }
    expect((await f.orders.get(f.request.orderId))?.revision).toBe(3);
    expect(
      await db
        .selectFrom('tender_refunds')
        .selectAll()
        .where('order_id', '=', f.request.orderId)
        .execute(),
    ).toEqual([]);
    expect(await f.refund()).toMatchObject({ remainingCents: 1689 });
  });
  it.each(['sale', 'status', 'event', 'projection'] as const)(
    'database rejects a tampered %s even if application validation is bypassed',
    async (fault) => {
      const f = await fixture();
      const original = f.orders.reviseInTransaction.bind(f.orders);
      const spy = vi
        .spyOn(OrderStore.prototype, 'reviseInTransaction')
        .mockImplementation(async (trx, id, revision, input) => {
          const changed = { ...input, snapshot: { ...input.snapshot } };
          if (fault === 'sale') changed.snapshot.fulfillmentStatus = 'READY';
          if (fault === 'status') changed.snapshot.paymentStatus = 'PAID';
          if (fault === 'event') changed.events = [{ type: 'OrderCompleted' }];
          const result = await original(trx, id, revision, changed);
          if (fault === 'projection')
            await sql`UPDATE orders SET revision=${revision}, payment_status='PAID' WHERE id=${id}`.execute(
              trx,
            );
          return result;
        });
      try {
        await expect(f.refund()).rejects.toThrow(/refund/i);
      } finally {
        spy.mockRestore();
      }
      expect((await f.orders.get(f.request.orderId))?.revision).toBe(3);
    },
  );
  it('accepts a completed externally paid delivery without touching driver accounts or kitchen work', async () => {
    const f = await fixture('CREDIT', 'DELIVERY');
    await f.refund();
    const events = await db
      .selectFrom('order_events')
      .select('type')
      .where('order_id', '=', f.request.orderId)
      .where('revision', '=', 4)
      .execute();
    expect(movesOnlyMoney(events)).toBe(true);
  });
  it('refuses mixed legacy reader/recorded payments until their combined refund flow is supported', async () => {
    const f = await fixture('CREDIT', 'PICKUP', true, true);
    await expect(f.refund()).rejects.toMatchObject({ kind: 'NOT_REFUNDABLE' });
  });
  it.each(['orderId', 'paymentId', 'expectedRevision', 'amountCents'])(
    'database rejects a refund command missing %s',
    async (field) => {
      const f = await fixture();
      await sql`CREATE OR REPLACE FUNCTION test_refund_command_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.type='REFUND_TENDER' THEN NEW.request:=NEW.request - TG_ARGV[0]; END IF; RETURN NEW; END $$`.execute(
        db,
      );
      await sql
        .raw(
          `CREATE TRIGGER test_refund_command_fault BEFORE INSERT ON money_commands FOR EACH ROW EXECUTE FUNCTION test_refund_command_fault('${field}')`,
        )
        .execute(db);
      try {
        await expect(f.refund()).rejects.toThrow(/matching money command/);
      } finally {
        await sql`DROP TRIGGER test_refund_command_fault ON money_commands; DROP FUNCTION test_refund_command_fault()`.execute(
          db,
        );
      }
    },
  );
  it('refuses a second refund event appended after the original transaction committed', async () => {
    const f = await fixture();
    await f.refund();
    const event = await db
      .selectFrom('order_events')
      .selectAll()
      .where('order_id', '=', f.request.orderId)
      .where('revision', '=', 4)
      .executeTakeFirstOrThrow();
    await expect(
      db
        .insertInto('order_events')
        .values({
          ...event,
          id: systemIdGen.next(),
          seq: event.seq + 1,
          payload: JSON.stringify(event.payload),
        })
        .execute(),
    ).rejects.toThrow(/refund/i);
  });
});
