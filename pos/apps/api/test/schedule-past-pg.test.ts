import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot } from '@cassidys/contracts';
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
 * Risk R-05, the case the independent review found: once a scheduled order's time has
 * passed (its timed send failed, say), changing only its order type keeps the same time and
 * must not be refused as "in the past". No outbox worker runs here, so nothing fires the
 * order behind the test's back.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('a scheduled time that has passed (R-05)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-09T18:00:00Z'); // Monday 10:00 AM in Watsonville
  const location = systemIdGen.next();
  let n = 0;
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff.manager.headers, 'idempotency-key': `sp-${String(++n)}` },
      payload,
    });

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_schedule_past'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'schedule_past_api',
        name: 'Schedule past API',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'schedule_past_api' }),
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

  it('lets an accepted order change only its type after its time has passed', async () => {
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP', scheduledAt: '2026-11-09T19:00:00.000Z' }, // 11:00 AM
      cart: {
        lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] }],
        couponCodes: [],
      },
    });
    const draft = created.json<OrderSnapshot>();
    const sent = await post(`/v1/orders/${draft.id}/submit`, { expectedRevision: draft.revision });
    expect(sent.statusCode, sent.body).toBe(200);
    const accepted = sent.json<OrderSnapshot>();
    expect(accepted.fulfillmentStatus).toBe('ACCEPTED');

    clock.set('2026-11-09T19:30:00Z'); // 11:30 AM: the time has passed, nothing fired it
    staff = await refreshLogins(app, staff);
    const typeOnly = await post(`/v1/orders/${accepted.id}/revise`, {
      expectedRevision: accepted.revision,
      events: [
        {
          type: 'FulfillmentSet',
          fulfillment: { type: 'DINE_IN', scheduledAt: '2026-11-09T19:00:00.000Z' },
        },
      ],
    });
    expect(typeOnly.statusCode, typeOnly.body).toBe(200);
    // Moving it to another time that has also passed is still refused.
    const moved = await post(`/v1/orders/${accepted.id}/revise`, {
      expectedRevision: typeOnly.json<OrderSnapshot>().revision,
      events: [
        {
          type: 'FulfillmentSet',
          fulfillment: { type: 'DINE_IN', scheduledAt: '2026-11-09T19:10:00.000Z' },
        },
      ],
    });
    expect(moved.statusCode).toBe(422);
  });

  // Risk R-17: a scheduled order whose timed send never happened shows as an alert on every
  // terminal (through printing health), with five minutes of slack.
  it('alerts when a scheduled order is past its kitchen time and not sent', async () => {
    clock.set('2026-11-09T20:00:00Z'); // noon
    staff = await refreshLogins(app, staff);
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, location, staff),
      fulfillment: { type: 'PICKUP', scheduledAt: '2026-11-09T21:00:00.000Z' }, // 1:00 PM
      cart: {
        lines: [{ itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] }],
        couponCodes: [],
      },
    });
    const draft = created.json<OrderSnapshot>();
    expect(
      (await post(`/v1/orders/${draft.id}/submit`, { expectedRevision: draft.revision }))
        .statusCode,
    ).toBe(200);
    const health = async () =>
      (
        await app.inject({
          method: 'GET',
          url: '/v1/printing/health',
          headers: staff.manager.headers,
        })
      ).json<{ state: string; message: string }>();
    // The first test's order (11:00, never sent: no scheduler runs here) is already late.
    // This one's kitchen time is 12:45 (15 minutes' lead); at 12:49 it is not yet an alarm.
    clock.set('2026-11-09T20:49:00Z');
    staff = await refreshLogins(app, staff);
    expect((await health()).message).toMatch(/^1 scheduled order is past its kitchen time/);
    clock.set('2026-11-09T20:51:00Z');
    staff = await refreshLogins(app, staff);
    const late = await health();
    expect(late.state).toBe('down');
    expect(late.message).toMatch(/^2 scheduled orders are past their kitchen time and not sent/);
  });
});
