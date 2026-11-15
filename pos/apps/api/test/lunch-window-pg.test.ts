import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { CartLine, CustomerSelection, OrderSnapshot } from '@cassidys/contracts';
import { createDb, CustomerStore, MenuStore, resetAndMigrate, type Db } from '@cassidys/database';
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
 * Wave 21: when a lunch special (Monday to Friday, 11:00 until 16:00) is judged, for every
 * repricing of its order (`comboWindowAt` in @cassidys/domain): an order for later at its
 * scheduled time; otherwise its start time while it is still the same shop business date
 * (04:00 cut-off); otherwise now. 2026-11-16 is a Monday; Watsonville is UTC-8 in November.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('when the hub judges a lunch special’s window', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-16T23:58:00Z'); // Monday 3:58 PM
  const location = systemIdGen.next();
  let n = 0;
  const post = (url: string, payload: object) =>
    app.inject({
      method: 'POST',
      url,
      headers: { ...staff.manager.headers, 'idempotency-key': `lw-${String(++n)}` },
      payload,
    });
  const at = async (iso: string) => {
    clock.set(iso);
    staff = await refreshLogins(app, staff);
  };
  const special = (instance: string): CartLine[] => [
    {
      lineId: `pz-${instance}`,
      itemId: 'pizza_cheese',
      variantId: 'personal',
      quantity: 1,
      modifiers: [{ modifierId: 'pepperoni', action: 'ADD', portion: 'WHOLE', quantity: 1 }],
      combo: { comboId: 'lunch_pizza_soda', instance, slotId: 'pizza' },
    },
    {
      lineId: `so-${instance}`,
      itemId: 'fountain_soda',
      variantId: 'regular',
      quantity: 1,
      modifiers: [],
      combo: { comboId: 'lunch_pizza_soda', instance, slotId: 'soda' },
    },
  ];
  const bread = (lineId: string): CartLine => ({
    lineId,
    itemId: 'garlic_bread',
    variantId: 'regular',
    quantity: 1,
    modifiers: [],
  });
  const draft = async (fulfillment: object = { type: 'PICKUP' }, customer?: CustomerSelection) => {
    const created = await post('/v1/orders', {
      channel: 'PHONE',
      customer: customer ?? (await defaultCustomer(db, location, staff)),
      fulfillment,
      cart: { lines: [], couponCodes: [] },
    });
    expect(created.statusCode, created.body).toBe(201);
    return created.json<OrderSnapshot>();
  };
  const revise = (order: OrderSnapshot, lines: CartLine[]) =>
    post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: lines.map((line) => ({ type: 'LineAdded', line })),
    });
  const combos = (o: OrderSnapshot) =>
    o.quote.ok ? o.quote.adjustments.filter((a) => a.kind === 'COMBO').map((a) => a.id) : [];
  const WINDOW = 'only offered Mon/Tue/Wed/Thu/Fri 11:00–16:00';

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_lunch_window'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: location,
        slug: 'lunch_window_api',
        name: 'Lunch window API',
        timezone: 'America/Los_Angeles',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menu = cassidysMenuInput(location);
    // One zone by ZIP code, so a phone delivery can be previewed without a map lookup.
    menu.delivery = {
      feeTaxable: false,
      zones: [
        {
          id: 'town',
          name: 'Town',
          feeCents: 700,
          minimumSubtotalCents: 0,
          shape: { kind: 'ZIP_CODES', zips: ['95076'], country: 'US' },
        },
      ],
    };
    const menus = new MenuStore(db, clock, systemIdGen);
    await menus.saveDraft(location, menu, { updatedBy: null });
    await menus.publish(location);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'lunch_window_api' }),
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

  it('started 15:58 on the same business date: added 16:00, sent 16:01, changed 16:30, accepted', async () => {
    await at('2026-11-16T23:58:00Z');
    const started = await draft();

    await at('2026-11-17T00:00:30Z'); // 4:00:30 PM
    const added = await revise(started, special('1'));
    expect(added.statusCode, added.body).toBe(200);
    expect(combos(added.json<OrderSnapshot>())).toEqual(['combo:lunch_pizza_soda:1']);

    await at('2026-11-17T00:01:00Z'); // 4:01 PM
    const sent = await post(`/v1/orders/${started.id}/submit`, {
      expectedRevision: added.json<OrderSnapshot>().revision,
    });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(sent.json<OrderSnapshot>().fulfillmentStatus).toBe('ACCEPTED');
    expect(combos(sent.json<OrderSnapshot>())).toEqual(['combo:lunch_pizza_soda:1']);

    await at('2026-11-17T00:30:00Z'); // 4:30 PM
    const changed = await revise(sent.json<OrderSnapshot>(), [bread('gb')]);
    expect(changed.statusCode, changed.body).toBe(200);
    expect(combos(changed.json<OrderSnapshot>())).toEqual(['combo:lunch_pizza_soda:1']);
  });

  it('started Friday 15:58 and sent 16:01: accepted; the same order repriced Saturday 19:00: refused', async () => {
    await at('2026-11-20T23:58:00Z'); // Friday 3:58 PM
    const started = await draft();
    const added = await revise(started, special('2'));
    expect(added.statusCode, added.body).toBe(200);
    await at('2026-11-21T00:01:00Z'); // Friday 4:01 PM
    const sent = await post(`/v1/orders/${started.id}/submit`, {
      expectedRevision: added.json<OrderSnapshot>().revision,
    });
    expect(sent.statusCode, sent.body).toBe(200);
    expect(combos(sent.json<OrderSnapshot>())).toEqual(['combo:lunch_pizza_soda:2']);

    await at('2026-11-22T03:00:00Z'); // Saturday 7:00 PM: another business date
    const late = await revise(sent.json<OrderSnapshot>(), [bread('gb2')]);
    expect(late.statusCode).toBe(422);
    expect(late.body).toContain(WINDOW);
  });

  it('started at 16:00: a special is refused, with the hub’s words', async () => {
    await at('2026-11-17T00:00:00Z'); // Monday 4:00 PM exactly
    const refused = await revise(await draft(), special('3'));
    expect(refused.statusCode).toBe(422);
    expect(refused.body).toContain('ORDER_NOT_PRICEABLE');
    expect(refused.body).toContain(WINDOW);
  });

  it('an order for later is judged at its scheduled time: Saturday dinner refused, Tuesday noon accepted', async () => {
    await at('2026-11-17T20:00:00Z'); // Tuesday noon, inside the window
    const saturday = await draft({ type: 'PICKUP', scheduledAt: '2026-11-22T02:00:00.000Z' });
    const refused = await revise(saturday, special('4'));
    expect(refused.statusCode).toBe(422);
    expect(refused.body).toContain(WINDOW);

    await at('2026-11-18T02:00:00Z'); // Tuesday 6:00 PM, outside the window
    const tomorrow = await draft({ type: 'PICKUP', scheduledAt: '2026-11-18T20:00:00.000Z' });
    const accepted = await revise(tomorrow, special('5'));
    expect(accepted.statusCode, accepted.body).toBe(200);
    expect(combos(accepted.json<OrderSnapshot>())).toEqual(['combo:lunch_pizza_soda:5']);
  });

  it('one line of a special cannot be removed by itself; the whole special can', async () => {
    await at('2026-11-18T20:00:00Z'); // Wednesday noon
    const started = await draft();
    const added = await revise(started, special('7'));
    expect(added.statusCode, added.body).toBe(200);
    const order = added.json<OrderSnapshot>();
    const one = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: [{ type: 'LineVoided', lineId: 'pz-7', reason: 'removed before sending' }],
    });
    // Never left priced a la carte by accident: the hub refuses half a special.
    expect(one.statusCode).toBe(422);
    expect(one.body).toContain('is missing: Personal one-topping pizza');
    const whole = await post(`/v1/orders/${order.id}/revise`, {
      expectedRevision: order.revision,
      events: ['pz-7', 'so-7'].map((lineId) => ({
        type: 'LineVoided',
        lineId,
        reason: 'removed before sending',
      })),
    });
    expect(whole.statusCode, whole.body).toBe(200);
    expect(whole.json<OrderSnapshot>().cart.lines).toEqual([]);
  });

  it('the delivery preview judges it the same way: started 15:58, previewed 16:02, priced', async () => {
    await at('2026-11-18T23:58:00Z'); // Wednesday 3:58 PM
    const crm = new CustomerStore(db, clock, systemIdGen);
    const customerId = systemIdGen.next(),
      addressId = systemIdGen.next();
    await crm.save({
      id: customerId,
      locationId: location,
      expectedVersion: 0,
      key: 'lw-customer',
      actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
      details: {
        name: 'Lunch caller',
        notes: '',
        flags: [],
        phones: [{ id: systemIdGen.next(), label: '', number: '+15595550177', primary: true }],
        addresses: [
          {
            id: addressId,
            label: 'Work',
            line1: '1 Main St',
            line2: '',
            city: 'Watsonville',
            region: 'CA',
            postalCode: '95076',
            country: 'US',
            instructions: '',
            primary: true,
          },
        ],
      },
    });
    const started = await draft(
      { type: 'DELIVERY' },
      { customerId, customerVersion: 1, addressId },
    );
    const added = await revise(started, special('6'));
    expect(added.statusCode, added.body).toBe(200);

    await at('2026-11-19T00:02:00Z'); // 4:02 PM
    const previewed = await post(`/v1/orders/${started.id}/delivery-preview`, {
      expectedRevision: added.json<OrderSnapshot>().revision,
    });
    expect(previewed.statusCode, previewed.body).toBe(200);
    const body = previewed.json<{ quote: OrderSnapshot['quote'] | null }>();
    expect(body.quote?.ok, previewed.body).toBe(true);
    expect(body.quote?.ok === true ? body.quote.adjustments.map((a) => a.id) : []).toContain(
      'combo:lunch_pizza_soda:6',
    );
  });
});
