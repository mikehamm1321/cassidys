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
});
