import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { OrderEditEvent, OrderSnapshot } from '@cassidys/contracts';
import { OrderEventError, applyOrderEvents, initialOrderState } from '@cassidys/domain';
import { memoryOutbox, createDrainer } from '../../src/outbox';
import type { OutboxStore } from '../../src/outbox/types';
import { createOrderClient, deliver, localFromSnapshot } from '../../src/sync';
import { DOWN, FakeHub, ORDER_ID, draftSnapshot, envelope } from '../fake-hub';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const snapshotAt = (revision: number) =>
  draftSnapshot({ type: 'PICKUP' }, revision) as unknown as OrderSnapshot;
const addBreadsticks = (lineId: string): OrderEditEvent => ({
  type: 'LineAdded',
  line: { lineId, itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] },
});
const REVISE = `/v1/orders/${ORDER_ID}/revise`;

let hub: FakeHub;
let store: OutboxStore;
beforeEach(() => {
  hub = new FakeHub();
  store = memoryOutbox();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

describe('order client (M3-T13): hub first, queue when it is away', () => {
  it('keeps an offline pickup change through a later note edit and ordered drain', async () => {
    hub.on('POST', REVISE, DOWN).install();
    const initial = {
      ...snapshotAt(1),
      fulfillment: { type: 'DELIVERY' as const, deliveryZoneId: 'zone_a' },
    };
    const client = createOrderClient(store);
    const pickup = await client.apply(localFromSnapshot(initial), [
      { type: 'FulfillmentSet', fulfillment: { type: 'PICKUP' } },
    ]);
    expect(pickup.kind).toBe('queued');
    expect(pickup.order.fulfillment).toEqual({ type: 'PICKUP' });
    const noted = await client.apply(pickup.order, [
      {
        type: 'FulfillmentSet',
        fulfillment: { ...pickup.order.fulfillment, note: 'Pickup at side counter' },
      },
    ]);
    expect(noted.order.queued).toBe(2);
    const entries = await store.list();
    let snapshot = initial as OrderSnapshot;
    hub.on('POST', REVISE, (call) => {
      const body = call.body as { events: OrderEditEvent[]; expectedRevision: number };
      expect(body.expectedRevision).toBe(snapshot.revision);
      const state = applyOrderEvents(
        initialOrderState({
          type: 'OrderDrafted',
          channel: snapshot.channel,
          fulfillment: snapshot.fulfillment,
          cart: snapshot.cart,
        }),
        body.events,
      );
      snapshot = { ...snapshot, fulfillment: state.fulfillment, revision: snapshot.revision + 1 };
      return { status: 200, body: snapshot };
    });
    expect((await createDrainer(store, deliver)()).sent).toHaveLength(2);
    expect(snapshot.fulfillment).toEqual({ type: 'PICKUP', note: 'Pickup at side counter' });
    expect(
      hub
        .callsTo('POST', REVISE)
        .slice(-2)
        .map((call) => call.headers['idempotency-key']),
    ).toEqual(entries.map((entry) => entry.idempotencyKey));
    expect(await store.count()).toBe(0);
  });
  // Q-94: the hub is away, so the cashier types who the order is for.
  it('queues a typed customer with the order: shown as typed, nothing invented, cleared by the hub`s answer', async () => {
    hub.on('POST', REVISE, DOWN).install();
    const original = localFromSnapshot(snapshotAt(1));
    const event: OrderEditEvent = {
      type: 'CustomerTyped',
      name: 'Riley Example',
      phone: '(831) 555-0177',
    };
    const result = await createOrderClient(store).apply(original, [event]);
    expect(result.kind).toBe('queued');
    expect(result.order.customerSelectionPending).toBe(true);
    expect(result.order.typedCustomer).toEqual({ name: 'Riley Example', phone: '(831) 555-0177' });
    // No customer file, id or version is made up on the terminal.
    expect(result.order.snapshot?.customer).toBeUndefined();
    expect(result.order.cart).toEqual(original.cart);
    expect((await store.list())[0]?.body).toMatchObject({ expectedRevision: 1, events: [event] });
    // A customer chosen after all (the hub came back for a moment) replaces the typed one.
    const chosen = await createOrderClient(store).apply(result.order, [
      {
        type: 'CustomerSelected',
        selection: { customerId: '11111111-1111-4111-8111-111111111111', customerVersion: 2 },
      },
    ]);
    expect(chosen.order.customerSelectionPending).toBe(true);
    expect(chosen.order.typedCustomer).toBeUndefined();
    const answered = localFromSnapshot(snapshotAt(2), result.order);
    expect(answered.typedCustomer).toBeUndefined();
    expect(answered.customerSelectionPending).toBeUndefined();
  });
  it('queues customer selection without inventing profile data and clears pending state only on hub confirmation', async () => {
    hub.on('POST', REVISE, DOWN).install();
    const original = localFromSnapshot(snapshotAt(1));
    const event: OrderEditEvent = {
      type: 'CustomerSelected',
      selection: { customerId: '11111111-1111-4111-8111-111111111111', customerVersion: 2 },
    };
    const result = await createOrderClient(store).apply(original, [event]);
    expect(result.kind).toBe('queued');
    expect(result.order.customerSelectionPending).toBe(true);
    expect(result.order.cart).toEqual(original.cart);
    expect(result.order.snapshot?.customer).toBeUndefined();
    expect((await store.list())[0]?.body).toMatchObject({ expectedRevision: 1, events: [event] });
    expect(localFromSnapshot(snapshotAt(2), result.order).customerSelectionPending).toBeUndefined();
  });
  // Owner's note 9: Deliver here goes to the hub as it is, with an Idempotency-Key; the hub
  // judges it against its own delivery check, so the terminal does not fold it.
  it('sends a staff delivery confirmation with an Idempotency-Key and queues it when the hub is away', async () => {
    hub.on('POST', REVISE, DOWN).install();
    const original = localFromSnapshot(snapshotAt(1));
    const event: OrderEditEvent = { type: 'DeliveryAreaConfirmed', reason: 'LOCATION_UNRESOLVED' };
    const result = await createOrderClient(store).apply(original, [event]);
    expect(result.kind).toBe('queued');
    expect(result.order.cart).toEqual(original.cart);
    const [entry] = await store.list();
    expect(entry?.body).toEqual({ expectedRevision: 1, events: [event] });
    expect(entry?.idempotencyKey).toMatch(UUID);
    expect(JSON.stringify(entry?.body)).not.toMatch(/latitude|longitude|coordinates/);
  });
  it('starts on the hub when it answers, sending a device-made id and an Idempotency-Key', async () => {
    hub.withOrders().install();
    const order = await createOrderClient(store).start({ type: 'PICKUP' });
    expect(order.queued).toBe(0);
    expect(order.snapshot?.revision).toBe(1);
    expect(order.nextExpectedRevision).toBe(1);
    const create = hub.callsTo('POST', '/v1/orders')[0];
    expect((create?.body as { id: string }).id).toMatch(UUID);
    expect(create?.headers['idempotency-key']).toMatch(UUID);
    expect(await store.count()).toBe(0);
  });

  it('starts on this terminal when the hub is away: the create waits first in the queue', async () => {
    hub.on('POST', '/v1/orders', DOWN).install();
    const order = await createOrderClient(store).start({ type: 'PICKUP' });
    expect(order.snapshot).toBeUndefined();
    expect(order.queued).toBe(1);
    expect(order.nextExpectedRevision).toBe(1);
    expect(order.id).toMatch(UUID);
    const [entry] = await store.list();
    expect(entry).toMatchObject({ kind: 'create', orderId: order.id, path: '/v1/orders' });
    expect((entry?.body as { id: string }).id).toBe(order.id);
    expect(entry?.idempotencyKey).toMatch(UUID);
  });

  it('queues every later change behind a queued create with revisions 1, 2, … and folds the cart locally', async () => {
    hub.on('POST', '/v1/orders', DOWN).install();
    const client = createOrderClient(store);
    const started = await client.start({ type: 'PICKUP' });
    const one = await client.apply(started, [addBreadsticks('l-1')]);
    const two = await client.apply(one.order, [addBreadsticks('l-2')]);
    expect(one.kind).toBe('queued');
    expect(two.order.cart.lines.map((l) => l.lineId)).toEqual(['l-1', 'l-2']);
    expect(two.order.queued).toBe(3);
    expect(two.order.nextExpectedRevision).toBe(3);
    const entries = await store.list();
    expect(entries.map((e) => e.kind)).toEqual(['create', 'revise', 'revise']);
    expect(entries.map((e) => (e.body as { expectedRevision?: number }).expectedRevision)).toEqual([
      undefined,
      1,
      2,
    ]);
    // Nothing but the first create was ever tried: order matters.
    expect(hub.calls.filter((c) => c.url.endsWith('/revise'))).toHaveLength(0);

    const sent = await client.send(two.order);
    expect(sent.queued).toBe(true);
    expect(sent.order.queued).toBe(5);
    const tail = (await store.list()).slice(3);
    expect(
      tail.map((e) => [e.kind, (e.body as { expectedRevision: number }).expectedRevision]),
    ).toEqual([
      ['submit', 3],
      ['fire', 4],
    ]);
  });

  it('a change the hub does not answer is queued with the revision it would have had', async () => {
    hub.on('POST', REVISE, DOWN).install();
    const order = localFromSnapshot(snapshotAt(3));
    const result = await createOrderClient(store).apply(order, [addBreadsticks('l-1')]);
    expect(result.kind).toBe('queued');
    expect(result.order.cart.lines).toHaveLength(1);
    expect(result.order.snapshot?.revision).toBe(3);
    expect(result.order.nextExpectedRevision).toBe(4);
    const [entry] = await store.list();
    expect(entry).toMatchObject({ kind: 'revise', orderId: ORDER_ID, path: REVISE });
    expect(entry?.body).toMatchObject({ expectedRevision: 3 });
  });

  it('a stale revision reloads the order instead of queueing', async () => {
    hub
      .on(
        'POST',
        REVISE,
        envelope(409, 'ORDER_REVISION_CONFLICT', 'changed', {
          details: { expectedRevision: 3, actualRevision: 5 },
        }),
      )
      .on('GET', `/v1/orders/${ORDER_ID}`, { status: 200, body: snapshotAt(5) })
      .install();
    const result = await createOrderClient(store).apply(localFromSnapshot(snapshotAt(3)), [
      addBreadsticks('l-1'),
    ]);
    expect(result.kind).toBe('conflict');
    expect(result.order.snapshot?.revision).toBe(5);
    expect(result.order.queued).toBe(0);
    expect(await store.count()).toBe(0);
  });

  it('reports a stale customer profile without treating it as an order revision conflict', async () => {
    hub
      .on(
        'POST',
        REVISE,
        envelope(409, 'CUSTOMER_VERSION_CONFLICT', 'Customer changed; reopen details'),
      )
      .install();
    await expect(
      createOrderClient(store).apply(localFromSnapshot(snapshotAt(1)), [
        {
          type: 'CustomerSelected',
          selection: { customerId: '019a4b2c-0000-7000-8000-000000000101', customerVersion: 1 },
        },
      ]),
    ).rejects.toMatchObject({ code: 'CUSTOMER_VERSION_CONFLICT' });
    expect(hub.callsTo('GET', `/v1/orders/${ORDER_ID}`)).toHaveLength(0);
    expect(await store.count()).toBe(0);
  });

  it('refuses an impossible event on the terminal, before any hub call', async () => {
    hub.withOrders().install();
    await expect(
      createOrderClient(store).apply(localFromSnapshot(snapshotAt(1)), [
        { type: 'LineVoided', lineId: 'nope', reason: 'test' },
      ]),
    ).rejects.toBeInstanceOf(OrderEventError);
    expect(hub.calls).toHaveLength(0);
  });

  it('discarding an order the hub never saw drops its queued calls and calls nobody', async () => {
    hub.on('POST', '/v1/orders', DOWN).install();
    const client = createOrderClient(store);
    const started = await client.start({ type: 'PICKUP' });
    const added = await client.apply(started, [addBreadsticks('l-1')]);
    await client.discard(added.order, 'discarded');
    expect(await store.count()).toBe(0);
    expect(hub.calls.filter((c) => c.url.endsWith('/cancel'))).toHaveLength(0);
  });

  it('a hub refusal that is not a blip is an error for the screen, not a queued entry', async () => {
    hub.on('POST', REVISE, envelope(422, 'ORDER_NOT_PRICEABLE', 'no such item')).install();
    await expect(
      createOrderClient(store).apply(localFromSnapshot(snapshotAt(1)), [addBreadsticks('l-1')]),
    ).rejects.toMatchObject({ code: 'ORDER_NOT_PRICEABLE' });
    expect(await store.count()).toBe(0);
  });

  it('replays a queued call with the Idempotency-Key it was first given', async () => {
    hub.on('POST', REVISE, DOWN).install();
    const queued = await createOrderClient(store).apply(localFromSnapshot(snapshotAt(1)), [
      addBreadsticks('l-1'),
    ]);
    expect(queued.kind).toBe('queued');
    const [entry] = await store.list();
    hub.on('POST', REVISE, { status: 200, body: snapshotAt(2) }).install();
    await deliver(entry!);
    const replay = hub.callsTo('POST', REVISE).at(-1);
    expect(replay?.headers['idempotency-key']).toBe(entry?.idempotencyKey);
    expect(replay?.body).toEqual(entry?.body);
  });
});
