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
import { TenderStore } from '../src/accounting/tender';
import { TenderRefundStore } from '../src/accounting/tender-refund';
import { DailyCloseStore } from '../src/reports/daily-close';
import { CustomerStore } from '../src/customers/store';
import { PrivacyStore } from '../src/customers/privacy';
import { LoyaltyStore } from '../src/customers/loyalty';

/**
 * M8-T10a loyalty points ledger against PostgreSQL: off by default, consent, settle once
 * (also concurrently), hand-worked points with a discount and partial refunds, the clamp at
 * zero, append-only entries, erasure and export, the audited settings, and that settling
 * points changes no order, payment, money-ledger row or the daily close.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('loyalty points ledger (M8-T10a)', () => {
  let db: Db, url: string;
  beforeAll(async () => {
    url = await ensureTestDatabase(base ?? '', 'cassidys_test_loyalty');
    db = createDb({ connectionString: url });
    await resetAndMigrate(db);
  });
  afterAll(async () => {
    await db.destroy();
  });

  /** A shop with one manager, one customer and a menu. */
  async function shop() {
    const locationId = systemIdGen.next();
    const clock = fakeClock('2026-11-10T20:00:00Z');
    const actor = { deviceId: systemIdGen.next(), employeeId: systemIdGen.next() };
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: locationId,
        name: 'Loyalty shop',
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
        name: 'Counter',
        token_hash: actor.deviceId,
      })
      .execute();
    await db
      .insertInto('employees')
      .values({
        id: actor.employeeId,
        location_id: locationId,
        display_name: 'Manager',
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
    const customerId = systemIdGen.next();
    await new CustomerStore(db, clock, systemIdGen).save({
      id: customerId,
      locationId,
      expectedVersion: 0,
      key: `fixture-${customerId}`,
      actor,
      details: {
        name: 'Dana Points',
        notes: '',
        flags: [],
        phones: [{ id: systemIdGen.next(), label: 'Cell', number: '+18315550177', primary: true }],
        addresses: [],
      },
    });
    const loyalty = new LoyaltyStore(db, clock, systemIdGen);
    const orders = new OrderStore(db, clock, systemIdGen);
    const tenders = new TenderStore(db, clock, systemIdGen);
    const refunds = new TenderRefundStore(db, clock, systemIdGen);
    const on = (pointsPerDollar = 1) =>
      loyalty.saveSettings(locationId, { enabled: true, pointsPerDollar }, actor);
    const join = () => loyalty.setMembership(locationId, customerId, 'JOIN', actor);

    /**
     * A paid, completed counter order for the customer. `subtotal`, `discount` and `tax` in
     * cents; the total is subtotal − discount + tax. Returns the order and its payment.
     */
    async function completedOrder(
      subtotal: number,
      discount = 0,
      tax = 0,
      withCustomer = true,
    ): Promise<{ orderId: string; paymentId: string; total: number; revision: number }> {
      const total = subtotal - discount + tax;
      const snapshot: OrderSnapshot = {
        id: systemIdGen.next(),
        locationId,
        revision: 1,
        channel: 'COUNTER',
        fulfillment: { type: 'PICKUP' },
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
        ...(withCustomer
          ? { customer: { customerId, customerVersion: 1, name: 'Dana Points', flags: [] } }
          : {}),
        quote: {
          ok: true,
          menuVersionId: menuId,
          lines: [
            {
              lineId: 'l1',
              itemId: 'synthetic',
              itemName: 'Synthetic pizza',
              variantId: 'regular',
              variantName: 'Regular',
              sizeKey: 'regular',
              quantity: 1,
              taxCategoryId: 'food',
              components: [],
              unitCents: subtotal,
              extendedCents: subtotal,
              discountCents: discount,
              taxableCents: subtotal - discount,
              toppingCount: 0,
              kitchen: { name: 'Synthetic pizza', modifiers: [] },
            },
          ],
          adjustments: [],
          fees: [],
          taxes: [],
          subtotalCents: subtotal,
          discountCents: discount,
          feeCents: 0,
          taxCents: tax,
          totalCents: total,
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
      const receipt = await tenders.record(
        locationId,
        {
          orderId: snapshot.id,
          expectedRevision: 1,
          tender: 'CASH',
          amountCents: total,
          tenderedCents: total,
        },
        { actor, key: systemIdGen.next(), canRecord: true },
      );
      const paid = await orders.get(snapshot.id);
      if (!paid) throw new Error('Missing fixture');
      await orders.revise(snapshot.id, paid.revision, {
        snapshot: { ...paid, revision: paid.revision + 1, fulfillmentStatus: 'COMPLETED' },
        actor,
        occurredAt: clock.now(),
        events: [{ type: 'OrderCompleted' }],
      });
      return { orderId: snapshot.id, paymentId: receipt.paymentId, total, revision: 3 };
    }

    /** Record money returned on the order; returns the order's next revision. */
    async function refund(
      order: { orderId: string; paymentId: string },
      revision: number,
      amountCents: number,
    ): Promise<{ refundId: string; revision: number }> {
      const result = await refunds.refund(
        locationId,
        {
          paymentId: order.paymentId,
          orderId: order.orderId,
          expectedRevision: revision,
          amountCents,
          reason: 'Customer complaint',
        },
        { actor, key: systemIdGen.next(), canRefund: true },
      );
      return { refundId: result.refundId, revision: result.orderRevision };
    }
    /** A manager cancels the order after the sale (Q-81); returns the next revision. */
    async function cancelAfterSale(orderId: string): Promise<number> {
      const o = await orders.get(orderId);
      if (!o) throw new Error('Missing fixture');
      await orders.revise(orderId, o.revision, {
        snapshot: { ...o, revision: o.revision + 1, fulfillmentStatus: 'CANCELLED' },
        actor,
        occurredAt: clock.now(),
        events: [
          {
            type: 'OrderCancelledAfterSale',
            reason: 'Customer complaint',
            // Every order here is cancelled from COMPLETED (only a completed order earns).
            from: 'COMPLETED',
            approvedBy: actor.employeeId,
          },
        ],
      });
      return o.revision + 1;
    }
    return {
      locationId,
      clock,
      actor,
      customerId,
      loyalty,
      orders,
      tenders,
      on,
      join,
      completedOrder,
      cancelAfterSale,
      refund,
      balance: async () => (await loyalty.account(locationId, customerId))?.balance,
    };
  }

  it('is off by default: a joined customer earns nothing until a manager switches it on', async () => {
    const s = await shop();
    expect(await s.loyalty.settings(s.locationId)).toEqual({ enabled: false, pointsPerDollar: 1 });
    await s.join();
    const order = await s.completedOrder(2399);
    expect(await s.loyalty.settle(s.locationId, order.orderId)).toMatchObject({
      outcome: 'OFF',
      written: [],
      balance: 0,
    });
    expect(await s.balance()).toBe(0);
    // Switched on later, the same order earns once it is settled.
    await s.on();
    expect(await s.loyalty.settle(s.locationId, order.orderId)).toMatchObject({
      outcome: 'EARNED',
      balance: 23,
    });
  });

  it('a customer who has not joined, joined after the order, or left earns nothing', async () => {
    const s = await shop();
    await s.on();
    const before = await s.completedOrder(2399);
    expect((await s.loyalty.settle(s.locationId, before.orderId)).outcome).toBe('NOT_JOINED');
    // Joining afterwards does not earn on an order completed before the yes.
    s.clock.advance(60_000);
    await s.join();
    expect((await s.loyalty.settle(s.locationId, before.orderId)).outcome).toBe('NOT_JOINED');
    // A member earns; after leaving, a new order earns nothing and the history stays.
    s.clock.advance(60_000);
    const member = await s.completedOrder(1500);
    expect((await s.loyalty.settle(s.locationId, member.orderId)).outcome).toBe('EARNED');
    s.clock.advance(60_000);
    const left = await s.loyalty.setMembership(s.locationId, s.customerId, 'LEAVE', s.actor);
    expect(left).toMatchObject({ member: false, joinedAt: null, balance: 15 });
    expect(left.entries).toHaveLength(1);
    expect(left.memberships.map((m) => m.action)).toEqual(['LEAVE', 'JOIN']);
    expect(left.memberships[0]).toMatchObject({ employeeId: s.actor.employeeId });
    s.clock.advance(60_000);
    const after = await s.completedOrder(5000);
    expect((await s.loyalty.settle(s.locationId, after.orderId)).outcome).toBe('NOT_JOINED');
    // An order with no customer.
    const anonymous = await s.completedOrder(5000, 0, 0, false);
    expect(await s.loyalty.settle(s.locationId, anonymous.orderId)).toMatchObject({
      outcome: 'NO_CUSTOMER',
      customerId: null,
      balance: null,
    });
    expect(await s.balance()).toBe(15);
  });

  it('pressing join twice records one yes', async () => {
    const s = await shop();
    await s.join();
    const again = await s.join();
    expect(again.memberships).toHaveLength(1);
    expect(again.member).toBe(true);
  });

  it('settling twice earns once, also when two hubs settle at the same moment', async () => {
    const s = await shop();
    await s.on();
    await s.join();
    const order = await s.completedOrder(2399);
    const first = await s.loyalty.settle(s.locationId, order.orderId);
    expect(first.outcome).toBe('EARNED');
    expect(first.written).toMatchObject([
      { kind: 'EARN', points: 23, baseCents: 2399, pointsPerDollar: 1, orderId: order.orderId },
    ]);
    expect(await s.loyalty.settle(s.locationId, order.orderId)).toMatchObject({
      outcome: 'ALREADY_EARNED',
      written: [],
      balance: 23,
    });

    const other = await s.completedOrder(4210);
    const dbs = [createDb({ connectionString: url }), createDb({ connectionString: url })];
    try {
      const results = await Promise.all(
        dbs.map((d) =>
          new LoyaltyStore(d, s.clock, systemIdGen).settle(s.locationId, other.orderId),
        ),
      );
      expect(results.map((r) => r.outcome).sort()).toEqual(['ALREADY_EARNED', 'EARNED']);
    } finally {
      await Promise.all(dbs.map((d) => d.destroy()));
    }
    const earns = await db
      .selectFrom('loyalty_entries')
      .select('points')
      .where('order_id', '=', other.orderId)
      .execute();
    expect(earns).toEqual([{ points: 42 }]);
    expect(await s.balance()).toBe(65);
  });

  it('earns the exact points worked by hand, and partial refunds take back in proportion', async () => {
    const s = await shop();
    await s.on();
    await s.join();
    // $30.00 food, $4.50 off, $1.88 tax: earns on $25.50 = 25 points; total $27.38.
    const order = await s.completedOrder(3000, 450, 188);
    expect(order.total).toBe(2738);
    expect((await s.loyalty.settle(s.locationId, order.orderId)).written).toMatchObject([
      { kind: 'EARN', points: 25, baseCents: 2550, orderTotalCents: 2738 },
    ]);
    // $10.00 back: the customer keeps floor(25 × 1738 / 2738) = 15, so 10 go back.
    const r1 = await s.refund(order, order.revision, 1000);
    const afterFirst = await s.loyalty.settle(s.locationId, order.orderId);
    expect(afterFirst).toMatchObject({ outcome: 'ALREADY_EARNED', balance: 15 });
    expect(afterFirst.written).toMatchObject([
      {
        kind: 'REVERSE',
        points: -10,
        refundId: r1.refundId,
        refundCents: 1000,
        orderTotalCents: 2738,
        clampedPoints: 0,
      },
    ]);
    // Settling again takes nothing more.
    expect((await s.loyalty.settle(s.locationId, order.orderId)).written).toEqual([]);
    // The other $17.38: everything left goes back.
    await s.refund(order, r1.revision, 1738);
    expect((await s.loyalty.settle(s.locationId, order.orderId)).written).toMatchObject([
      { kind: 'REVERSE', points: -15, refundCents: 1738 },
    ]);
    expect(await s.balance()).toBe(0);

    // 2 points per dollar on $23.99: 46. One cent back: keeps floor(46 × 2398 / 2399) = 45.
    await s.on(2);
    const second = await s.completedOrder(2399);
    expect((await s.loyalty.settle(s.locationId, second.orderId)).written).toMatchObject([
      { kind: 'EARN', points: 46, pointsPerDollar: 2 },
    ]);
    await s.refund(second, second.revision, 1);
    expect((await s.loyalty.settle(s.locationId, second.orderId)).written).toMatchObject([
      { kind: 'REVERSE', points: -1 },
    ]);
    expect(await s.balance()).toBe(45);
    // Under a dollar after the discount: nothing to earn.
    const small = await s.completedOrder(1050, 999);
    expect((await s.loyalty.settle(s.locationId, small.orderId)).outcome).toBe('NOTHING_TO_EARN');
  });

  it('a reversal never takes the balance below zero and records the clamp', async () => {
    const s = await shop();
    await s.on();
    await s.join();
    const order = await s.completedOrder(3000, 450, 188);
    await s.loyalty.settle(s.locationId, order.orderId);
    await s.loyalty.adjust(
      s.locationId,
      s.customerId,
      { points: -21, reason: 'Entered twice by mistake' },
      s.actor,
      'adjust-1',
    );
    expect(await s.balance()).toBe(4);
    await s.refund(order, order.revision, 2738);
    const settled = await s.loyalty.settle(s.locationId, order.orderId);
    expect(settled.written).toMatchObject([{ kind: 'REVERSE', points: -4, clampedPoints: 21 }]);
    expect(settled.balance).toBe(0);
    // The database refuses anything that would go below zero, whatever wrote it.
    await expect(
      sql`INSERT INTO loyalty_entries (id, location_id, customer_id, kind, points, reason,
          employee_id, request_key, created_at)
        VALUES (${systemIdGen.next()}, ${s.locationId}, ${s.customerId}, 'ADJUST', -1, 'x',
          ${s.actor.employeeId}, 'raw-1', now())`.execute(db),
    ).rejects.toThrow(/below zero/);
    await expect(
      s.loyalty.adjust(s.locationId, s.customerId, { points: -1, reason: 'x' }, s.actor, 'a-2'),
    ).rejects.toMatchObject({ kind: 'BALANCE_TOO_LOW' });
  });

  it('a correction is written once per request key and goes on the audit log', async () => {
    const s = await shop();
    await expect(
      s.loyalty.adjust(
        s.locationId,
        s.customerId,
        { points: 5, reason: 'Goodwill' },
        s.actor,
        'k0',
      ),
    ).rejects.toMatchObject({ kind: 'NOT_JOINED' });
    await s.join();
    const first = await s.loyalty.adjust(
      s.locationId,
      s.customerId,
      { points: 5, reason: 'Goodwill' },
      s.actor,
      'k1',
    );
    const again = await s.loyalty.adjust(
      s.locationId,
      s.customerId,
      { points: 5, reason: 'Goodwill' },
      s.actor,
      'k1',
    );
    expect(first.created).toBe(true);
    expect(again).toMatchObject({ created: false, entry: { id: first.entry.id } });
    expect(again.account.balance).toBe(5);
    expect(first.entry).toMatchObject({
      kind: 'ADJUST',
      points: 5,
      reason: 'Goodwill',
      employeeId: s.actor.employeeId,
    });
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'target_id', 'reason', 'details', 'actor_employee_id'])
      .where('location_id', '=', s.locationId)
      .where('action', '=', 'LOYALTY_ADJUSTED')
      .execute();
    expect(audit).toEqual([
      {
        action: 'LOYALTY_ADJUSTED',
        target_id: s.customerId,
        // The typed reason stays on the entry (erased with the customer), not the audit log.
        reason: null,
        details: { entryId: first.entry.id, points: 5, balanceAfter: 5 },
        actor_employee_id: s.actor.employeeId,
      },
    ]);
  });

  it('entries and the consent log cannot be changed or removed; duplicates are refused', async () => {
    const s = await shop();
    await s.on();
    await s.join();
    const order = await s.completedOrder(3000, 450, 188);
    await s.loyalty.settle(s.locationId, order.orderId);
    const r = await s.refund(order, order.revision, 1000);
    await s.loyalty.settle(s.locationId, order.orderId);
    await expect(
      sql`UPDATE loyalty_entries SET points = 999 WHERE customer_id = ${s.customerId}`.execute(db),
    ).rejects.toThrow(/append-only/);
    await expect(
      sql`DELETE FROM loyalty_entries WHERE customer_id = ${s.customerId}`.execute(db),
    ).rejects.toThrow(/append-only/);
    await expect(
      sql`UPDATE loyalty_memberships SET action = 'LEAVE' WHERE customer_id = ${s.customerId}`.execute(
        db,
      ),
    ).rejects.toThrow(/append-only/);
    await expect(
      sql`DELETE FROM loyalty_memberships WHERE customer_id = ${s.customerId}`.execute(db),
    ).rejects.toThrow(/append-only/);
    // The erasure switch for another customer does not open this one's rows.
    await expect(
      db.transaction().execute(async (trx) => {
        await sql`SELECT set_config('cassidys.privacy_erasure', ${systemIdGen.next()}, true)`.execute(
          trx,
        );
        await sql`DELETE FROM loyalty_entries WHERE customer_id = ${s.customerId}`.execute(trx);
      }),
    ).rejects.toThrow(/append-only/);
    await expect(
      sql`INSERT INTO loyalty_entries (id, location_id, customer_id, kind, points, order_id,
          base_cents, points_per_dollar, created_at)
        VALUES (${systemIdGen.next()}, ${s.locationId}, ${s.customerId}, 'EARN', 25,
          ${order.orderId}, 2550, 1, now())`.execute(db),
    ).rejects.toThrow(/loyalty_one_earn_per_order/);
    await expect(
      sql`INSERT INTO loyalty_entries (id, location_id, customer_id, kind, points, order_id,
          refund_id, refund_cents, order_total_cents, created_at)
        VALUES (${systemIdGen.next()}, ${s.locationId}, ${s.customerId}, 'REVERSE', -1,
          ${order.orderId}, ${r.refundId}, 1000, 2738, now())`.execute(db),
    ).rejects.toThrow(/loyalty_one_reverse_per_refund/);
    expect(await s.balance()).toBe(15);
  });

  it('export lists the loyalty rows and erasure removes them', async () => {
    const s = await shop();
    await s.on();
    await s.join();
    const order = await s.completedOrder(2399);
    await s.loyalty.settle(s.locationId, order.orderId);
    await s.loyalty.adjust(
      s.locationId,
      s.customerId,
      { points: 7, reason: 'Birthday' },
      s.actor,
      'erase-k',
    );
    const privacy = new PrivacyStore(db, s.clock, systemIdGen);
    const exported = await privacy.export(s.locationId, s.customerId);
    expect(exported?.loyalty).toMatchObject({
      member: true,
      balance: 30,
      memberships: [{ action: 'JOIN', employeeId: s.actor.employeeId }],
      entries: [
        { kind: 'ADJUST', points: 7, reason: 'Birthday' },
        { kind: 'EARN', points: 23, orderId: order.orderId },
      ],
    });
    await privacy.erase({
      locationId: s.locationId,
      customerId: s.customerId,
      reason: 'CUSTOMER_REQUEST',
      actor: s.actor,
    });
    const left = async (table: 'loyalty_entries' | 'loyalty_memberships') =>
      (await db.selectFrom(table).select('id').where('customer_id', '=', s.customerId).execute())
        .length;
    expect(await left('loyalty_entries')).toBe(0);
    expect(await left('loyalty_memberships')).toBe(0);
    expect(await s.loyalty.account(s.locationId, s.customerId)).toBeUndefined();
    // The order stays, without the customer, and earns nobody anything.
    expect(await s.loyalty.settle(s.locationId, order.orderId)).toMatchObject({
      outcome: 'NO_CUSTOMER',
    });
    // Re-applying the erasure after a restore finds nothing and does not fail.
    expect(await privacy.reapply(s.locationId)).toBeGreaterThan(0);
  });

  it('the settings change is audited; an unchanged save writes nothing', async () => {
    const s = await shop();
    await s.on(3);
    await s.on(3);
    const audit = await db
      .selectFrom('audit_logs')
      .select(['action', 'details', 'actor_employee_id'])
      .where('location_id', '=', s.locationId)
      .where('action', '=', 'LOYALTY_SETTINGS_CHANGED')
      .execute();
    expect(audit).toEqual([
      {
        action: 'LOYALTY_SETTINGS_CHANGED',
        actor_employee_id: s.actor.employeeId,
        details: {
          before: { enabled: false, pointsPerDollar: 1 },
          after: { enabled: true, pointsPerDollar: 3 },
        },
      },
    ]);
  });

  it('the sweep settles recently completed and refunded orders', async () => {
    const s = await shop();
    await s.join();
    const order = await s.completedOrder(2399);
    // Off: the sweep earns nothing.
    expect(await s.loyalty.sweep(s.locationId, new Date('2026-11-10T00:00:00Z'))).toMatchObject({
      earned: 0,
    });
    await s.on();
    const since = new Date('2026-11-10T00:00:00Z');
    expect(await s.loyalty.sweep(s.locationId, since)).toEqual({
      orders: 1,
      earned: 1,
      reversed: 0,
    });
    expect(await s.loyalty.sweep(s.locationId, since)).toEqual({
      orders: 0,
      earned: 0,
      reversed: 0,
    });
    await s.refund(order, order.revision, 2399);
    // Switched off again: a refund still takes its points back.
    await s.loyalty.saveSettings(s.locationId, { enabled: false, pointsPerDollar: 1 }, s.actor);
    expect(await s.loyalty.sweep(s.locationId, since)).toEqual({
      orders: 1,
      earned: 0,
      reversed: 1,
    });
    expect(await s.balance()).toBe(0);
  });

  it('settling points changes no order, payment, money ledger row or the daily close', async () => {
    const s = await shop();
    await s.on();
    await s.join();
    const order = await s.completedOrder(3000, 450, 188);
    await s.refund(order, order.revision, 1000);
    const money = async () => ({
      orders: await db
        .selectFrom('orders')
        .selectAll()
        .where('location_id', '=', s.locationId)
        .execute(),
      revisions: await db
        .selectFrom('order_revisions')
        .selectAll()
        .where('order_id', '=', order.orderId)
        .execute(),
      events: await db
        .selectFrom('order_events')
        .selectAll()
        .where('location_id', '=', s.locationId)
        .execute(),
      payments: await db
        .selectFrom('payments')
        .selectAll()
        .where('location_id', '=', s.locationId)
        .execute(),
      refunds: await db
        .selectFrom('tender_refunds')
        .selectAll()
        .where('location_id', '=', s.locationId)
        .execute(),
      journal: await db
        .selectFrom('journal_transactions')
        .selectAll()
        .where('location_id', '=', s.locationId)
        .execute(),
      postings: await db
        .selectFrom('journal_postings')
        .selectAll()
        .where('location_id', '=', s.locationId)
        .execute(),
      commands: await db
        .selectFrom('money_commands')
        .selectAll()
        .where('location_id', '=', s.locationId)
        .execute(),
      outbox: await db
        .selectFrom('outbox_events')
        .select(['id', 'event_type'])
        .where('location_id', '=', s.locationId)
        .execute(),
      close: await new DailyCloseStore(db).preview(
        s.locationId,
        '2026-11-10',
        new Date('2026-11-10T23:00:00Z'),
      ),
    });
    const before = await money();
    const settled = await s.loyalty.settle(s.locationId, order.orderId);
    expect(settled.written.map((e) => e.kind)).toEqual(['EARN', 'REVERSE']);
    expect(await s.loyalty.sweep(s.locationId, new Date('2026-11-01T00:00:00Z'))).toMatchObject({
      earned: 0,
      reversed: 0,
    });
    expect(await money()).toEqual(before);
  });

  describe('an order cancelled after the sale gives its points back (Q-81)', () => {
    const since = new Date('2026-11-10T00:00:00Z');
    const cancelReversals = (orderId: string) =>
      db
        .selectFrom('loyalty_entries')
        .select(['points', 'clamped_points', 'refund_id', 'reason'])
        .where('order_id', '=', orderId)
        .where('kind', '=', 'REVERSE')
        .execute();

    it('earn, cancel after the sale, sweep: the balance is back to before, and a second sweep writes nothing', async () => {
      const s = await shop();
      await s.on();
      await s.join();
      // An earlier order keeps its 15 points.
      const kept = await s.completedOrder(1500);
      await s.loyalty.settle(s.locationId, kept.orderId);
      // $23.99 earns 23; then a manager cancels it and the cash is given back.
      const order = await s.completedOrder(2399);
      expect(await s.loyalty.sweep(s.locationId, since)).toMatchObject({ earned: 1 });
      expect(await s.balance()).toBe(38);
      s.clock.advance(60_000);
      const revision = await s.cancelAfterSale(order.orderId);
      await s.tenders.undo(
        s.locationId,
        {
          paymentId: order.paymentId,
          orderId: order.orderId,
          expectedRevision: revision,
          reason: 'MONEY_RETURNED',
        },
        { actor: s.actor, key: systemIdGen.next(), canRecord: true, canRefund: true },
      );
      expect(await s.loyalty.sweep(s.locationId, since)).toEqual({
        orders: 1,
        earned: 0,
        reversed: 1,
      });
      expect(await s.balance()).toBe(15);
      const account = await s.loyalty.account(s.locationId, s.customerId);
      expect(account?.entries[0]).toMatchObject({
        kind: 'REVERSE',
        points: -23,
        orderId: order.orderId,
        refundId: null,
        refundCents: null,
        orderTotalCents: 2399,
        clampedPoints: 0,
        cause: 'ORDER_CANCELLED',
        reason: null,
      });
      // Swept again, and settled by hand: still one entry.
      expect(await s.loyalty.sweep(s.locationId, since)).toEqual({
        orders: 0,
        earned: 0,
        reversed: 0,
      });
      expect(await s.loyalty.settle(s.locationId, order.orderId)).toMatchObject({
        outcome: 'ALREADY_EARNED',
        written: [],
        balance: 15,
      });
      expect(await cancelReversals(order.orderId)).toEqual([
        { points: -23, clamped_points: 0, refund_id: null, reason: 'ORDER_CANCELLED' },
      ]);
    });

    it('settled by hand first, then swept: one entry; with loyalty switched off it is still taken back', async () => {
      const s = await shop();
      await s.on();
      await s.join();
      const order = await s.completedOrder(4210);
      await s.loyalty.settle(s.locationId, order.orderId);
      await s.cancelAfterSale(order.orderId);
      await s.loyalty.saveSettings(s.locationId, { enabled: false, pointsPerDollar: 1 }, s.actor);
      const settled = await s.loyalty.settle(s.locationId, order.orderId);
      expect(settled).toMatchObject({ outcome: 'ALREADY_EARNED', balance: 0 });
      expect(settled.written).toMatchObject([
        { kind: 'REVERSE', points: -42, cause: 'ORDER_CANCELLED' },
      ]);
      expect(await s.loyalty.sweep(s.locationId, since)).toMatchObject({ reversed: 0 });
      expect(await cancelReversals(order.orderId)).toHaveLength(1);
    });

    it('points already spent: the reversal is clamped at zero as a refund`s is', async () => {
      const s = await shop();
      await s.on();
      await s.join();
      // Earns 25 on $25.50 after the discount; a correction takes 21, leaving 4.
      const order = await s.completedOrder(3000, 450, 188);
      await s.loyalty.settle(s.locationId, order.orderId);
      await s.loyalty.adjust(
        s.locationId,
        s.customerId,
        { points: -21, reason: 'Entered twice by mistake' },
        s.actor,
        'adjust-cancel-1',
      );
      await s.cancelAfterSale(order.orderId);
      const settled = await s.loyalty.settle(s.locationId, order.orderId);
      expect(settled.written).toMatchObject([
        { kind: 'REVERSE', points: -4, clampedPoints: 21, orderTotalCents: 2738 },
      ]);
      expect(settled.balance).toBe(0);
      expect(await s.loyalty.sweep(s.locationId, since)).toMatchObject({ reversed: 0 });
    });

    it('an order cancelled before it was completed never earned and gets no entry', async () => {
      const s = await shop();
      await s.on();
      await s.join();
      const draft = await s.completedOrder(2399);
      // A second order for the customer, cancelled while still in the kitchen.
      const snapshot = await s.orders.get(draft.orderId);
      if (!snapshot) throw new Error('Missing fixture');
      const early = systemIdGen.next();
      await s.orders.create({
        snapshot: {
          ...snapshot,
          id: early,
          revision: 1,
          fulfillmentStatus: 'READY',
          paymentStatus: 'UNPAID',
        },
        actor: s.actor,
        occurredAt: s.clock.now(),
        events: [
          {
            type: 'OrderDrafted',
            channel: 'COUNTER',
            fulfillment: snapshot.fulfillment,
            cart: snapshot.cart,
          },
        ],
      });
      const o = await s.orders.get(early);
      if (!o) throw new Error('Missing fixture');
      await s.orders.revise(early, o.revision, {
        snapshot: { ...o, revision: o.revision + 1, fulfillmentStatus: 'CANCELLED' },
        actor: s.actor,
        occurredAt: s.clock.now(),
        events: [{ type: 'OrderCancelled', reason: 'Customer changed their mind' }],
      });
      await expect(s.loyalty.settle(s.locationId, early)).rejects.toMatchObject({
        kind: 'NOT_COMPLETED',
      });
      await s.loyalty.sweep(s.locationId, since);
      const rows = await db
        .selectFrom('loyalty_entries')
        .select('id')
        .where('order_id', '=', early)
        .execute();
      expect(rows).toEqual([]);
    });

    it('a refunded order cannot be cancelled after the sale, so a refund and a cancel never meet', async () => {
      const s = await shop();
      const order = await s.completedOrder(3000);
      await s.refund(order, order.revision, 1000);
      expect(await s.tenders.cancelAfterSaleRefusal(s.locationId, order.orderId, null)).toBe(
        'REFUNDED',
      );
    });

    it('the database lets a reversal without a refund in only for a cancelled order that earned, once', async () => {
      const s = await shop();
      await s.on();
      await s.join();
      const order = await s.completedOrder(2399);
      await s.loyalty.settle(s.locationId, order.orderId);
      const raw = (points: number, reason: string | null = 'ORDER_CANCELLED', clamped = 0) =>
        sql`INSERT INTO loyalty_entries (id, location_id, customer_id, kind, points, order_id,
            reason, order_total_cents, clamped_points, created_at)
          VALUES (${systemIdGen.next()}, ${s.locationId}, ${s.customerId}, 'REVERSE', ${points},
            ${order.orderId}, ${reason}, 2399, ${clamped}, now())`.execute(db);
      // Not cancelled: refused.
      await expect(raw(-23)).rejects.toThrow(/only for a cancelled order/);
      await s.cancelAfterSale(order.orderId);
      // No refund and no ORDER_CANCELLED reason: the check refuses it.
      await expect(raw(-23, null)).rejects.toThrow(/check/);
      // More than was earned (taken back plus clamped): refused.
      await expect(raw(-23, 'ORDER_CANCELLED', 1)).rejects.toThrow(/only for a cancelled order/);
      await raw(-23);
      // A second one: the unique index refuses it.
      await expect(raw(0, 'ORDER_CANCELLED', 1)).rejects.toThrow(
        /loyalty_one_cancel_reverse_per_order/,
      );
      expect(await s.balance()).toBe(0);
    });
  });
});
