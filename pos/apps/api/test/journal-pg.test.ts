import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot, QuoteOk } from '@cassidys/contracts';
import {
  ConfirmedCardStore,
  createDb,
  MenuStore,
  resetAndMigrate,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  CASSIDYS_SPECIALTY,
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M9-T10 (Q-21): the daily sales journal. Real orders through the API on Cassidy's menu
 * and card captures recorded the way the verified card path records them (Stripe TEST):
 * paid in full, part paid, unpaid, and paid then cancelled; a draft and an order the day
 * before. Sales, discounts and payments are checked against the price list; sales tax is
 * the hub's own (the tax engine has its own tests).
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('daily sales journal (M9-T10)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, cards: ConfirmedCardStore;
  const clock = fakeClock('2026-11-09T02:30:00Z'); // Sunday 6:30 PM: 2026-11-08
  const location = systemIdGen.next();
  let n = 0;
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff.manager.headers, 'idempotency-key': `jr-${String(++n)}` },
      payload,
    });
  const get = (url: string, who: 'manager' | 'cashier' = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });

  async function order(
    lines: object[],
    opts: { submit?: boolean; discountCents?: number } = {},
  ): Promise<OrderSnapshot> {
    const res = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP' },
      cart: { lines, couponCodes: [] },
    });
    expect(res.statusCode).toBe(201);
    let o = res.json<OrderSnapshot>();
    if (opts.discountCents !== undefined) {
      const d = await post(`/v1/orders/${o.id}/revise`, {
        expectedRevision: o.revision,
        events: [
          {
            type: 'AdjustmentApplied',
            adjustment: {
              kind: 'MANUAL',
              discount: { kind: 'AMOUNT', cents: opts.discountCents, reason: 'regular' },
            },
          },
        ],
      });
      expect(d.statusCode).toBe(200);
      o = d.json<OrderSnapshot>();
    }
    if (opts.submit === false) return o;
    const s = await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
    expect(s.statusCode).toBe(200);
    return s.json<OrderSnapshot>();
  }

  let ref = 0;
  async function payByCard(o: OrderSnapshot, amountCents: number): Promise<void> {
    await cards.record(
      location,
      {
        status: 'CAPTURED',
        orderId: o.id,
        expectedRevision: o.revision,
        providerAccountId: 'acct_test',
        providerRef: `pi_test_${String(++ref)}`,
        amountCents,
        tipCents: 0,
        capturedAt: clock.now().toISOString(),
        providerScope: { provider: 'stripe', environment: 'TEST' },
      },
      { actor: { employeeId: staff.manager.employeeId, deviceId: staff.deviceId } },
    );
  }

  const combo = { itemId: 'pizza_combination', variantId: 'large', quantity: 2, modifiers: [] };
  const sticks = { itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] };
  const coke = {
    itemId: 'soda_2l',
    variantId: 'regular',
    quantity: 1,
    modifiers: [{ modifierId: 'coke' }],
  };
  const quote = (o: OrderSnapshot) => o.quote as QuoteOk;
  let a: OrderSnapshot, b: OrderSnapshot, c: OrderSnapshot, d: OrderSnapshot;
  let monday = '';
  let cashSale: OrderSnapshot;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_journal'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'journal_api',
        name: 'Journal API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, cassidysMenuInput(location), { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'journal_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
    cards = new ConfirmedCardStore(db, clock, systemIdGen);

    // Sunday 2026-11-08: bread sticks, not paid.
    await order([sticks]);

    clock.set('2026-11-10T02:30:00Z'); // Monday 6:30 PM: 2026-11-09
    staff = await refreshLogins(app, staff);
    // A: two Combinations, $3 off, paid in full by card.
    a = await order([combo], { discountCents: 300 });
    await payByCard(a, quote(a).totalCents);
    // B: sticks and a Coke, $5.00 paid by card so far.
    b = await order([sticks, coke]);
    await payByCard(b, 500);
    // C: one Combination, not paid.
    c = await order([{ ...combo, quantity: 1 }]);
    // D: sticks paid by card, then cancelled (refunds are not built yet).
    d = await order([sticks]);
    await payByCard(d, quote(d).totalCents);
    const current = (await get(`/v1/orders/${d.id}`)).json<OrderSnapshot>();
    const cancel = await post(`/v1/orders/${d.id}/cancel`, {
      expectedRevision: current.revision,
      reason: 'customer left',
    });
    expect(cancel.statusCode).toBe(200);
    // A draft never counts.
    await order([combo], { submit: false });
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  const dollars = (cents: number) => (cents / 100).toFixed(2);
  const large = CASSIDYS_SPECIALTY.large; // 34.29

  it('covers finished business days only', async () => {
    // Monday 6:30 PM: Monday is still open.
    const open = await get('/v1/reports/journal.csv?from=2026-11-08&to=2026-11-09');
    expect(open.statusCode).toBe(409);
    expect(open.json<{ error: { code: string } }>().error.code).toBe('JOURNAL_DAY_NOT_FINISHED');
    // Tuesday 4:10 AM: Monday ended at 4:00, but writes begun before then get 15 minutes.
    clock.set('2026-11-10T12:10:00Z');
    staff = await refreshLogins(app, staff);
    expect((await get('/v1/reports/journal.csv?from=2026-11-09&to=2026-11-09')).statusCode).toBe(
      409,
    );
  });

  it('posts one balanced entry a day: sales, discounts and tax against card and unpaid', async () => {
    clock.set('2026-11-10T13:00:00Z'); // Tuesday 5:00 AM
    staff = await refreshLogins(app, staff);
    const res = await get('/v1/reports/journal.csv?from=2026-11-09&to=2026-11-09');
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toMatch(/^text\/csv/);
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="sales-journal-2026-11-09-to-2026-11-09.csv"',
    );
    const [qa, qb, qc, qd] = [quote(a), quote(b), quote(c), quote(d)];
    // The price list: Combination 34.29, bread sticks 8.49, 2 Liter Soda 4.99.
    expect([qa.subtotalCents, qb.subtotalCents, qc.subtotalCents, qd.subtotalCents]).toEqual([
      2 * large,
      849 + 499,
      large,
      849,
    ]);
    const entry = 'POS-20261109,11/09/2026';
    expect(res.body.trim().split('\r\n')).toEqual([
      'Journal No.,Journal Date,Account Name,Debits,Credits,Description',
      `${entry},Card payments clearing (Stripe TEST - not real money),${dollars(qa.totalCents + 500 + qd.totalCents)},,2026-11-09: 3 card payments`,
      `${entry},Unpaid orders,${dollars(qb.totalCents - 500 + qc.totalCents)},,2026-11-09: More owed on sent orders (2 orders)`,
      `${entry},Discounts given,3.00,,2026-11-09: 1 order`,
      `${entry},Sales - Beverage,,4.99,2026-11-09: 1 order`,
      `${entry},Sales - Prepared food,,${dollars(2 * large + 849 + large)},2026-11-09: 3 orders`,
      `${entry},Sales tax payable,,${dollars(qa.taxCents + qb.taxCents + qc.taxCents)},2026-11-09: 3 orders`,
      // D was paid and then cancelled the same day: no sale, the money kept for a refund.
      `${entry},Customer credits (refund or review),,${dollars(qd.totalCents)},"2026-11-09: Paid on cancelled or overpaid orders, refund or review (1 order)"`,
    ]);
    monday = res.body;
  });

  it('posts a later payment and a later cancellation on their own day; Monday never changes', async () => {
    // Tuesday 2026-11-10, 6:30 PM: C is paid in full; B (5.00 paid) is cancelled.
    clock.set('2026-11-11T02:30:00Z');
    staff = await refreshLogins(app, staff);
    const cNow = (await get(`/v1/orders/${c.id}`)).json<OrderSnapshot>();
    await payByCard(cNow, quote(c).totalCents);
    const bNow = (await get(`/v1/orders/${b.id}`)).json<OrderSnapshot>();
    const cancel = await post(`/v1/orders/${b.id}/cancel`, {
      expectedRevision: bNow.revision,
      reason: 'wrong order',
    });
    expect(cancel.statusCode).toBe(200);

    // Monday, already imported, is exactly what it was.
    expect((await get('/v1/reports/journal.csv?from=2026-11-09&to=2026-11-09')).body).toBe(monday);
    const qb = quote(b);
    const qc = quote(c);
    clock.set('2026-11-11T13:00:00Z'); // Wednesday 5:00 AM: Tuesday is finished
    staff = await refreshLogins(app, staff);
    const entry = 'POS-20261110,11/10/2026';
    const tuesday = (await get('/v1/reports/journal.csv?from=2026-11-10&to=2026-11-10')).body;
    expect(tuesday.trim().split('\r\n').slice(1)).toEqual([
      `${entry},Card payments clearing (Stripe TEST - not real money),${dollars(qc.totalCents)},,2026-11-10: 1 card payment`,
      // C no longer owed; B's sale reversed, so its unpaid part is gone and its 5.00 is a credit.
      `${entry},Unpaid orders,,${dollars(qc.totalCents + qb.totalCents - 500)},2026-11-10: Less owed on sent orders (2 orders)`,
      `${entry},Sales - Beverage,4.99,,2026-11-10: 1 order`,
      `${entry},Sales - Prepared food,8.49,,2026-11-10: 1 order`,
      `${entry},Sales tax payable,${dollars(qb.taxCents)},,2026-11-10: 1 order`,
      `${entry},Customer credits (refund or review),,5.00,"2026-11-10: Paid on cancelled or overpaid orders, refund or review (1 order)"`,
    ]);
  });

  it('balances every day, and leaves out days with nothing sold or paid', async () => {
    const rows = (await get('/v1/reports/journal.csv?from=2026-11-07&to=2026-11-09')).body
      .trim()
      .split('\r\n')
      .slice(1)
      .map((r) => r.split(','));
    expect(new Set(rows.map((r) => r[0]))).toEqual(new Set(['POS-20261108', 'POS-20261109']));
    for (const day of ['POS-20261108', 'POS-20261109']) {
      const lines = rows.filter((r) => r[0] === day);
      const total = (i: number) =>
        lines.reduce((s, r) => s + Math.round(Number(r[i] === '' ? 0 : r[i]) * 100), 0);
      expect(total(3)).toBe(total(4));
      expect(total(3)).toBeGreaterThan(0);
    }
  });

  it('puts cash taken at the counter and cards charged on the shop terminal on their own lines (M6-T06)', async () => {
    // Wednesday 2026-11-11, 6:30 PM: two sales, one recorded as cash, one as credit.
    clock.set('2026-11-12T02:30:00Z');
    staff = await refreshLogins(app, staff);
    cashSale = await order([sticks]);
    const creditSale = await order([{ ...combo, quantity: 1 }]);
    const record = async (o: OrderSnapshot, tender: 'CASH' | 'CREDIT') => {
      const res = await post('/v1/tenders', {
        orderId: o.id,
        expectedRevision: o.revision,
        tender,
        amountCents: quote(o).totalCents,
        ...(tender === 'CASH' ? { tenderedCents: 2000 } : {}),
      });
      expect(res.statusCode).toBe(201);
    };
    await record(cashSale, 'CASH');
    await record(creditSale, 'CREDIT');
    clock.set('2026-11-12T13:00:00Z'); // Thursday 5:00 AM: Wednesday is finished
    staff = await refreshLogins(app, staff);
    const entry = 'POS-20261111,11/11/2026';
    const [qs, qc] = [quote(cashSale), quote(creditSale)];
    const wednesday = (await get('/v1/reports/journal.csv?from=2026-11-11&to=2026-11-11')).body;
    expect(wednesday.trim().split('\r\n').slice(1)).toEqual([
      // Only the sale, never the change handed back.
      `${entry},Cash on hand,${dollars(qs.totalCents)},,2026-11-11: 1 counter cash payment`,
      `${entry},Card payments (shop card terminal),${dollars(qc.totalCents)},,2026-11-11: 1 card terminal payment`,
      `${entry},Sales - Prepared food,,${dollars(849 + large)},2026-11-11: 2 orders`,
      `${entry},Sales tax payable,,${dollars(qs.taxCents + qc.taxCents)},2026-11-11: 2 orders`,
    ]);
  });

  it('an undo on a later day takes the cash out that day and shows the order owed again (M6-T06b)', async () => {
    // Thursday 2026-11-12, 6:30 PM: Wednesday's cash sale was recorded by mistake.
    clock.set('2026-11-13T02:30:00Z');
    staff = await refreshLogins(app, staff);
    const wednesday = (await get('/v1/reports/journal.csv?from=2026-11-11&to=2026-11-11')).body;
    const now = (await get(`/v1/orders/${cashSale.id}`)).json<OrderSnapshot>();
    const recorded = (await get(`/v1/orders/${cashSale.id}/tenders`)).json<{
      payments: { paymentId: string }[];
    }>();
    const undone = await post('/v1/tenders/undo', {
      paymentId: recorded.payments[0]?.paymentId,
      orderId: cashSale.id,
      expectedRevision: now.revision,
      reason: 'NOT_PAID',
    });
    expect(undone.statusCode).toBe(201);
    // Wednesday, already imported, is exactly what it was.
    expect((await get('/v1/reports/journal.csv?from=2026-11-11&to=2026-11-11')).body).toBe(
      wednesday,
    );
    clock.set('2026-11-13T13:00:00Z'); // Friday 5:00 AM: Thursday is finished
    staff = await refreshLogins(app, staff);
    const entry = 'POS-20261112,11/12/2026';
    const total = dollars(quote(cashSale).totalCents);
    const thursday = (await get('/v1/reports/journal.csv?from=2026-11-12&to=2026-11-12')).body;
    expect(thursday.trim().split('\r\n').slice(1)).toEqual([
      `${entry},Cash on hand,,${total},2026-11-12: 1 undone payment`,
      `${entry},Unpaid orders,${total},,2026-11-12: More owed on sent orders (1 order)`,
    ]);
  });

  it('is for managers, with the same range rules as the sales reports', async () => {
    expect(
      (await get('/v1/reports/journal.csv?from=2026-11-09&to=2026-11-09', 'cashier')).statusCode,
    ).toBe(403);
    expect((await get('/v1/reports/journal.csv?from=2026-11-10&to=2026-11-09')).statusCode).toBe(
      400,
    );
  });
});
