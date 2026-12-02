import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { OrderSnapshot } from '@cassidys/contracts';
import {
  createDb,
  MenuStore,
  PrinterHealthStore,
  resetAndMigrate,
  type Db,
} from '@cassidys/database';
import { systemClock, systemIdGen } from '@cassidys/domain';
import { ensureTestDatabase, placeholderMenuInput, testDatabaseBaseUrl } from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { defaultCustomer } from './helpers/customer';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M10-T05 / risk R-10 (playbook OR-03, OR-04, OF-04): the hub dies after an order change
 * is saved but before its answer is recorded. The terminal still holds the request and
 * replays it, with the same Idempotency-Key, after the hub restarts and the dead hub's
 * claim has lapsed. The replay must report the change as done, not refuse it as stale,
 * or the order sits accepted and never reaches the kitchen.
 */
const base = testDatabaseBaseUrl();
if (!base) console.warn('[api] no TEST_DATABASE_URL: restart mid-submit tests skipped');

describe.skipIf(!base)('hub restart between saving a change and recording its answer', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const loc = systemIdGen.next(),
    station = systemIdGen.next();
  const config = loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'restart_mid_submit' });
  const make = async () => {
    const built = buildApp({ config, db, outbox: { enabled: false } });
    await built.ready();
    return built;
  };
  const post = (url: string, payload: object, key: string, headers = staff.owner.headers) =>
    app.inject({ method: 'POST', url, payload, headers: { ...headers, 'idempotency-key': key } });

  /** What a hub that died mid-request leaves: an unanswered claim, lapsed by now. */
  const crashBeforeAnswer = (key: string) =>
    db
      .updateTable('idempotency_keys')
      .set({ response_status: null, response_body: null, expires_at: new Date(Date.now() - 1) })
      .where('key', '=', key)
      .executeTakeFirstOrThrow();

  /** The hub "restarts": a new app on the same database. */
  const restart = async () => {
    await app.close();
    app = await make();
  };

  const createOrder = async (key: string, scheduledAt?: string) => {
    const created = await post(
      '/v1/orders',
      {
        channel: 'COUNTER',
        customer: await defaultCustomer(db, loc, staff),
        fulfillment: { type: 'PICKUP', ...(scheduledAt === undefined ? {} : { scheduledAt }) },
        cart: {
          lines: [
            {
              lineId: 'pizza',
              itemId: 'pizza_cheese',
              variantId: 'large',
              quantity: 1,
              modifiers: [],
            },
          ],
          couponCodes: [],
        },
      },
      key,
    );
    expect(created.statusCode).toBe(201);
    return created.json<OrderSnapshot>();
  };

  const ticketCount = async (orderId: string) =>
    (
      await db
        .selectFrom('production_tickets')
        .select((eb) => eb.fn.countAll<string>().as('n'))
        .where('order_id', '=', orderId)
        .executeTakeFirstOrThrow()
    ).n;

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_restart'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: loc,
        slug: 'restart_mid_submit',
        name: 'Restart test',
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
    await db
      .insertInto('kitchen_stations')
      .values({
        id: station,
        location_id: loc,
        name: 'Make',
        mode: 'KDS',
        primary_printer_id: null,
        backup_printer_id: null,
        enabled: true,
      })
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
    app = await make();
    staff = await seedStaff(db, app, loc);
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('a replayed submit reports the saved submit, and the queued fire then goes through', async () => {
    const order = await createOrder('r10-create-1');
    const submitted = await post(
      `/v1/orders/${order.id}/submit`,
      { expectedRevision: 1 },
      'r10-s1',
    );
    expect(submitted.statusCode).toBe(200);
    await crashBeforeAnswer('r10-s1');
    await restart();

    const replay = await post(`/v1/orders/${order.id}/submit`, { expectedRevision: 1 }, 'r10-s1');
    expect(replay.statusCode).toBe(200);
    const snapshot = replay.json<OrderSnapshot>();
    expect(snapshot.revision).toBe(2);
    expect(snapshot.fulfillmentStatus).toBe('ACCEPTED');
    expect(snapshot.displayNumber).toBe(submitted.json<OrderSnapshot>().displayNumber);

    // The terminal's queued fire (expected revision 2) follows and reaches the kitchen once.
    const fired = await post(
      `/v1/orders/${order.id}/fulfillment`,
      { expectedRevision: 2, action: 'FIRE' },
      'r10-f1',
    );
    expect(fired.statusCode).toBe(200);
    expect(fired.json<OrderSnapshot>().fulfillmentStatus).toBe('IN_PRODUCTION');
    expect(Number(await ticketCount(order.id))).toBe(1);
  });

  it('a replayed fire reports the saved fire without a second ticket', async () => {
    const order = await createOrder('r10-create-2');
    expect(
      (await post(`/v1/orders/${order.id}/submit`, { expectedRevision: 1 }, 'r10-s2')).statusCode,
    ).toBe(200);
    const body = { expectedRevision: 2, action: 'FIRE' };
    expect((await post(`/v1/orders/${order.id}/fulfillment`, body, 'r10-f2')).statusCode).toBe(200);
    await crashBeforeAnswer('r10-f2');
    await restart();

    const replay = await post(`/v1/orders/${order.id}/fulfillment`, body, 'r10-f2');
    expect(replay.statusCode).toBe(200);
    expect(replay.json<OrderSnapshot>()).toMatchObject({
      revision: 3,
      fulfillmentStatus: 'IN_PRODUCTION',
    });
    expect(Number(await ticketCount(order.id))).toBe(1);
  });

  it('a replayed revise and cancel report the saved change', async () => {
    const order = await createOrder('r10-create-3');
    const revise = {
      expectedRevision: 1,
      events: [
        {
          type: 'LineChanged',
          lineId: 'pizza',
          line: {
            lineId: 'pizza',
            itemId: 'pizza_cheese',
            variantId: 'large',
            quantity: 2,
            modifiers: [],
          },
        },
      ],
    };
    expect((await post(`/v1/orders/${order.id}/revise`, revise, 'r10-v3')).statusCode).toBe(200);
    await crashBeforeAnswer('r10-v3');
    await restart();
    const replayed = await post(`/v1/orders/${order.id}/revise`, revise, 'r10-v3');
    expect(replayed.statusCode).toBe(200);
    expect(replayed.json<OrderSnapshot>().revision).toBe(2);
    expect(replayed.json<OrderSnapshot>().cart.lines[0]?.quantity).toBe(2);

    const cancel = { expectedRevision: 2, reason: 'customer left' };
    expect((await post(`/v1/orders/${order.id}/cancel`, cancel, 'r10-c3')).statusCode).toBe(200);
    await crashBeforeAnswer('r10-c3');
    await restart();
    const again = await post(`/v1/orders/${order.id}/cancel`, cancel, 'r10-c3');
    expect(again.statusCode).toBe(200);
    expect(again.json<OrderSnapshot>()).toMatchObject({
      revision: 3,
      fulfillmentStatus: 'CANCELLED',
    });
  });

  // The terminal itself can die between its two calls (submit, then fire): nothing is left
  // to replay the fire. Every terminal is then told, through printing health, within minutes.
  it('alerts when an order for now was accepted but never sent to the kitchen', async () => {
    const health = async () =>
      (
        await app.inject({
          method: 'GET',
          url: '/v1/printing/health',
          headers: staff.manager.headers,
        })
      ).json<{ state: string; message: string; attention: number }>();
    const before = await health();
    // An order for later waits as accepted on purpose: never part of this alarm.
    const later = await createOrder(
      'r10-create-5later',
      new Date(Date.now() + 2 * 60 * 60_000).toISOString(),
    );
    expect(
      (await post(`/v1/orders/${later.id}/submit`, { expectedRevision: 1 }, 'r10-s5later'))
        .statusCode,
    ).toBe(200);
    await db
      .updateTable('orders')
      .set({ updated_at: new Date(Date.now() - 30 * 60_000) })
      .where('id', '=', later.id)
      .execute();
    const order = await createOrder('r10-create-5');
    expect(
      (await post(`/v1/orders/${order.id}/submit`, { expectedRevision: 1 }, 'r10-s5')).statusCode,
    ).toBe(200);
    const age = (minutes: number) =>
      db
        .updateTable('orders')
        .set({ updated_at: new Date(Date.now() - minutes * 60_000) })
        .where('id', '=', order.id)
        .execute();
    await age(2); // a send still in progress, or a cashier about to tap: not yet an alarm
    expect((await health()).message).toBe(before.message);
    await age(4);
    const late = await health();
    expect(late.state).toBe('down');
    expect(late.message).toMatch(/^1 order was accepted but not sent to the kitchen/);
    // A printer fault at the same time is still shown, not hidden by this alarm.
    const printer = systemIdGen.next();
    await db
      .insertInto('printers')
      .values({
        id: printer,
        location_id: loc,
        name: 'Kitchen printer',
        profile: 'escpos',
        transport: 'TCP',
        host: '127.0.0.1',
        enabled: true,
      })
      .execute();
    await new PrinterHealthStore(db, systemClock, systemIdGen).record(
      loc,
      printer,
      'PAPER_OUT',
      new Date(),
    );
    const both = await health();
    expect(both.message).toMatch(/^1 order was accepted but not sent to the kitchen/);
    expect(both.message).toContain('Kitchen printer: Out of paper or cover open');
    await db.deleteFrom('printer_health').where('printer_id', '=', printer).execute();
    await db.deleteFrom('printers').where('id', '=', printer).execute();
    // An order left from long ago is for the end-of-day review, not a standing alarm.
    await age(13 * 60);
    expect((await health()).message).toBe(before.message);
    await age(4);
    // Sending it clears the alarm.
    expect(
      (
        await post(
          `/v1/orders/${order.id}/fulfillment`,
          { expectedRevision: 2, action: 'FIRE' },
          'r10-f5',
        )
      ).statusCode,
    ).toBe(200);
    expect((await health()).message).toBe(before.message);
  });

  it('the same key with a different change, after the claim lapsed, is not taken as done', async () => {
    const order = await createOrder('r10-create-6');
    const change = (quantity: number) => ({
      expectedRevision: 1,
      events: [
        {
          type: 'LineChanged',
          lineId: 'pizza',
          line: {
            lineId: 'pizza',
            itemId: 'pizza_cheese',
            variantId: 'large',
            quantity,
            modifiers: [],
          },
        },
      ],
    });
    expect((await post(`/v1/orders/${order.id}/revise`, change(2), 'r10-v6')).statusCode).toBe(200);
    await crashBeforeAnswer('r10-v6');
    const other = await post(`/v1/orders/${order.id}/revise`, change(3), 'r10-v6');
    expect(other.statusCode).toBe(409);
    expect(other.json<{ error: { code: string } }>().error.code).toBe('ORDER_REVISION_CONFLICT');
  });

  it('only the same person on the same terminal replays: anyone else is still told it is stale', async () => {
    const order = await createOrder('r10-create-4');
    expect(
      (await post(`/v1/orders/${order.id}/submit`, { expectedRevision: 1 }, 'r10-s4')).statusCode,
    ).toBe(200);
    await crashBeforeAnswer('r10-s4');
    await restart();
    const other = await post(
      `/v1/orders/${order.id}/submit`,
      { expectedRevision: 1 },
      'r10-s4',
      staff.manager.headers,
    );
    expect(other.statusCode).toBe(409);
    expect(other.json<{ error: { code: string } }>().error.code).toBe('ORDER_REVISION_CONFLICT');
    // A fresh key from the same person is a new request, and stale.
    const fresh = await post(`/v1/orders/${order.id}/submit`, { expectedRevision: 1 }, 'r10-s4b');
    expect(fresh.statusCode).toBe(409);
  });
});
