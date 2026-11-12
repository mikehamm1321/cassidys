import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot, SalesReport } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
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
 * Q-15 continuous numbering: order numbers never reset, but every order keeps its real
 * business date, so the sales reports, the ProfitPlus file and the journal still find it.
 * (Found in the M9-T10 review: the counter's placeholder date used to become the order's.)
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('continuous order numbers keep real business dates', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-09T02:30:00Z'); // Sunday 6:30 PM: 2026-11-08
  const location = systemIdGen.next();
  let n = 0;
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff.manager.headers, 'idempotency-key': `num-${String(++n)}` },
      payload,
    });
  async function sent(): Promise<OrderSnapshot> {
    const res = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP' },
      cart: {
        lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] }],
        couponCodes: [],
      },
    });
    const o = res.json<OrderSnapshot>();
    const s = await post(`/v1/orders/${o.id}/submit`, { expectedRevision: o.revision });
    expect(s.statusCode).toBe(200);
    return s.json<OrderSnapshot>();
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_numbering'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'numbering_api',
        name: 'Numbering API',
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
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'numbering_api',
        ORDER_NUMBERING: 'CONTINUOUS',
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, location, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('numbers on across days while each order keeps its own business date', async () => {
    const sunday = await sent();
    clock.set('2026-11-10T02:30:00Z'); // Monday 6:30 PM: 2026-11-09
    staff = await refreshLogins(app, staff);
    const monday = await sent();
    expect([sunday.displayNumber, monday.displayNumber]).toEqual([1, 2]);
    expect([sunday.businessDate, monday.businessDate]).toEqual(['2026-11-08', '2026-11-09']);
    const report = await app.inject({
      method: 'GET',
      url: '/v1/reports/sales?from=2026-11-09&to=2026-11-09',
      headers: staff.manager.headers,
    });
    expect(report.json<SalesReport>().totals.orders).toBe(1);
  });
});
