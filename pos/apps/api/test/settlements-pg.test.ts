import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  SettlementDaySchema,
  SettlementRangeSchema,
  type OrderSnapshot,
} from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { SYNTHETIC_BATCH_V1_COLUMNS, systemIdGen } from '@cassidys/domain';
import {
  cassidysMenuInput,
  ensureTestDatabase,
  fakeClock,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { seedStaff, type StaffFixture } from './helpers/staff';

const base = testDatabaseBaseUrl();
const DAY = '2026-11-10';
const batch = {
  terminal: 'T1',
  batchRef: '0412',
  salesCount: 1,
  salesCents: 0,
  refundsCount: 0,
  refundsCents: 0,
  feesCents: null,
  deposit: null,
};

describe.skipIf(!base)('card settlement API (M6-T13)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture, location: string;
  const clock = fakeClock('2026-11-10T20:00:00Z');
  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_settlements'),
    });
    await resetAndMigrate(db);
  });
  beforeEach(async () => {
    location = systemIdGen.next();
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: location,
        name: 'Synthetic settlement API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = new MenuStore(db, clock, systemIdGen);
    await menu.saveDraft(location, cassidysMenuInput(location), { updatedBy: null });
    await menu.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: location, CARD_PAYMENTS: 'off' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterEach(async () => {
    await app.close();
  });
  afterAll(async () => {
    await db.destroy();
  });
  type Who = 'manager' | 'cashier' | 'owner';
  const get = (url: string, who: Who = 'manager') =>
    app.inject({ method: 'GET', url, headers: staff[who].headers });
  const post = (url: string, payload: object, key = systemIdGen.next(), who: Who = 'manager') =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...staff[who].headers, 'idempotency-key': key },
    });
  const creditSale = async () => {
    const draft = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] }],
        couponCodes: [],
      },
    });
    expect(draft.statusCode, draft.body).toBe(201);
    const order = draft.json<OrderSnapshot>();
    const sent = await post(`/v1/orders/${order.id}/submit`, { expectedRevision: order.revision });
    expect(sent.statusCode, sent.body).toBe(200);
    const submitted = sent.json<OrderSnapshot>();
    const total = submitted.quote.ok ? submitted.quote.totalCents : 0;
    const paid = await post('/v1/tenders', {
      orderId: submitted.id,
      expectedRevision: submitted.revision,
      tender: 'CREDIT',
      amountCents: total,
    });
    expect(paid.statusCode, paid.body).toBe(201);
    return total;
  };

  it('reads with report access and writes with day-close access only', async () => {
    expect((await app.inject({ method: 'GET', url: `/v1/settlements/${DAY}` })).statusCode).toBe(
      401,
    );
    expect((await get(`/v1/settlements/${DAY}`, 'cashier')).statusCode).toBe(403);
    expect((await get('/v1/settlements', 'cashier')).statusCode).toBe(403);
    expect(
      (
        await post(
          `/v1/settlements/${DAY}`,
          { expectedRevision: 0, batches: [batch] },
          undefined,
          'cashier',
        )
      ).statusCode,
    ).toBe(403);
    const day = await get(`/v1/settlements/${DAY}`);
    expect(day.statusCode).toBe(200);
    expect(SettlementDaySchema.parse(day.json()).reconciliation.status).toBe('NO_ACTIVITY');
    // Report access alone (no DAY_CLOSE) can read but not enter.
    const role = await db
      .selectFrom('roles')
      .select('permissions')
      .where('id', '=', 'MANAGER')
      .executeTakeFirstOrThrow();
    try {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(role.permissions.filter((p) => p !== 'DAY_CLOSE')) })
        .where('id', '=', 'MANAGER')
        .execute();
      expect((await get(`/v1/settlements/${DAY}`)).statusCode).toBe(200);
      expect(
        (await post(`/v1/settlements/${DAY}`, { expectedRevision: 0, batches: [batch] }))
          .statusCode,
      ).toBe(403);
      expect(
        (
          await post(`/v1/settlements/${DAY}/import`, {
            expectedRevision: 0,
            format: 'synthetic-batch-v1',
            csv: 'x',
          })
        ).statusCode,
      ).toBe(403);
    } finally {
      await db
        .updateTable('roles')
        .set({ permissions: JSON.stringify(role.permissions) })
        .where('id', '=', 'MANAGER')
        .execute();
    }
    expect(
      await db
        .selectFrom('card_settlements')
        .select('id')
        .where('location_id', '=', location)
        .execute(),
    ).toHaveLength(0);
  });

  it('enters, replays on the same key, refuses a stale revision and keeps the history', async () => {
    const cents = await creditSale();
    const key = systemIdGen.next();
    const body = {
      expectedRevision: 0,
      batches: [{ ...batch, salesCents: cents }],
    };
    const first = await post(`/v1/settlements/${DAY}`, body, key);
    expect(first.statusCode, first.body).toBe(201);
    const saved = SettlementDaySchema.parse(first.json());
    expect(saved.reconciliation.status).toBe('MATCHED');
    expect(saved.pos).toEqual({
      salesCount: 1,
      salesCents: cents,
      refundsCount: 0,
      refundsCents: 0,
    });
    expect((await post(`/v1/settlements/${DAY}`, body, key)).json()).toEqual(first.json());
    const stale = await post(`/v1/settlements/${DAY}`, body);
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: 'SETTLEMENT_STALE_REVISION' } });
    expect(
      (await post(`/v1/settlements/${DAY}`, { ...body, expectedRevision: 1 })).statusCode,
    ).toBe(400);
    const corrected = await post(`/v1/settlements/${DAY}`, {
      expectedRevision: 1,
      reason: 'One sale was keyed twice',
      batches: [{ ...batch, salesCount: 2, salesCents: cents * 2 }],
    });
    expect(corrected.statusCode).toBe(201);
    const day = SettlementDaySchema.parse(corrected.json());
    expect(day.entry?.revision).toBe(2);
    expect(day.history.map((h) => h.revision)).toEqual([1]);
    expect(day.reconciliation.differences).toEqual([
      { kind: 'SALES_COUNT', pos: 1, batch: 2, difference: 1 },
      { kind: 'SALES_CENTS', pos: cents, batch: cents * 2, difference: cents },
    ]);
    const list = SettlementRangeSchema.parse(
      (await get('/v1/settlements?from=2026-11-09&to=2026-11-10')).json(),
    );
    expect(list.days.map((d) => [d.businessDate, d.status, d.revision])).toEqual([
      ['2026-11-09', 'NO_ACTIVITY', 0],
      ['2026-11-10', 'DIFFERENCES', 2],
    ]);
  });

  it('refuses card data, unknown fields, future days and bad files without echoing them', async () => {
    const card = '4111111111111111';
    // The answer without its request id: a random id can hold "4111" by chance (it did once,
    // "…74111a…", and failed a full check), and it is never the card number.
    const said = (res: { body: string }) =>
      res.body.replace(/"requestId":"[^"]*"/, '"requestId":""');
    for (const payload of [
      { expectedRevision: 0, batches: [{ ...batch, batchRef: card }] },
      { expectedRevision: 0, batches: [{ ...batch, terminal: '4111 1111 1111 1111' }] },
      { expectedRevision: 0, batches: [batch], cardNumber: card },
      { expectedRevision: 0, batches: [{ ...batch, cardholderName: 'A Person' }] },
    ]) {
      const res = await post(`/v1/settlements/${DAY}`, payload);
      expect(res.statusCode).toBe(400);
      expect(said(res)).not.toContain('4111');
      expect(said(res)).not.toContain('A Person');
    }
    expect((await get('/v1/settlements/2026-11-11')).statusCode).toBe(400);
    expect((await get('/v1/settlements/not-a-date')).statusCode).toBe(400);
    expect((await get('/v1/settlements?from=2026-01-01&to=2026-11-10')).statusCode).toBe(400);
    const header = SYNTHETIC_BATCH_V1_COLUMNS.join(',');
    const refused = await post(`/v1/settlements/${DAY}/import`, {
      expectedRevision: 0,
      format: 'synthetic-batch-v1',
      csv: `${header}\n${DAY},T1,,1,1.00,0,0.00,,,,\n${DAY},T2,${card},1,1.00,0,0.00,,,,`,
    });
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({
      error: { code: 'SETTLEMENT_IMPORT_REFUSED', details: { line: 3 } },
    });
    expect(said(refused)).not.toContain('4111');
    const strict = await post(`/v1/settlements/${DAY}/import`, {
      expectedRevision: 0,
      format: 'synthetic-batch-v1',
      csv: `${header}\n${DAY},T1,,1,1.5,0,0.00,,,,`,
    });
    expect(strict.json()).toMatchObject({
      error: { code: 'SETTLEMENT_IMPORT_REFUSED', details: { line: 2 } },
    });
    expect(
      (
        await post(`/v1/settlements/${DAY}/import`, {
          expectedRevision: 0,
          format: 'echelon',
          csv: 'x',
        })
      ).statusCode,
    ).toBe(400);
    expect(
      await db
        .selectFrom('card_settlements')
        .select('id')
        .where('location_id', '=', location)
        .execute(),
    ).toHaveLength(0);
    const ok = await post(`/v1/settlements/${DAY}/import`, {
      expectedRevision: 0,
      format: 'synthetic-batch-v1',
      csv: `${header}\n${DAY},T1,0412,0,0.00,0,0.00,,,,\n`,
    });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(SettlementDaySchema.parse(ok.json()).entry?.source).toBe('synthetic-batch-v1');
  });

  it('leaves the daily close report and the ledger exactly as they were', async () => {
    const cents = await creditSale();
    const report = (await get('/v1/reports/daily-close')).json<unknown>();
    const ledger = async () =>
      db
        .selectFrom('journal_postings as p')
        .innerJoin('journal_transactions as j', 'j.id', 'p.transaction_id')
        .select(['j.id', 'p.position', 'p.delta_cents', 'p.account_id'])
        .where('j.location_id', '=', location)
        .orderBy('j.id')
        .orderBy('p.position')
        .execute();
    const before = await ledger();
    expect(
      (
        await post(`/v1/settlements/${DAY}`, {
          expectedRevision: 0,
          batches: [
            {
              ...batch,
              salesCents: cents + 1,
              feesCents: 10,
              deposit: { date: '2026-11-12', amountCents: cents - 9, reference: 'DEP-1' },
            },
          ],
        })
      ).statusCode,
    ).toBe(201);
    expect((await get('/v1/reports/daily-close')).json()).toEqual(report);
    expect(await ledger()).toEqual(before);
  });
});
