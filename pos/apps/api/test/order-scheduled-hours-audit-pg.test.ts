import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { CartLine, OrderSnapshot } from '@cassidys/contracts';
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
import { refreshLogins, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Audit 2026-11-19, A6-04 (hub side): an order for later is judged by the shop's hours at
 * its scheduled time, as the website service judges it, not by whether the shop is open
 * when the order arrives. Hours 11:00–22:00 every day; online orders stop at 21:50.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('an order for later is judged at its scheduled time', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  // Wednesday 18 November 2026, 11:00 PM in the shop (PST, UTC-8): closed.
  const clock = fakeClock('2026-11-19T07:00:00Z');
  const location = systemIdGen.next();
  const at = async (iso: string) => {
    clock.set(iso);
    staff = await refreshLogins(app, staff);
  };
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff.manager.headers, 'idempotency-key': systemIdGen.next() },
      payload,
    });
  const bread: CartLine = {
    lineId: 'gb',
    itemId: 'garlic_bread',
    variantId: 'regular',
    quantity: 1,
    modifiers: [],
  };
  const order = (channel: 'WEB' | 'COUNTER', scheduledAt?: string) =>
    post('/v1/orders', {
      channel,
      fulfillment: { type: 'PICKUP', ...(scheduledAt === undefined ? {} : { scheduledAt }) },
      cart: { lines: [bread], couponCodes: [] },
    });
  const closedReason = (res: { json: () => unknown }) =>
    JSON.stringify((res.json() as { error: { details?: unknown } }).error.details);

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_sched_hours_audit'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'sched_hours_audit',
        name: 'Scheduled hours audit',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: JSON.stringify({ orderRules: { requireCustomer: false } }),
      })
      .execute();
    const menu = cassidysMenuInput(location);
    const day = [{ open: '11:00', close: '22:00' }];
    menu.hours = { MON: day, TUE: day, WED: day, THU: day, FRI: day, SAT: day, SUN: day };
    const last = { allOrders: '21:50' };
    menu.lastOrder = {
      MON: last,
      TUE: last,
      WED: last,
      THU: last,
      FRI: last,
      SAT: last,
      SUN: last,
    };
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, menu, { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'sched_hours_audit' }),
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

  it('a web order at 11 PM for noon tomorrow is taken, and sent at 10:30 the next morning', async () => {
    await at('2026-11-19T07:00:00Z'); // Wed 11:00 PM
    const created = await order('WEB', '2026-11-19T20:00:00Z'); // Thu 12:00 PM
    expect(created.statusCode, created.body).toBe(201);
    const draft = created.json<OrderSnapshot>();
    expect(draft.quote.ok).toBe(true);
    await at('2026-11-19T18:30:00Z'); // Thu 10:30 AM, before opening
    const sent = await post(`/v1/orders/${draft.id}/submit`, { expectedRevision: draft.revision });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.json<OrderSnapshot>().fulfillmentStatus).toBe('ACCEPTED');
  });

  it('a web order for a time the shop is closed is refused', async () => {
    await at('2026-11-19T07:00:00Z'); // Wed 11:00 PM
    const res = await order('WEB', '2026-11-19T07:30:00Z'); // Wed 11:30 PM
    expect(res.statusCode, res.body).toBe(422);
    expect(closedReason(res)).toContain('STORE_CLOSED');
  });

  it('a web order for now while the shop is closed is still refused', async () => {
    await at('2026-11-19T07:00:00Z');
    const res = await order('WEB');
    expect(res.statusCode, res.body).toBe(422);
    expect(closedReason(res)).toContain('STORE_CLOSED');
  });

  it('the last-order time is judged at the scheduled time', async () => {
    await at('2026-11-19T05:55:00Z'); // Wed 9:55 PM: open, past the 9:50 last order
    const tomorrow = await order('WEB', '2026-11-19T20:00:00Z'); // Thu noon
    expect(tomorrow.statusCode, tomorrow.body).toBe(201);
    const tooLate = await order('WEB', '2026-11-20T05:55:00Z'); // Thu 9:55 PM
    expect(tooLate.statusCode, tooLate.body).toBe(422);
    expect(closedReason(tooLate)).toContain('STORE_CLOSED');
  });

  it('a counter order for tomorrow taken while open behaves as before', async () => {
    await at('2026-11-19T04:00:00Z'); // Wed 8:00 PM, open
    const created = await order('COUNTER', '2026-11-19T20:00:00Z');
    expect(created.statusCode, created.body).toBe(201);
    const draft = created.json<OrderSnapshot>();
    const sent = await post(`/v1/orders/${draft.id}/submit`, { expectedRevision: draft.revision });
    expect(sent.statusCode, sent.body).toBe(200);
    // Staff may still take one for a time the shop is closed while it is open (as before).
    const early = await order('COUNTER', '2026-11-19T17:00:00Z'); // Thu 9:00 AM
    expect(early.statusCode, early.body).toBe(201);
  });

  // Q-27 (owner, 2026-11-23): the hours refuse the website and the phone agent only. The
  // counter is never blocked: after closing, before opening, or for a time that is closed.
  it('the counter takes and sends an order after closing and before opening', async () => {
    for (const now of [
      '2026-11-19T06:05:00Z', // Wed 10:05 PM, five minutes after closing
      '2026-11-19T11:00:00Z', // Thu 3:00 AM
      '2026-11-19T18:45:00Z', // Thu 10:45 AM, before opening
    ]) {
      await at(now);
      const created = await order('COUNTER');
      expect(created.statusCode, `${now}: ${created.body}`).toBe(201);
      const draft = created.json<OrderSnapshot>();
      expect(draft.quote.ok, now).toBe(true);
      const sent = await post(`/v1/orders/${draft.id}/submit`, {
        expectedRevision: draft.revision,
      });
      expect(sent.statusCode, `${now}: ${sent.body}`).toBe(200);
      expect(sent.json<OrderSnapshot>().fulfillmentStatus, now).not.toBe('DRAFT');
      // The website at the same moment is refused.
      const web = await order('WEB');
      expect(web.statusCode, now).toBe(422);
      expect(closedReason(web)).toContain('STORE_CLOSED');
    }
  });

  it('the counter takes an order for later while the shop is closed now', async () => {
    await at('2026-11-19T18:45:00Z'); // Thu 10:45 AM, before opening
    const lunch = await order('COUNTER', '2026-11-19T20:00:00Z'); // Thu noon
    expect(lunch.statusCode, lunch.body).toBe(201);
    expect(lunch.json<OrderSnapshot>().quote.ok).toBe(true);
    const closedTime = await order('COUNTER', '2026-11-20T07:30:00Z'); // Thu 11:30 PM
    expect(closedTime.statusCode, closedTime.body).toBe(201);
  });
});
