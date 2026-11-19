import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot } from '@cassidys/contracts';
import { createDb, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Audit 2026-11-19 (A5-03, playbook FT-01/FT-08): a payment, a refund or a dispatch step
 * writes a new revision of a future order through a store that does not know the shop's
 * kitchen lead time. The new timed send must keep the lead the order was scheduled with,
 * not fall back to 15 minutes.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('a future order keeps its kitchen lead time when it is paid', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const loc = systemIdGen.next();
  const clock = fakeClock('2030-01-01T10:00:00.000Z');
  const LEAD = 30;
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...staff.owner.headers, 'idempotency-key': systemIdGen.next() },
    });
  async function fireJobs(orderId: string) {
    const jobs = await db
      .selectFrom('outbox_events')
      .select(['payload', 'available_at'])
      .where('event_type', '=', 'order.fire_due')
      .execute();
    return jobs
      .map((j) => ({
        ...(j.payload as { orderId: string; expectedRevision: number; fireAt: string }),
        availableAt: j.available_at,
      }))
      .filter((j) => j.orderId === orderId)
      .sort((a, b) => a.expectedRevision - b.expectedRevision);
  }

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_schedule_lead'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'schedule_lead_api',
        name: 'Schedule lead test',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = placeholderMenuInput(loc);
    menu.hours = {};
    const menus = new MenuStore(db, systemClock, systemIdGen);
    await menus.saveDraft(loc, menu, { updatedBy: null });
    await menus.publish(loc);
    const station = systemIdGen.next();
    await db
      .insertInto('kitchen_stations')
      .values({ id: station, location_id: loc, name: 'Test KDS', mode: 'KDS', enabled: true })
      .execute();
    await db
      .insertInto('routing_rules')
      .values({
        id: systemIdGen.next(),
        location_id: loc,
        station_id: station,
        target_type: 'ALL',
        target_id: null,
      })
      .execute();
    app = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'schedule_lead_api',
        SESSION_IDLE_SECONDS: '86400',
        SESSION_MAX_SECONDS: '86400',
        SCHEDULE_PREP_LEAD_MINUTES: String(LEAD),
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, loc, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('paying a scheduled order re-times its kitchen send at the same lead, not 15 minutes', async () => {
    const scheduledAt = new Date(clock.now().getTime() + 120 * 60000).toISOString();
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      customer: await defaultCustomer(db, loc, staff),
      fulfillment: { type: 'PICKUP', scheduledAt },
      cart: {
        lines: [
          { lineId: 'p', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
        ],
        couponCodes: [],
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const draft = created.json<OrderSnapshot>();
    const submit = await post(`/v1/orders/${draft.id}/submit`, { expectedRevision: 1 });
    expect(submit.statusCode, submit.body).toBe(200);
    const order = submit.json<OrderSnapshot>();
    const expectedFire = Date.parse(scheduledAt) - LEAD * 60000;
    const before = await fireJobs(order.id);
    expect(before.at(-1)?.availableAt.getTime()).toBe(expectedFire);

    if (!order.quote.ok) throw new Error('the order has no price');
    const due = order.quote.totalCents;
    const paid = await post('/v1/tenders', {
      orderId: order.id,
      expectedRevision: order.revision,
      tender: 'CREDIT',
      amountCents: due,
      dueCents: due,
    });
    expect(paid.statusCode, paid.body).toBeLessThan(300);
    const now = await app.orders?.get(order.id);
    expect(now?.revision).toBeGreaterThan(order.revision);
    expect(now?.fulfillmentStatus).toBe('ACCEPTED');

    const after = await fireJobs(order.id);
    const latest = after.at(-1);
    expect(latest?.expectedRevision).toBe(now?.revision);
    expect(latest?.availableAt.getTime()).toBe(expectedFire);
    expect(Date.parse(latest?.fireAt ?? '')).toBe(expectedFire);
  });
});
