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
import { TenderStore } from '../src/accounting/tender';
import { PaymentAttemptStore } from '../src/accounting/payment-attempts';
import { TenderRefundStore } from '../src/accounting/tender-refund';
import { planFor } from './helpers/plan-stop';

/**
 * M6-T07: one order paid by several recorded payments (a split check: two cards, part cash
 * and part card, three friends). Each part is its own record with its own journal; the
 * order is PARTIALLY_PAID until the parts add up to the total, and never more than that.
 */
const base = testDatabaseBaseUrl();

describe.skipIf(!base)('split tenders: several recorded payments on one order', () => {
  let db: Db, menuId: string, orders: OrderStore, tenders: TenderStore, ledger: LedgerStore;
  let refunds: TenderRefundStore, databaseUrl: string;
  const location = systemIdGen.next();
  const actor = { employeeId: systemIdGen.next(), deviceId: systemIdGen.next() };
  const clock = fakeClock('2026-11-11T20:00:00Z');
  const context = (key: string = systemIdGen.next()) => ({ actor, key, canRecord: true });
  const manager = (key: string = systemIdGen.next()) => ({ ...context(key), canRefund: true });

  beforeAll(async () => {
    const url = await ensureTestDatabase(base ?? '', 'cassidys_test_tender_split');
    databaseUrl = url;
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
    refunds = new TenderRefundStore(db, clock, systemIdGen);
    // An undo writes an audit row, which names a real terminal and employee.
    await db
      .insertInto('devices')
      .values({
        id: actor.deviceId,
        location_id: location,
        kind: 'TERMINAL',
        name: 'Front',
        token_hash: 'x',
      })
      .execute();
    await db
      .insertInto('employees')
      .values({
        id: actor.employeeId,
        location_id: location,
        display_name: 'Riley',
        role_id: 'MANAGER',
        pin_hash: 'x',
        active: true,
        failed_pin_attempts: 0,
        locked_until: null,
        created_at: clock.now(),
        updated_at: clock.now(),
      })
      .execute();
  });
  afterAll(async () => {
    await db.destroy();
  });

  async function order(totalCents: number, type: 'PICKUP' | 'DELIVERY' = 'PICKUP') {
    const id = systemIdGen.next();
    const now = clock.now().toISOString();
    const snapshot: OrderSnapshot = {
      id,
      locationId: location,
      revision: 1,
      channel: 'COUNTER',
      fulfillment: { type },
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      displayNumber: null,
      businessDate: '2026-11-11',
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
  const amounts = async (orderId: string) =>
    (
      await db
        .selectFrom('payments')
        .select(['tender_type', 'amount_cents'])
        .where('order_id', '=', orderId)
        .orderBy('order_revision')
        .execute()
    ).map((p) => `${p.tender_type} ${p.amount_cents}`);
  const status = async (orderId: string) => (await orders.get(orderId))?.paymentStatus;
  const captured = async (orderId: string, revision: number) =>
    (
      await db
        .selectFrom('order_events')
        .select('payload')
        .where('order_id', '=', orderId)
        .where('revision', '=', revision)
        .executeTakeFirstOrThrow()
    ).payload as { amountCents: number; capturedCents: number; totalCents: number };

  it('part cash, part credit: partly paid after the first, paid after the second, to the cent', async () => {
    const orderId = await order(2599);
    const cash = await balance('REGISTER_CASH'),
      card = await balance('EXTERNAL_CARD'),
      clearing = await balance('ORDER_CLEARING');
    const first = await tenders.record(
      location,
      {
        orderId,
        expectedRevision: 1,
        tender: 'CASH',
        amountCents: 1000,
        dueCents: 2599,
        tenderedCents: 2000,
      },
      context(),
    );
    expect(first).toMatchObject({
      orderRevision: 2,
      tender: 'CASH',
      amountCents: 1000,
      changeCents: 1000,
      remainingCents: 1599,
    });
    expect(await status(orderId)).toBe('PARTIALLY_PAID');
    expect(await captured(orderId, 2)).toMatchObject({
      amountCents: 1000,
      capturedCents: 1000,
      totalCents: 2599,
    });
    const second = await tenders.record(
      location,
      { orderId, expectedRevision: 2, tender: 'CREDIT', amountCents: 1599, dueCents: 1599 },
      context(),
    );
    expect(second).toMatchObject({ orderRevision: 3, amountCents: 1599, remainingCents: 0 });
    expect(await status(orderId)).toBe('PAID');
    expect(await captured(orderId, 3)).toMatchObject({
      amountCents: 1599,
      capturedCents: 2599,
      totalCents: 2599,
    });
    expect(await amounts(orderId)).toEqual(['CASH 1000', 'CARD_EXTERNAL 1599']);
    expect((await balance('REGISTER_CASH')) - cash).toBe(1000);
    expect((await balance('EXTERNAL_CARD')) - card).toBe(1599);
    expect((await balance('ORDER_CLEARING')) - clearing).toBe(-2599);
    // Nothing more can be recorded on a paid order.
    await expect(
      tenders.record(
        location,
        { orderId, expectedRevision: 3, tender: 'CREDIT', amountCents: 1, dueCents: 1 },
        context(),
      ),
    ).rejects.toMatchObject({ kind: 'ORDER_UNAVAILABLE' });
  });

  it('the last part without the split flag is the old whole-balance payment of what is left', async () => {
    const orderId = await order(3000);
    await tenders.record(
      location,
      { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 1200, dueCents: 3000 },
      context(),
    );
    // Not the order total any more: exactly what is still due.
    await expect(
      tenders.record(
        location,
        { orderId, expectedRevision: 2, tender: 'CREDIT', amountCents: 3000 },
        context(),
      ),
    ).rejects.toMatchObject({ kind: 'AMOUNT_MISMATCH' });
    const last = await tenders.record(
      location,
      { orderId, expectedRevision: 2, tender: 'CREDIT', amountCents: 1800 },
      context(),
    );
    expect(last).toMatchObject({ amountCents: 1800, remainingCents: 0 });
    expect(await status(orderId)).toBe('PAID');
  });

  it('a part needs the balance the cashier saw; never more than is due, never without saying so', async () => {
    const orderId = await order(3000);
    const ask = (over: Record<string, unknown>) =>
      tenders.record(
        location,
        {
          orderId,
          expectedRevision: 1,
          tender: 'CREDIT',
          amountCents: 1000,
          dueCents: 3000,
          ...over,
        },
        context(),
      );
    // A part payment that does not say what was due is refused as before.
    await expect(ask({ dueCents: undefined })).rejects.toMatchObject({ kind: 'AMOUNT_MISMATCH' });
    // The terminal showed another balance than the hub has.
    await expect(ask({ dueCents: 2999 })).rejects.toMatchObject({ kind: 'AMOUNT_MISMATCH' });
    await expect(ask({ dueCents: 3500, amountCents: 3500 })).rejects.toMatchObject({
      kind: 'AMOUNT_MISMATCH',
    });
    // More than the balance shown is not a request at all.
    await expect(ask({ amountCents: 3001 })).rejects.toThrow();
    await expect(ask({ amountCents: 0 })).rejects.toThrow();
    expect(await amounts(orderId)).toEqual([]);
    expect(await status(orderId)).toBe('UNPAID');
    // The whole balance with the flag is simply the whole balance.
    expect(await ask({ amountCents: 3000 })).toMatchObject({ remainingCents: 0 });
    expect(await status(orderId)).toBe('PAID');
  });

  it('the same press again answers the same part; the key for another part is refused', async () => {
    const orderId = await order(2000);
    const key = systemIdGen.next();
    const request = {
      orderId,
      expectedRevision: 1,
      tender: 'CREDIT' as const,
      amountCents: 700,
      dueCents: 2000,
    };
    const saved = await tenders.record(location, request, context(key));
    expect(await tenders.record(location, request, context(key))).toEqual(saved);
    await expect(
      tenders.record(location, { ...request, amountCents: 800 }, context(key)),
    ).rejects.toMatchObject({ kind: 'KEY_REUSED' });
    // The same part with a new key is a new press on an order that has moved on.
    await expect(tenders.record(location, request, context())).rejects.toMatchObject({
      kind: 'CONFLICT',
    });
    expect(await amounts(orderId)).toEqual(['CARD_EXTERNAL 700']);
  });

  it('two terminals taking a part at once record one part; the other is told the order changed', async () => {
    const orderId = await order(4000);
    const other = createDb({ connectionString: databaseUrl });
    try {
      const press = (store: TenderStore, amountCents: number) =>
        store.record(
          location,
          { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents, dueCents: 4000 },
          context(),
        );
      const results = await Promise.allSettled([
        press(tenders, 2500),
        press(new TenderStore(other, clock, systemIdGen), 2500),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const lost = results.find((r) => r.status === 'rejected');
      expect(lost).toMatchObject({ reason: { kind: 'CONFLICT' } });
      expect(await amounts(orderId)).toEqual(['CARD_EXTERNAL 2500']);
      expect(await status(orderId)).toBe('PARTIALLY_PAID');
    } finally {
      await other.destroy();
    }
  });

  it('a planned delivery can be paid in parts at the counter, cash too, until the driver has left (Q-88)', async () => {
    const orderId = await order(3000, 'DELIVERY');
    await planFor(db, clock, location, orderId, actor);
    await expect(
      tenders.record(
        location,
        {
          orderId,
          expectedRevision: 1,
          tender: 'CASH',
          amountCents: 1000,
          dueCents: 3000,
          tenderedCents: 1000,
        },
        context(),
      ),
    ).resolves.toMatchObject({ tender: 'CASH', remainingCents: 2000 });
    await tenders.record(
      location,
      { orderId, expectedRevision: 2, tender: 'CREDIT', amountCents: 1000, dueCents: 2000 },
      context(),
    );
    expect(await status(orderId)).toBe('PARTIALLY_PAID');
  });

  it('never records a part beside a card payment the hub itself is running', async () => {
    const orderId = await order(6000);
    await reserve(orderId, 1000);
    await expect(
      tenders.record(
        location,
        { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 1000, dueCents: 5000 },
        context(),
      ),
    ).rejects.toMatchObject({ kind: 'CARD_PAYMENT_OPEN' });
    expect((await tenders.forOrder(location, orderId))?.dueCents).toBe(5000);
    expect(await amounts(orderId)).toEqual([]);
  });

  it('undoing one part of a paid split leaves the order partly paid and owing exactly that part', async () => {
    const orderId = await order(2000);
    const a = await tenders.record(
      location,
      {
        orderId,
        expectedRevision: 1,
        tender: 'CASH',
        amountCents: 500,
        dueCents: 2000,
        tenderedCents: 500,
      },
      context(),
    );
    await tenders.record(
      location,
      { orderId, expectedRevision: 2, tender: 'CREDIT', amountCents: 1500, dueCents: 1500 },
      context(),
    );
    const cash = await balance('REGISTER_CASH');
    await tenders.undo(
      location,
      { paymentId: a.paymentId, orderId, expectedRevision: 3, reason: 'WRONG_BUTTON' },
      manager(),
    );
    expect(await status(orderId)).toBe('PARTIALLY_PAID');
    expect((await balance('REGISTER_CASH')) - cash).toBe(-500);
    const list = await tenders.forOrder(location, orderId);
    expect(list?.dueCents).toBe(500);
    // Recorded again as credit: paid.
    await tenders.record(
      location,
      { orderId, expectedRevision: 4, tender: 'CREDIT', amountCents: 500 },
      context(),
    );
    expect(await status(orderId)).toBe('PAID');
    expect((await tenders.forOrder(location, orderId))?.dueCents).toBe(0);
  });

  it('the payment sheet is told what is still due', async () => {
    const orderId = await order(2599);
    expect(await tenders.forOrder(location, orderId)).toMatchObject({
      dueCents: 2599,
      orderRevision: 1,
    });
    const part = await tenders.record(
      location,
      { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 599, dueCents: 2599 },
      context(),
    );
    // The balance and the revision it belongs to: exactly what the next part must name.
    const list = await tenders.forOrder(location, orderId);
    expect(list).toMatchObject({ dueCents: 2000, orderRevision: part.orderRevision });
    expect(part.orderRevision).toBe(2);
    await tenders.record(
      location,
      {
        orderId,
        expectedRevision: list?.orderRevision ?? 0,
        tender: 'CASH',
        amountCents: 2000,
        tenderedCents: 2000,
        dueCents: list?.dueCents ?? 0,
      },
      context(),
    );
    expect(await tenders.forOrder(location, orderId)).toMatchObject({
      dueCents: 0,
      orderRevision: 3,
    });
  });

  it('refunds on a split order: nothing while it is partly paid; afterwards each payment up to its own amount', async () => {
    const orderId = await order(2000);
    const a = await tenders.record(
      location,
      {
        orderId,
        expectedRevision: 1,
        tender: 'CASH',
        amountCents: 500,
        dueCents: 2000,
        tenderedCents: 500,
      },
      context(),
    );
    const complete = async () => {
      const now = await orders.get(orderId);
      if (!now) throw new Error('Missing fixture');
      await orders.revise(orderId, now.revision, {
        snapshot: { ...now, revision: now.revision + 1, fulfillmentStatus: 'COMPLETED' },
        actor,
        occurredAt: clock.now(),
        events: [{ type: 'OrderCompleted' }],
      });
      return now.revision + 1;
    };
    const refund = (paymentId: string, expectedRevision: number, amountCents: number) =>
      refunds.refund(
        location,
        { paymentId, orderId, expectedRevision, amountCents, reason: 'Synthetic complaint' },
        { actor, key: systemIdGen.next(), canRefund: true },
      );
    // Partly paid: a refund is refused (take the part back with an undo instead).
    await expect(refund(a.paymentId, 2, 100)).rejects.toMatchObject({ kind: 'NOT_REFUNDABLE' });
    const b = await tenders.record(
      location,
      { orderId, expectedRevision: 2, tender: 'CREDIT', amountCents: 1500, dueCents: 1500 },
      context(),
    );
    const revision = await complete();
    // The cash part gives back at most the cash part.
    await expect(refund(a.paymentId, revision, 501)).rejects.toMatchObject({
      kind: 'AMOUNT_EXCEEDED',
    });
    await refund(a.paymentId, revision, 500);
    expect(await status(orderId)).toBe('PARTIALLY_REFUNDED');
    await expect(refund(a.paymentId, revision + 1, 1)).rejects.toMatchObject({
      kind: 'AMOUNT_EXCEEDED',
    });
    await refund(b.paymentId, revision + 1, 1500);
    expect(await status(orderId)).toBe('REFUNDED');
  });

  /**
   * The store's transaction for one part, written by hand with one thing wrong at a time:
   * what the database refuses when code forgets a rule (or someone writes SQL).
   */
  /** A card payment of the hub's own reader in progress, holding part of the balance. */
  async function reserve(orderId: string, baseCents: number) {
    const now = await orders.get(orderId);
    await new PaymentAttemptStore(db, clock, systemIdGen).reserve(
      location,
      {
        attemptId: systemIdGen.next(),
        orderId,
        expectedRevision: now?.revision ?? 1,
        baseCents,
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
  }

  async function forge(
    orderId: string,
    amount: number,
    wrong: {
      /** null: the command does not say it is a part. */
      dueCents?: number | null;
      /** Written into the command as it is, whatever it is. */
      dueRaw?: unknown;
      capturedCents?: number;
      status?: string;
      /** A card payment of the hub's own reader is opened first, holding this much. */
      reserveCents?: number;
    } = {},
  ) {
    if (wrong.reserveCents !== undefined) await reserve(orderId, wrong.reserveCents);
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
      const paid = await trx
        .selectFrom('payments')
        .select(sql<string>`COALESCE(sum(amount_cents),0)::text`.as('n'))
        .where('order_id', '=', orderId)
        .executeTakeFirstOrThrow();
      const before = Number(paid.n),
        after = before + amount;
      const due = wrong.dueCents === undefined ? total - before : wrong.dueCents;
      const paymentId = systemIdGen.next(),
        commandId = systemIdGen.next(),
        key = `forged:${systemIdGen.next()}`,
        now = clock.now();
      const journal = await ledger.postInTransaction(
        trx,
        location,
        {
          sourceType: 'EXTERNAL_CARD_RECORDED',
          sourceId: paymentId,
          reason: 'forged',
          postings: [
            { account: { kind: 'EXTERNAL_CARD' }, deltaCents: amount },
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
          tender_type: 'CARD_EXTERNAL',
          state: 'CAPTURED',
          amount_cents: amount,
          tip_cents: 0,
          tendered_cents: null,
          change_cents: null,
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
          paymentStatus: (wrong.status ??
            (after === total ? 'PAID' : 'PARTIALLY_PAID')) as OrderSnapshot['paymentStatus'],
          updatedAt: now.toISOString(),
        },
        events: [
          {
            type: 'OrderExternalCardRecorded',
            paymentId,
            amountCents: amount,
            capturedCents: wrong.capturedCents ?? after,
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
            orderId,
            expectedRevision: current.revision,
            tender: 'CREDIT',
            amountCents: amount,
            ...('dueRaw' in wrong
              ? { dueCents: wrong.dueRaw }
              : due === null
                ? {}
                : { dueCents: due }),
          }),
          result: '{}',
          actor_id: actor.employeeId,
          device_id: actor.deviceId,
          recorded_at: now,
        })
        .execute();
    });
  }

  it('the database refuses each broken rule of a part on its own, whoever writes the rows', async () => {
    // The hand-written parts are accepted when nothing is wrong with them...
    const fine = await order(2500);
    await forge(fine, 1000);
    expect(await status(fine)).toBe('PARTIALLY_PAID');
    await forge(fine, 1500);
    expect(await status(fine)).toBe('PAID');
    // ...so each refusal below is the rule named, not a broken fixture.
    const refused = async (
      amount: number,
      wrong: Parameters<typeof forge>[2],
      message: RegExp,
      firstPart = 0,
    ) => {
      const orderId = await order(2500);
      if (firstPart > 0) await forge(orderId, firstPart);
      const before = await amounts(orderId);
      await expect(forge(orderId, amount, wrong), String(message)).rejects.toThrow(message);
      expect(await amounts(orderId)).toEqual(before);
      expect(await status(orderId)).toBe(firstPart > 0 ? 'PARTIALLY_PAID' : 'UNPAID');
    };
    // A part whose command does not say it is a part, or names another balance.
    await refused(1000, { dueCents: null }, /whole balance/);
    await refused(1000, { dueCents: 2499 }, /balance due before it/);
    await refused(1000, { dueCents: 2500 }, /balance due before it/, 600);
    // Parts never add up to more than the order.
    // (The forged event says 2500 captured so that it is the database that answers, not
    // the event's own schema.)
    await refused(
      2000,
      { capturedCents: 2500, status: 'PAID' },
      /cannot pass the order total|exceed available order balance/,
      600,
    );
    // The named balance is a number, nothing else.
    await refused(1000, { dueRaw: null }, /balance due before it/);
    await refused(1000, { dueRaw: '2500' }, /balance due before it/);
    // Never beside a card payment the hub's own reader is running.
    await refused(1000, { reserveCents: 1000 }, /card payment in progress/);
    // The order says what the payments say: partly paid until the last cent, then paid.
    await refused(1000, { status: 'PAID' }, /matching payment event/);
    await refused(1900, { status: 'PARTIALLY_PAID' }, /matching payment event/, 600);
    await refused(1000, { capturedCents: 2500 }, /matching payment event/);
    await refused(1000, { capturedCents: 1000 }, /matching payment event/, 600);
  });
});
