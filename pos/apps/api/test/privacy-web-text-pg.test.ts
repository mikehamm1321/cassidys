import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { CustomerExportSchema, type OrderSnapshot } from '@cassidys/contracts';
import {
  createDb,
  CustomerMessageStore,
  CustomerStore,
  MenuStore,
  privacySweep,
  resetAndMigrate,
  sql,
  type Db,
} from '@cassidys/database';
import { systemIdGen } from '@cassidys/domain';
import {
  ensureTestDatabase,
  fakeClock,
  placeholderMenuInput,
  testDatabaseBaseUrl,
} from '@cassidys/testing';
import { buildApp } from '../src/app';
import { loadConfig } from '../src/config';
import { seedStaff, type StaffFixture } from './helpers/staff';

/**
 * Privacy of what a web or AI customer typed (2026111020): the name and note in the order note
 * and every item note leave with the caller's details, by the retention sweep or by erasure;
 * the export shows call transcripts and order texts exactly as erasure reaches them.
 */
const base = testDatabaseBaseUrl();
describe.skipIf(!base)('privacy: typed text on web and AI orders', () => {
  let db: Db, app: FastifyInstance, staff: StaffFixture;
  const clock = fakeClock('2026-11-11T20:00:00.000Z');
  const locationId = systemIdGen.next();
  const DAY = 86_400_000;
  const SHOP_WORDS = 'WEB ORDER · NOT PAID: pays at pickup · quoted $12.34';
  let key = 0;
  const post = (url: string, payload: object, headers = staff.cashier.headers) =>
    app.inject({
      method: 'POST',
      url,
      payload,
      headers: { ...headers, 'idempotency-key': `typed-${++key}` },
    });

  /** A web-shaped order: the typed name and note in the order note, one typed item note. */
  const webOrder = async (name: string, typed: string, itemNote: string, close = true) => {
    const response = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP', note: `${SHOP_WORDS} · for ${name} · note: ${typed}` },
      cart: {
        lines: [
          {
            lineId: 'a',
            itemId: 'pizza_cheese',
            variantId: 'large',
            quantity: 1,
            modifiers: [],
            note: itemNote,
          },
        ],
        couponCodes: [],
      },
    });
    expect(response.statusCode).toBe(201);
    let o = response.json<OrderSnapshot>();
    if (close) {
      const cancelled = await post(`/v1/orders/${o.id}/cancel`, {
        expectedRevision: o.revision,
        reason: 'Synthetic',
      });
      expect(cancelled.statusCode).toBe(200);
      o = cancelled.json<OrderSnapshot>();
    }
    await kitchenCopies(o, `${name} ${typed}`, itemNote);
    return o;
  };

  /** What the kitchen side keeps of an order: ticket items, a production event, a printed job. */
  const kitchenCopies = async (o: OrderSnapshot, noteText: string, itemNote: string) => {
    const printer = systemIdGen.next(),
      station = systemIdGen.next(),
      ticket = systemIdGen.next();
    await sql`INSERT INTO printers (id, location_id, name, profile, transport, host)
      VALUES (${printer}, ${locationId}, 'P', 'escpos', 'TCP', '127.0.0.1')`.execute(db);
    await sql`INSERT INTO kitchen_stations (id, location_id, name, primary_printer_id)
      VALUES (${station}, ${locationId}, ${`S ${station}`}, ${printer})`.execute(db);
    await sql`INSERT INTO production_tickets (id, location_id, order_id, order_revision, station_id, kind, status)
      VALUES (${ticket}, ${locationId}, ${o.id}, ${o.revision}, ${station}, 'ORIGINAL', 'DONE')`.execute(
      db,
    );
    const kitchen = { name: 'Cheese', modifiers: [], note: itemNote };
    await sql`INSERT INTO production_items (ticket_id, line_id, position, quantity, kitchen)
      VALUES (${ticket}, 'a', 0, 1, ${JSON.stringify(kitchen)}::jsonb)`.execute(db);
    const payload = {
      order: {
        displayNumber: 1,
        fulfillment: o.fulfillment,
        lines: [{ lineId: 'a', quantity: 1, kitchen }],
      },
      previousTicketId: null,
    };
    await sql`INSERT INTO production_events (id, location_id, ticket_id, seq, type, payload, idempotency_key, device_id)
      VALUES (${systemIdGen.next()}, ${locationId}, ${ticket}, 1, 'FIRED',
        ${JSON.stringify(payload)}::jsonb, ${`k-${ticket}`}, ${staff.deviceId})`.execute(db);
    const document = { version: 1, columns: 32, lines: [{ text: noteText }, { text: itemNote }] };
    await sql`INSERT INTO print_jobs (id, location_id, printer_id, ticket_id, job_key, document, status)
      VALUES (${systemIdGen.next()}, ${locationId}, ${printer}, ${ticket}, ${`j-${ticket}`},
        ${JSON.stringify(document)}::jsonb, 'SENT')`.execute(db);
  };

  const caller = async (orderId: string, name: string, phone: string, createdAt: Date) => {
    await db
      .insertInto('ai_order_requests')
      .values({
        order_id: orderId,
        location_id: locationId,
        key_id: null,
        external_order_id: orderId,
        request_hash: 'e'.repeat(64),
        caller_name: name,
        caller_phone: phone,
        caller_address: JSON.stringify({ line1: '9 Typed Lane' }),
        created_at: createdAt,
      })
      .execute();
    await sql`INSERT INTO ai_transcripts (order_id, location_id, lines, content_hash, removed, stored_at, delete_after)
      VALUES (${orderId}, ${locationId},
        ${JSON.stringify([{ speaker: 'CALLER', text: `This is ${name}` }])}::jsonb,
        ${'f'.repeat(64)}, '{"CARD":0,"PHONE":0,"EMAIL":0,"ADDRESS":0,"NUMBER":0}'::jsonb,
        ${createdAt}, ${new Date(createdAt.getTime() + 30 * DAY)})`.execute(db);
  };

  /** Every stored copy of the order's text: history, kitchen and printed tickets, lines. */
  const everything = async (orderId: string) => {
    const rows = await sql<{ t: string }>`
      SELECT snapshot::text AS t FROM order_revisions WHERE order_id = ${orderId}
      UNION ALL SELECT payload::text FROM order_events WHERE order_id = ${orderId}
      UNION ALL SELECT e.payload::text FROM production_events e
        JOIN production_tickets t ON t.id = e.ticket_id WHERE t.order_id = ${orderId}
      UNION ALL SELECT i.kitchen::text FROM production_items i
        JOIN production_tickets t ON t.id = i.ticket_id WHERE t.order_id = ${orderId}
      UNION ALL SELECT j.document::text FROM print_jobs j
        JOIN production_tickets t ON t.id = j.ticket_id WHERE t.order_id = ${orderId}
      UNION ALL SELECT concat(note, ' ', kitchen::text) FROM order_lines WHERE order_id = ${orderId}`.execute(
      db,
    );
    return rows.rows.map((r) => r.t).join('\n');
  };

  beforeAll(async () => {
    db = createDb({
      connectionString: await ensureTestDatabase(base ?? '', 'cassidys_test_api_privacy_typed'),
    });
    await resetAndMigrate(db);
    await db
      .insertInto('locations')
      .values({
        id: locationId,
        slug: 'privacy_typed',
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
      config: loadConfig({ NODE_ENV: 'test', LOCATION_ID: 'privacy_typed' }),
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

  it('the sweep removes what the customer typed, keeps the shop words, leaves other orders', async () => {
    const old = new Date(clock.now().getTime() - 91 * DAY);
    const web = await webOrder('Dana Typedname', 'ring the bell twice', 'Dana says extra crispy');
    await caller(web.id, 'Dana Typedname', '+18315550161', old);
    // Still open: nothing of it is swept yet, its caller included.
    const open = await webOrder('Olive Openorder', 'leave at door', 'Olive wants it cut', false);
    await caller(open.id, 'Olive Openorder', '+18315550162', old);
    // A counter order nobody typed online.
    const counter = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP', note: 'Counter note stays' },
      cart: {
        lines: [
          {
            lineId: 'a',
            itemId: 'pizza_cheese',
            variantId: 'large',
            quantity: 1,
            modifiers: [],
            note: 'Counter item note stays',
          },
        ],
        couponCodes: [],
      },
    });
    const counterOrder = counter.json<OrderSnapshot>();
    const counterBefore = await everything(counterOrder.id);
    const totalsBefore = await db
      .selectFrom('orders')
      .select(['id', 'total_cents', 'fulfillment_status', 'payment_status'])
      .orderBy('id')
      .execute();

    const result = await privacySweep(db, { now: clock.now(), callerRetentionDays: 90 });
    expect(result.aiCallersCleared).toBe(1);

    const text = await everything(web.id);
    for (const typed of ['Dana', 'ring the bell', 'extra crispy'])
      expect(text).not.toContain(typed);
    expect(text).toContain(SHOP_WORDS);
    const read = await app.inject({
      method: 'GET',
      url: `/v1/orders/${web.id}`,
      headers: staff.owner.headers,
    });
    const snap = read.json<OrderSnapshot>();
    expect(snap.fulfillment.note).toBe(SHOP_WORDS);
    expect(snap.cart.lines[0]?.note).toBeUndefined();
    expect(snap.quote).toMatchObject({ ok: true });
    const row = await db
      .selectFrom('ai_order_requests')
      .select(['caller_name', 'caller_phone', 'caller_address'])
      .where('order_id', '=', web.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ caller_name: null, caller_phone: null, caller_address: null });
    const transcripts = await sql<{ order_id: string }>`
      SELECT order_id FROM ai_transcripts WHERE order_id IN (${web.id}, ${open.id})`.execute(db);
    expect(transcripts.rows.map((r) => r.order_id)).toEqual([open.id]);

    expect(await everything(open.id)).toContain('Olive wants it cut');
    expect(
      (
        await db
          .selectFrom('ai_order_requests')
          .select('caller_name')
          .where('order_id', '=', open.id)
          .executeTakeFirstOrThrow()
      ).caller_name,
    ).toBe('Olive Openorder');
    expect(await everything(counterOrder.id)).toBe(counterBefore);
    expect(
      await db
        .selectFrom('orders')
        .select(['id', 'total_cents', 'fulfillment_status', 'payment_status'])
        .orderBy('id')
        .execute(),
    ).toEqual(totalsBefore);

    // A second run changes nothing (and the shop's words are not cut again).
    expect(
      (await privacySweep(db, { now: clock.now(), callerRetentionDays: 90 })).aiCallersCleared,
    ).toBe(0);
    expect(await everything(web.id)).toBe(text);
  });

  it('the sweep leaves a disputed order and its caller for a later run, even when cancelled', async () => {
    const old = new Date(clock.now().getTime() - 91 * DAY);
    const disputed = await webOrder('Dora Disputed', 'side door', 'Dora wants ranch');
    await caller(disputed.id, 'Dora Disputed', '+18315550166', old);
    await sql`UPDATE orders SET payment_status = 'DISPUTED' WHERE id = ${disputed.id}`.execute(db);

    await privacySweep(db, { now: clock.now(), callerRetentionDays: 90 });

    const row = await db
      .selectFrom('ai_order_requests')
      .select(['caller_name', 'caller_phone'])
      .where('order_id', '=', disputed.id)
      .executeTakeFirstOrThrow();
    expect(row).toEqual({ caller_name: 'Dora Disputed', caller_phone: '+18315550166' });
    expect(await everything(disputed.id)).toContain('Dora wants ranch');
  });

  it('the export lists a transcript from their number on an order carrying another customer', async () => {
    const phone = '+18315550167';
    const store = new CustomerStore(db, clock, systemIdGen);
    const details = (name: string, number: string) => ({
      name,
      notes: '',
      flags: [],
      phones: [{ id: systemIdGen.next(), label: 'Cell', number, primary: true }],
      addresses: [],
    });
    const caller1 = systemIdGen.next(),
      other = systemIdGen.next();
    for (const [id, d] of [
      [caller1, details('Cal Caller', phone)],
      [other, details('Otto Other', '+18315550168')],
    ] as const)
      await store.save({
        id,
        locationId,
        expectedVersion: 0,
        key: `fixture-${id}`,
        actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
        details: d,
      });
    // The call came from Cal's number, but staff put Otto's account on the order.
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [], couponCodes: [] },
    });
    const o = created.json<OrderSnapshot>();
    const phoneId = (await store.get(locationId, other))?.details.phones[0]?.id;
    const linked = await post(`/v1/orders/${o.id}/revise`, {
      expectedRevision: o.revision,
      events: [
        {
          type: 'CustomerSelected',
          selection: { customerId: other, customerVersion: 1, phoneId },
        },
      ],
    });
    expect(linked.statusCode).toBe(200);
    await caller(o.id, 'Cal Caller', phone, clock.now());

    const exported = await app.inject({
      method: 'GET',
      url: `/v1/customers/${caller1}/privacy-export`,
      headers: staff.owner.headers,
    });
    expect(exported.statusCode).toBe(200);
    // Erasure clears every AI caller with their number (and the transcript with it), so the
    // export must show the same transcript.
    expect(CustomerExportSchema.parse(exported.json()).aiTranscripts).toEqual([
      expect.objectContaining({
        orderId: o.id,
        lines: [{ speaker: 'CALLER', text: 'This is Cal Caller' }],
      }),
    ]);
  });

  it('erasure by a matching phone removes the typed text too; the export shows the transcript', async () => {
    const phone = '+18315550163';
    const customerId = systemIdGen.next();
    await new CustomerStore(db, clock, systemIdGen).save({
      id: customerId,
      locationId,
      expectedVersion: 0,
      key: `fixture-${customerId}`,
      actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
      details: {
        name: 'Erin Erasable',
        notes: '',
        flags: [],
        phones: [{ id: systemIdGen.next(), label: 'Cell', number: phone, primary: true }],
        addresses: [],
      },
    });
    const web = await webOrder('Erin Erasable', 'knock loudly', 'Erin hates olives');
    await caller(web.id, 'Erin Erasable', phone, clock.now());

    const exported = await app.inject({
      method: 'GET',
      url: `/v1/customers/${customerId}/privacy-export`,
      headers: staff.owner.headers,
    });
    expect(exported.statusCode).toBe(200);
    const data = CustomerExportSchema.parse(exported.json());
    expect(data.aiTranscripts).toEqual([
      expect.objectContaining({
        orderId: web.id,
        lines: [{ speaker: 'CALLER', text: 'This is Erin Erasable' }],
      }),
    ]);
    expect(data.aiCalls[0]?.callerAddress).toEqual({ line1: '9 Typed Lane' });
    expect(data.orders[0]?.recorded.itemNotes).toEqual([
      { lineId: 'a', note: 'Erin hates olives' },
    ]);

    const erased = await post(
      `/v1/customers/${customerId}/erase`,
      { reason: 'CUSTOMER_REQUEST' },
      staff.owner.headers,
    );
    expect(erased.statusCode).toBe(200);
    const text = await everything(web.id);
    for (const typed of ['Erin', 'knock loudly', 'hates olives']) expect(text).not.toContain(typed);
    const left = await sql<{ n: string }>`
      SELECT count(*)::text AS n FROM ai_transcripts WHERE order_id = ${web.id}`.execute(db);
    expect(left.rows[0]?.n).toBe('0');
  });

  it('the export lists order texts on the customer’s own orders, as erasure clears them', async () => {
    const phone = '+18315550164';
    const customerId = systemIdGen.next();
    const store = new CustomerStore(db, clock, systemIdGen);
    await store.save({
      id: customerId,
      locationId,
      expectedVersion: 0,
      key: `fixture-${customerId}`,
      actor: { deviceId: staff.deviceId, employeeId: staff.owner.employeeId },
      details: {
        name: 'Tex Texted',
        notes: '',
        flags: [],
        phones: [{ id: systemIdGen.next(), label: 'Cell', number: phone, primary: true }],
        addresses: [],
      },
    });
    const created = await post('/v1/orders', {
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [], couponCodes: [] },
    });
    const o = created.json<OrderSnapshot>();
    const phoneId = (await store.get(locationId, customerId))?.details.phones[0]?.id;
    const linked = await post(`/v1/orders/${o.id}/revise`, {
      expectedRevision: o.revision,
      events: [
        { type: 'CustomerSelected', selection: { customerId, customerVersion: 1, phoneId } },
      ],
    });
    expect(linked.statusCode).toBe(200);
    // Texted to another number (the one the customer typed online that day).
    await CustomerMessageStore.insert(db, {
      id: systemIdGen.next(),
      locationId,
      orderId: o.id,
      kind: 'ACCEPTED_PICKUP',
      phone: '+18315550165',
      body: "Cassidy's Pizza: your order is in.",
      now: clock.now(),
    });
    const exported = await app.inject({
      method: 'GET',
      url: `/v1/customers/${customerId}/privacy-export`,
      headers: staff.owner.headers,
    });
    const data = CustomerExportSchema.parse(exported.json());
    expect(data.customerMessages?.map((m) => [m.orderId, m.phone])).toEqual([
      [o.id, '+18315550165'],
    ]);
  });
});
