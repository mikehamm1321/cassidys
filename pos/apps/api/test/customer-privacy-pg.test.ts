import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { CustomerErasure, CustomerExport, OrderSnapshot } from '@cassidys/contracts';
import {
  createDb,
  CustomerStore,
  MenuStore,
  PgGeocodeCache,
  PrivacyStore,
  privacySweep,
  resetAndMigrate,
  sql,
  type Db,
} from '@cassidys/database';
import { addressCacheKey, systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { PINS, seedStaff, type StaffFixture } from './helpers/staff';

/**
 * M10-T08 privacy (ADR-0013): export a customer's data and erase them. Erasure redacts the
 * customer inside the append-only order history and nothing else there can change.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('customer privacy: export and erase (M10-T08)', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-09T20:00:00.000Z');
  const locationId = systemIdGen.next();
  const NAME = 'Zebulon Quartzfield';
  const PHONE = '+18315550147';
  const STREET = '742 Evergreen Terrace';
  const NOTE = 'Ring twice, ask for Zebulon';
  let key = 0;
  const post = (url: string, payload: object, headers = staff.cashier.headers) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...headers, 'idempotency-key': `privacy-${++key}` },
    });
  const customer = async (name = NAME, phone = PHONE) => {
    const id = systemIdGen.next();
    await new CustomerStore(db, clock, systemIdGen).save({
      id,
      locationId,
      expectedVersion: 0,
      key: `fixture-${id}`,
      actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
      details: {
        name,
        notes: 'Private CRM note',
        flags: ['VIP'],
        phones: [{ id: systemIdGen.next(), label: 'Cell', number: phone, primary: true }],
        addresses: [
          {
            id: systemIdGen.next(),
            label: 'Home',
            line1: STREET,
            line2: '',
            city: 'Watsonville',
            region: 'CA',
            postalCode: '95076',
            country: 'US',
            instructions: 'Gate code 1234',
            primary: true,
          },
        ],
      },
    });
    return id;
  };
  /** A draft pickup order for the customer, with the customer's phone and a note on it. */
  const order = async (customerId: string) => {
    let response = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP', note: NOTE },
      cart: {
        lines: [
          { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
        ],
        couponCodes: [],
      },
    });
    expect(response.statusCode).toBe(201);
    const created = response.json<OrderSnapshot>();
    const phoneId = (await new CustomerStore(db, clock, systemIdGen).get(locationId, customerId))
      ?.details.phones[0]?.id;
    response = await post(`/v1/orders/${created.id}/revise`, {
      expectedRevision: created.revision,
      events: [
        { type: 'CustomerSelected', selection: { customerId, customerVersion: 1, phoneId } },
      ],
    });
    expect(response.statusCode).toBe(200);
    return response.json<OrderSnapshot>();
  };
  const cancel = async (o: OrderSnapshot) => {
    const response = await post(`/v1/orders/${o.id}/cancel`, {
      expectedRevision: o.revision,
      reason: 'Customer changed their mind',
    });
    expect(response.statusCode).toBe(200);
    return response.json<OrderSnapshot>();
  };
  const historyText = async (orderId: string) => {
    const rows = await sql<{ t: string }>`
      SELECT snapshot::text AS t FROM order_revisions WHERE order_id = ${orderId}
      UNION ALL SELECT payload::text FROM order_events WHERE order_id = ${orderId}`.execute(db);
    return rows.rows.map((r) => r.t).join('\n');
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_privacy'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'privacy_api',
        name: 'Synthetic',
        timezone: 'UTC',
        business_day_cutoff: '04:00',
        currency: 'USD',
        settings: '{}',
      })
      .execute();
    const menus = new MenuStore(db, clock, systemIdGen);
    const menu = placeholderMenuInput(locationId);
    menu.hours = {};
    await menus.saveDraft(locationId, menu, { updatedBy: null });
    await menus.publish(locationId);
    app = buildApp({
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'privacy_api' }),
      db,
      clock,
      outbox: { enabled: false },
    });
    await app.ready();
    staff = await seedStaff(db, app, locationId, clock.now());
  });
  afterAll(async () => {
    await app.close();
    await db.destroy();
  });

  it('the redaction function keeps the order and removes only the personal fields', async () => {
    const input = {
      id: 'o1',
      totalCents: 2189,
      customer: {
        customerId: 'c1',
        customerVersion: 2,
        name: NAME,
        phone: { id: 'p', label: 'Cell', number: PHONE, primary: true },
        address: { line1: STREET },
        flags: ['VIP'],
      },
      delivery: { zoneId: 'z1', location: { lat: 36.9, lng: -121.7 } },
      fulfillment: { type: 'DELIVERY', note: NOTE },
      lines: [{ lineId: 'a', note: 'Well done' }],
    };
    const { rows } = await sql<{ out: unknown; nested: unknown; plain: unknown }>`
      SELECT privacy_redact_order_json(${JSON.stringify(input)}::jsonb) AS out,
        privacy_redact_order_json(${JSON.stringify({ order: input })}::jsonb) AS nested,
        privacy_redact_order_json('{"type":"LinesChanged","lines":[]}'::jsonb) AS plain`.execute(
      db,
    );
    const expected = {
      ...input,
      customer: { customerId: 'c1', customerVersion: 2, name: 'Erased customer', flags: [] },
      delivery: { zoneId: 'z1', location: null },
      fulfillment: { type: 'DELIVERY' },
      // Item notes are typed text too (2026111020).
      lines: [{ lineId: 'a' }],
    };
    expect(rows[0]?.out).toEqual(expected);
    expect(rows[0]?.nested).toEqual({ order: expected });
    expect(rows[0]?.plain).toEqual({ type: 'LinesChanged', lines: [] });
  });

  it('only the owner or a manager may export or erase', async () => {
    const id = await customer();
    for (const response of [
      await app.inject({
        method: 'GET',
        url: `/v1/customers/${id}/privacy-export`,
        headers: staff.cashier.headers,
      }),
      await post(`/v1/customers/${id}/erase`, { reason: 'CUSTOMER_REQUEST' }),
    ])
      expect(response.statusCode).toBe(403);
  });

  it('exports the profile, orders with what was recorded on them, and caller-ID', async () => {
    const id = await customer('Export Person', '+18315550199');
    const o = await order(id);
    await db
      .insertInto('incoming_calls')
      .values({
        id: systemIdGen.next(),
        location_id: locationId,
        source: 'SIMULATOR',
        external_id: `call-${id}`,
        line_label: 'Line 1',
        occurred_at: clock.now(),
        received_at: clock.now(),
        caller: JSON.stringify({ kind: 'NUMBER', phone: '+18315550199' }),
        device_id: staff.deviceId,
        employee_id: null,
      })
      .execute();
    const response = await app.inject({
      method: 'GET',
      url: `/v1/customers/${id}/privacy-export`,
      headers: staff.owner.headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-disposition']).toContain(`customer-${id}.json`);
    const data = response.json<CustomerExport>();
    expect(data.customer.details.name).toBe('Export Person');
    expect(data.customer.details.addresses[0]?.instructions).toBe('Gate code 1234');
    expect(data.orders.map((x) => x.orderId)).toEqual([o.id]);
    expect(data.orders[0]?.recorded.note).toBe(NOTE);
    expect(JSON.stringify(data.orders[0]?.recorded.customer)).toContain('+18315550199');
    expect(data.callerId).toHaveLength(1);
    const audit = await db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'CUSTOMER_EXPORT')
      .where('target_id', '=', id)
      .execute();
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit[0]?.details)).not.toContain('Export Person');
  });

  it('refuses while an order is open, then erases: history redacted, money and lines kept', async () => {
    const id = await customer();
    const o = await order(id);
    let response = await post(
      `/v1/customers/${id}/erase`,
      { reason: 'CUSTOMER_REQUEST' },
      staff.owner.headers,
    );
    expect(response.statusCode).toBe(409);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('CUSTOMER_ORDERS_OPEN');
    // R-90: each open order comes with what names it (its number, or the time it is for).
    const open = response.json<{
      error: { details: { openOrders: { id: string; scheduledAt: string | null }[] } };
    }>().error.details.openOrders;
    expect(open.map((x) => [x.id, x.scheduledAt])).toEqual([[o.id, null]]);
    expect(await historyText(o.id)).toContain(PHONE);

    const cancelled = await cancel(o);
    const keyId = systemIdGen.next();
    await db
      .insertInto('integration_keys')
      .values({
        id: keyId,
        location_id: locationId,
        name: 'Synthetic AI agent',
        scope: 'ai-orders',
        key_prefix: 'cpk_synthe',
        key_hash: 'a'.repeat(64),
        created_at: clock.now(),
        revoked_at: null,
        last_used_at: null,
      })
      .execute();
    await db
      .insertInto('ai_order_requests')
      .values({
        order_id: o.id,
        location_id: locationId,
        key_id: keyId,
        external_order_id: `ext-${o.id}`,
        request_hash: 'b'.repeat(64),
        caller_name: 'Zebulon',
        caller_phone: PHONE,
        created_at: clock.now(),
      })
      .execute();
    const before = await db
      .selectFrom('orders')
      .select(['total_cents', 'subtotal_cents', 'fulfillment_status', 'payment_status'])
      .where('id', '=', o.id)
      .executeTakeFirstOrThrow();

    response = await post(
      `/v1/customers/${id}/erase`,
      { reason: 'CUSTOMER_REQUEST' },
      staff.manager.headers,
    );
    expect(response.statusCode).toBe(200);
    const result = response.json<CustomerErasure>();
    expect(result).toMatchObject({ customerId: id, ordersRedacted: 1, alreadyErased: false });

    const text = await historyText(o.id);
    for (const secret of [NAME, PHONE, STREET, NOTE, 'Gate code'])
      expect(text).not.toContain(secret);
    expect(text).toContain('Erased customer');
    const after = await db
      .selectFrom('orders')
      .select([
        'total_cents',
        'subtotal_cents',
        'fulfillment_status',
        'payment_status',
        'customer_id',
      ])
      .where('id', '=', o.id)
      .executeTakeFirstOrThrow();
    expect(after).toEqual({ ...before, customer_id: null });
    const read = await app.inject({
      method: 'GET',
      url: `/v1/orders/${o.id}`,
      headers: staff.owner.headers,
    });
    expect(read.statusCode).toBe(200);
    const snap = read.json<OrderSnapshot>();
    expect(snap.cart).toEqual(cancelled.cart);
    expect(snap.quote).toEqual(cancelled.quote);
    expect(snap.customer?.name).toBe('Erased customer');
    expect(snap.customer?.phone).toBeUndefined();
    expect(snap.fulfillment.note).toBeUndefined();

    expect(
      (
        await app.inject({
          method: 'GET',
          url: `/v1/customers/${id}`,
          headers: staff.owner.headers,
        })
      ).statusCode,
    ).toBe(404);
    const register = await db
      .selectFrom('privacy_erasures')
      .selectAll()
      .where('customer_id', '=', id)
      .execute();
    expect(register).toHaveLength(1);
    const audit = await db
      .selectFrom('audit_logs')
      .selectAll()
      .where('action', '=', 'CUSTOMER_ERASE')
      .where('target_id', '=', id)
      .execute();
    expect(JSON.stringify(audit)).not.toContain(NAME);
    const ai = await db
      .selectFrom('ai_order_requests')
      .select(['caller_name', 'caller_phone'])
      .where('order_id', '=', o.id)
      .execute();
    expect(ai).toEqual([{ caller_name: null, caller_phone: null }]);

    // Asking again is answered from the register.
    response = await post(
      `/v1/customers/${id}/erase`,
      { reason: 'CUSTOMER_REQUEST' },
      staff.owner.headers,
    );
    expect(response.statusCode).toBe(200);
    expect(response.json<CustomerErasure>().alreadyErased).toBe(true);
  });

  it('a late save cannot bring an erased customer back', async () => {
    const id = await customer('Late Save', '+18315550111');
    expect(
      (await post(`/v1/customers/${id}/erase`, { reason: 'OWNER_DECISION' }, staff.owner.headers))
        .statusCode,
    ).toBe(200);
    const response = await post('/v1/customers', {
      id,
      details: {
        name: 'Late Save',
        notes: '',
        flags: [],
        phones: [],
        addresses: [],
      },
    });
    expect(response.statusCode).toBe(409);
    expect(response.json<{ error: { code: string } }>().error.code).toBe('CUSTOMER_ERASED');
  });

  it('copies each erasure to the register file outside the database (ids only)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'privacy-register-'));
    const file = join(dir, 'privacy-erasures.jsonl');
    const withFile = buildApp({
      config: loadConfig({
        NODE_ENV: 'test',
        LOCATION_ID: 'privacy_api',
        PRIVACY_REGISTER_FILE: file,
      }),
      db,
      clock,
      outbox: { enabled: false },
    });
    try {
      await withFile.ready();
      const id = await customer('Register Person', '+18315550155');
      const response = await withFile.inject({
        method: 'POST',
        url: `/v1/customers/${id}/erase`,
        payload: { reason: 'CUSTOMER_REQUEST' },
        headers: { ...staff.owner.headers, 'idempotency-key': `privacy-file-${id}` },
      });
      expect(response.statusCode).toBe(200);
      const text = await readFile(file, 'utf8');
      expect(JSON.parse(text.trim())).toMatchObject({ locationId, customerId: id });
      expect(text).not.toContain('Register Person');
    } finally {
      await withFile.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('the retention sweep clears only old caller records, never orders', async () => {
    const call = (id: string, receivedAt: Date) =>
      db
        .insertInto('incoming_calls')
        .values({
          id,
          location_id: locationId,
          source: 'SIMULATOR',
          external_id: `sweep-${id}`,
          line_label: 'Line 1',
          occurred_at: receivedAt,
          received_at: receivedAt,
          caller: JSON.stringify({ kind: 'NUMBER', phone: '+18315550166' }),
          device_id: staff.deviceId,
          employee_id: null,
        })
        .execute();
    const now = clock.now();
    const old = systemIdGen.next(),
      recent = systemIdGen.next();
    await call(old, new Date(now.getTime() - 91 * 86_400_000));
    await call(recent, new Date(now.getTime() - 89 * 86_400_000));
    const ordersBefore = await db.selectFrom('orders').select(db.fn.countAll().as('n')).execute();
    const result = await privacySweep(db, { now, callerRetentionDays: 90 });
    expect(result.callerIdDeleted).toBeGreaterThanOrEqual(1);
    const left = await db
      .selectFrom('incoming_calls')
      .select('id')
      .where('id', 'in', [old, recent])
      .execute();
    expect(left.map((r) => r.id)).toEqual([recent]);
    expect(await db.selectFrom('orders').select(db.fn.countAll().as('n')).execute()).toEqual(
      ordersBefore,
    );
    await expect(privacySweep(db, { now, callerRetentionDays: 0 })).rejects.toThrow();
  });

  it('history still refuses every other change, even with the redaction flag on', async () => {
    const id = await customer('Guard Person', '+18315550122');
    const o = await order(id);
    const attempts = [
      sql`UPDATE order_revisions SET snapshot = jsonb_set(snapshot, '{quote,totalCents}', '1') WHERE order_id = ${o.id}`,
      sql`UPDATE order_revisions SET device_id = 'x', snapshot = privacy_redact_order_json(snapshot) WHERE order_id = ${o.id}`,
      sql`DELETE FROM order_events WHERE order_id = ${o.id}`,
      sql`UPDATE order_events SET payload = '{}'::jsonb WHERE order_id = ${o.id}`,
    ];
    for (const attempt of attempts) {
      await expect(
        db.transaction().execute(async (trx) => {
          await sql`SELECT set_config('cassidys.privacy_redaction', 'on', true)`.execute(trx);
          await attempt.execute(trx);
        }),
      ).rejects.toThrow(/append-only/);
    }
    // The redacted form itself, without the flag: refused too.
    await expect(
      sql`UPDATE order_revisions SET snapshot = privacy_redact_order_json(snapshot) WHERE order_id = ${o.id}`.execute(
        db,
      ),
    ).rejects.toThrow(/append-only/);
    expect(await historyText(o.id)).toContain('Guard Person');
  });

  it('after a restore, recorded erasures are applied again', async () => {
    // A dump from before the erasure brings the customer back; the register says erase them.
    const id = await customer('Restored Person', '+18315550133');
    const o = await order(id);
    await cancel(o);
    await db
      .insertInto('privacy_erasures')
      .values({
        id: systemIdGen.next(),
        location_id: locationId,
        customer_id: id,
        reason: 'CUSTOMER_REQUEST',
        orders_redacted: 1,
        device_id: staff.deviceId,
        employee_id: staff.owner.employeeId,
        erased_at: clock.now(),
      })
      .execute();
    const store = new PrivacyStore(db, clock, systemIdGen);
    await store.reapply(locationId);
    expect(await historyText(o.id)).not.toContain('Restored Person');
    expect(await new CustomerStore(db, clock, systemIdGen).get(locationId, id)).toBeUndefined();
    // And a register entry kept only outside the database (the file copy).
    const other = await customer('Outside Register', '+18315550144');
    await store.reapply(locationId, [{ customerId: other, reason: 'OWNER_DECISION' }]);
    expect(await new CustomerStore(db, clock, systemIdGen).get(locationId, other)).toBeUndefined();
    // The file-only erasure is in the database register now, so a late save is refused too.
    const registered = await db
      .selectFrom('privacy_erasures')
      .select('reason')
      .where('customer_id', '=', other)
      .execute();
    expect(registered).toEqual([{ reason: 'OWNER_DECISION' }]);
  });

  it('an order that changed customer: only the erased customer is redacted, and only once it is closed', async () => {
    // Review finding: a draft chose A, then the cashier switched to B.
    const a = await customer('Anna Switched', '+18315550171');
    const b = await customer('Bert Kept', '+18315550172');
    const o = await order(a);
    const bPhone = (await new CustomerStore(db, clock, systemIdGen).get(locationId, b))?.details
      .phones[0]?.id;
    const switched = await post(`/v1/orders/${o.id}/revise`, {
      expectedRevision: o.revision,
      events: [
        {
          type: 'CustomerSelected',
          selection: { customerId: b, customerVersion: 1, phoneId: bPhone },
        },
      ],
    });
    expect(switched.statusCode).toBe(200);
    const live = switched.json<OrderSnapshot>();
    // Still open: A appears on it, so A cannot be erased yet.
    const refused = await post(
      `/v1/customers/${a}/erase`,
      { reason: 'CUSTOMER_REQUEST' },
      staff.owner.headers,
    );
    expect(refused.statusCode).toBe(409);
    // A's export shows what was recorded for A, not B's details.
    const exported = await app.inject({
      method: 'GET',
      url: `/v1/customers/${a}/privacy-export`,
      headers: staff.owner.headers,
    });
    expect(JSON.stringify(exported.json<CustomerExport>().orders)).not.toContain('Bert Kept');
    expect(JSON.stringify(exported.json<CustomerExport>().orders)).toContain('Anna Switched');
    await cancel(live);
    const erased = await post(
      `/v1/customers/${a}/erase`,
      { reason: 'CUSTOMER_REQUEST' },
      staff.owner.headers,
    );
    expect(erased.statusCode).toBe(200);
    const text = await historyText(o.id);
    expect(text).not.toContain('Anna Switched');
    expect(text).toContain('Bert Kept');
    expect(text).toContain('+18315550172');
    const row = await db
      .selectFrom('orders')
      .select('customer_id')
      .where('id', '=', o.id)
      .executeTakeFirstOrThrow();
    expect(row.customer_id).toBe(b);
  });

  it('an AI order from their number with no customer on it is erased with them', async () => {
    const id = await customer('Phone Only', '+18315550181');
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP', note: 'AI phone order for Phone' },
      cart: {
        lines: [
          { lineId: 'a', itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
        ],
        couponCodes: [],
      },
    });
    const o = await cancel(created.json<OrderSnapshot>());
    const keyId = systemIdGen.next();
    await db
      .insertInto('integration_keys')
      .values({
        id: keyId,
        location_id: locationId,
        name: 'Synthetic AI agent 2',
        scope: 'ai-orders',
        key_prefix: 'cpk_synth2',
        key_hash: 'c'.repeat(64),
        created_at: clock.now(),
        revoked_at: null,
        last_used_at: null,
      })
      .execute();
    await db
      .insertInto('ai_order_requests')
      .values({
        order_id: o.id,
        location_id: locationId,
        key_id: keyId,
        external_order_id: `ext-${o.id}`,
        request_hash: 'd'.repeat(64),
        caller_name: 'Phone',
        caller_phone: '+18315550181',
        created_at: clock.now(),
      })
      .execute();
    expect(
      (await post(`/v1/customers/${id}/erase`, { reason: 'CUSTOMER_REQUEST' }, staff.owner.headers))
        .statusCode,
    ).toBe(200);
    expect(await historyText(o.id)).not.toContain('AI phone order for Phone');
    const ai = await db
      .selectFrom('ai_order_requests')
      .select(['caller_name', 'caller_phone'])
      .where('order_id', '=', o.id)
      .execute();
    expect(ai).toEqual([{ caller_name: null, caller_phone: null }]);
  });

  // N-9 (review B2): the cache key has no unit now. Erasure removes the street row, the row a
  // hub before N-9 stored with the unit, and nothing else.
  it('erasing a customer with a flat removes its map lookups under the new and the old key', async () => {
    const id = systemIdGen.next();
    const flat = {
      line1: '88 Synthetic Flats Road',
      line2: 'Apt 4',
      city: 'Watsonville',
      region: 'CA',
      postalCode: '95076',
      country: 'US',
    };
    await new CustomerStore(db, clock, systemIdGen).save({
      id,
      locationId,
      expectedVersion: 0,
      key: `fixture-${id}`,
      actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
      details: {
        name: 'Flat Person',
        notes: '',
        flags: [],
        phones: [{ id: systemIdGen.next(), label: 'Cell', number: '+18315550193', primary: true }],
        addresses: [
          { id: systemIdGen.next(), label: 'Home', ...flat, instructions: '', primary: true },
        ],
      },
    });
    const cache = new PgGeocodeCache(db, locationId);
    const record = {
      provider: 'synthetic',
      storage: 'PERMANENT_ALLOWED' as const,
      lookedUpAt: clock.now().toISOString(),
      freshUntil: new Date(clock.now().getTime() + 86_400_000).toISOString(),
      result: {
        kind: 'MATCH' as const,
        coordinates: { latitude: 36.91, longitude: -121.75 },
        precision: 'ROOFTOP' as const,
      },
    };
    // Written out by hand: the key a hub before N-9 used, with the unit in second place.
    const oldKey = JSON.stringify([
      '88 synthetic flats road',
      'apt 4',
      'watsonville',
      'ca',
      '95076',
      'us',
    ]);
    const otherStreet = addressCacheKey({ ...flat, line1: '90 Synthetic Flats Road' });
    await cache.put(addressCacheKey(flat), record);
    await cache.put(oldKey, record);
    await cache.put(otherStreet, record);
    expect(addressCacheKey(flat)).not.toBe(oldKey);
    expect(await cache.get(addressCacheKey({ ...flat, line2: 'Apt 9' }))).toBeDefined();
    const erased = await post(
      `/v1/customers/${id}/erase`,
      { reason: 'CUSTOMER_REQUEST' },
      staff.owner.headers,
    );
    expect(erased.statusCode).toBe(200);
    expect(await cache.get(addressCacheKey(flat))).toBeUndefined();
    expect(await cache.get(oldKey)).toBeUndefined();
    expect(await cache.get(otherStreet)).toBeDefined();
  });

  it('the sweep keeps a stale map lookup for an address a customer still has', async () => {
    const id = await customer('Map Person', '+18315550191');
    const stored = (await new CustomerStore(db, clock, systemIdGen).get(locationId, id))?.details
      .addresses[0];
    if (stored === undefined) throw new Error('fixture address missing');
    const { line1, line2, city, region, postalCode, country } = stored;
    const address = { line1, line2, city, region, postalCode, country };
    const cache = new PgGeocodeCache(db, locationId);
    const day = 86_400_000;
    const record = {
      provider: 'synthetic',
      storage: 'PERMANENT_ALLOWED' as const,
      lookedUpAt: new Date(clock.now().getTime() - 400 * day).toISOString(),
      freshUntil: new Date(clock.now().getTime() - 399 * day).toISOString(),
      result: {
        kind: 'MATCH' as const,
        coordinates: { latitude: 36.91, longitude: -121.75 },
        precision: 'ROOFTOP' as const,
      },
    };
    await cache.put(addressCacheKey(address), record);
    await cache.put(addressCacheKey({ ...address, line1: '1 Nobody Lives Here' }), record);
    await privacySweep(db, { now: clock.now(), callerRetentionDays: 90 });
    expect(await cache.get(addressCacheKey(address))).toBeDefined();
    expect(
      await cache.get(addressCacheKey({ ...address, line1: '1 Nobody Lives Here' })),
    ).toBeUndefined();
  });

  it('ADR-0019: the export carries the credit entries; erasure removes them and the stored answers', async () => {
    const id = await customer('Credit Person', '+18315550133');
    const url = `/v1/customers/${id}/credits`;
    const body = { cents: 1500, reason: 'Burnt pizza for Credit Person' };
    const ask = await post(url, body);
    expect(ask.statusCode).toBe(403);
    const { challenge } = ask.json<{ error: { details: { challenge: string } } }>().error.details;
    const approval = await app.inject({
      method: 'POST',
      url: '/v1/auth/override',
      headers: staff.cashier.headers,
      payload: { pin: PINS.manager, permission: 'CUSTOMER_CREDIT', reason: 'Credit', challenge },
    });
    const { overrideId } = approval.json<{ overrideId: string }>();
    const given = await post(url, { ...body, overrideId });
    expect(given.statusCode).toBe(201);
    const { entryId } = given.json<{ entryId: string }>();
    // The stored safe-retry answer holds only the entry and the balance; its scope names the
    // customer, which is what erasure finds it by.
    const stored = await sql<{ scope: string; body: string }>`
      SELECT scope, response_body::text AS body FROM idempotency_keys
      WHERE response_body::text LIKE ${`%${entryId}%`}`.execute(db);
    expect(stored.rows).toHaveLength(1);
    expect(stored.rows[0]?.body).not.toContain(id);
    expect(stored.rows[0]?.scope).toContain(id);

    const exported = await app.inject({
      method: 'GET',
      url: `/v1/customers/${id}/privacy-export`,
      headers: staff.owner.headers,
    });
    const data = exported.json<CustomerExport>();
    expect(data.customerCredits).toEqual({
      balanceCents: 1500,
      entries: [
        {
          id: entryId,
          kind: 'GRANT',
          cents: 1500,
          orderId: null,
          orderNumber: null,
          reason: 'Burnt pizza for Credit Person',
          employeeId: staff.cashier.employeeId,
          approvedByEmployeeId: staff.manager.employeeId,
          at: clock.nowIso(),
        },
      ],
    });
    const erased = await post(
      `/v1/customers/${id}/erase`,
      { reason: 'CUSTOMER_REQUEST' },
      staff.owner.headers,
    );
    expect(erased.statusCode).toBe(200);
    expect(
      await db
        .selectFrom('customer_credit_entries')
        .select('id')
        .where('customer_id', '=', id)
        .execute(),
    ).toEqual([]);
    const left = await sql<{ n: string | number }>`
      SELECT count(*) AS n FROM idempotency_keys
      WHERE scope LIKE ${`%${id}%`} OR response_body::text LIKE ${`%${entryId}%`}`.execute(db);
    expect(Number(left.rows[0]?.n)).toBe(0);
    const read = await app.inject({ method: 'GET', url, headers: staff.cashier.headers });
    expect(read.statusCode).toBe(404);
    // The audit rows stay, without the reason or the name.
    const audit = await db
      .selectFrom('audit_logs')
      .select('details')
      .where('target_id', '=', id)
      .where('action', '=', 'CUSTOMER_CREDIT_GRANTED')
      .execute();
    expect(audit).toHaveLength(1);
    expect(JSON.stringify(audit)).not.toMatch(/Burnt|Credit Person/);
  });
});
