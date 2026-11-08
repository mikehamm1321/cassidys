import { afterEach, describe, expect, it, vi } from 'vitest';
import type { OrderEditEvent, OrderSnapshot } from '@cassidys/contracts';
import { createDrainer, memoryOutbox } from '../../src/outbox';
import { createOrderClient, deliver, localFromSnapshot } from '../../src/sync';
import { DOWN, FakeHub, ORDER_ID, draftSnapshot, envelope } from '../fake-hub';

const repeat: OrderEditEvent = {
  type: 'PreviousOrderRepeated',
  sourceOrderId: '11111111-1111-4111-8111-111111111111',
  sourceRevision: 3,
  menuVersionId: '22222222-2222-4222-8222-222222222222',
  previewHash: 'a'.repeat(64),
  cart: {
    lines: [
      {
        lineId: 'repeat-1',
        itemId: 'breadsticks',
        variantId: 'regular',
        quantity: 2,
        modifiers: [],
      },
    ],
    couponCodes: [],
    declinedComplimentary: [],
  },
};
const path = `/v1/orders/${ORDER_ID}/revise`;
const original = () =>
  localFromSnapshot(draftSnapshot({ type: 'PICKUP' }, 2) as unknown as OrderSnapshot);
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});
describe('durable repeat confirmation', () => {
  it('leaves initial delivery to its sender, then replays only after a lost answer', async () => {
    const store = memoryOutbox();
    let fail!: (error: Error) => void;
    let started!: () => void;
    const sending = new Promise<void>((resolve) => {
      started = resolve;
    });
    globalThis.fetch = () => {
      started();
      return new Promise<Response>((_resolve, reject) => {
        fail = reject;
      });
    };
    const applying = createOrderClient(store).apply(original(), [repeat]);
    await sending;
    const confirmed = { ...original().snapshot, revision: 3, cart: repeat.cart } as OrderSnapshot;
    const send = vi.fn(() => Promise.resolve(confirmed));
    const drain = createDrainer(store, send);
    await drain();
    expect(send).not.toHaveBeenCalled();
    expect(await store.count()).toBe(1);
    fail(new Error('Lost initial response'));
    const result = await applying;
    expect(result.kind).toBe('queued');
    await store.saveOpenOrder(result.order);
    await drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(await store.count()).toBe(0);
    expect(await store.loadOpenOrder()).toMatchObject({ queued: 0, snapshot: confirmed });
  });
  it('persists the final hub acknowledgement during drain before the UI callback can be lost', async () => {
    const store = memoryOutbox(),
      hub = new FakeHub();
    hub.on('POST', path, DOWN).install();
    await createOrderClient(store).apply(original(), [repeat]);
    const confirmed = { ...original().snapshot, revision: 3, cart: repeat.cart } as OrderSnapshot;
    await createDrainer(store, () => Promise.resolve(confirmed))();
    expect(await store.count()).toBe(0);
    expect(await store.loadOpenOrder()).toMatchObject({
      cart: repeat.cart,
      queued: 0,
      nextExpectedRevision: 3,
      snapshot: confirmed,
    });
  });
  it('restores the pending cart and next revision before a lost first answer, so a later offline edit follows it', async () => {
    const store = memoryOutbox(),
      hub = new FakeHub();
    await store.saveOpenOrder(original());
    hub.on('POST', path, DOWN).install();
    const fetch = globalThis.fetch;
    let restoredAtSend: Awaited<ReturnType<typeof store.loadOpenOrder>>;
    globalThis.fetch = async (...args) => {
      restoredAtSend = await store.loadOpenOrder();
      return fetch(...args);
    };
    await createOrderClient(store).apply(original(), [repeat]);
    expect(restoredAtSend?.cart).toEqual(repeat.cart);
    expect(restoredAtSend?.queued).toBe(1);
    expect(restoredAtSend?.nextExpectedRevision).toBe(3);
    if (!restoredAtSend) throw new Error('Missing saved pending order');
    const next = await createOrderClient(store).apply(restoredAtSend, [
      {
        type: 'LineAdded',
        line: {
          lineId: 'after-reload',
          itemId: 'breadsticks',
          variantId: 'regular',
          quantity: 1,
          modifiers: [],
        },
      },
    ]);
    expect(next.order.cart.lines.map((line) => line.lineId)).toEqual(['repeat-1', 'after-reload']);
    expect(
      (await store.list()).map(
        (entry) => (entry.body as { expectedRevision: number }).expectedRevision,
      ),
    ).toEqual([2, 3]);
  });
  it('persists the exact intent before the first network call and replays a lost answer with the same key', async () => {
    const store = memoryOutbox(),
      hub = new FakeHub();
    hub.on('POST', path, DOWN).install();
    const fetch = globalThis.fetch;
    let countAtSend = -1;
    globalThis.fetch = async (...args) => {
      countAtSend = await store.count();
      return fetch(...args);
    };
    const result = await createOrderClient(store).apply(original(), [repeat]);
    expect(countAtSend).toBe(1);
    expect(hub.calls).toHaveLength(1);
    expect(result.kind).toBe('queued');
    expect(result.order.cart).toEqual(repeat.cart);
    expect(result.order.queued).toBe(1);
    expect(result.order.snapshot?.cart.lines).toHaveLength(0);
    const [pending] = await store.list();
    expect(pending?.body).toEqual({ expectedRevision: 2, events: [repeat] });
    if (!pending) throw new Error('Missing repeat intent');
    hub
      .on('POST', path, {
        status: 200,
        body: { ...original().snapshot, revision: 3, cart: repeat.cart },
      })
      .install();
    await deliver(pending);
    expect(hub.calls[0]?.headers['idempotency-key']).toBe(hub.calls[1]?.headers['idempotency-key']);
    expect(hub.calls[0]?.body).toEqual(hub.calls[1]?.body);
  });
  it('does not send if durable intent storage fails', async () => {
    const store = memoryOutbox(),
      hub = new FakeHub();
    hub.on('POST', path, DOWN).install();
    store.enqueue = () => Promise.reject(new Error('Storage full'));
    await expect(createOrderClient(store).apply(original(), [repeat])).rejects.toThrow(
      'Storage full',
    );
    expect(hub.calls).toHaveLength(0);
  });
  it('clears acknowledged intent and reports changed previews without disguising them as order conflicts', async () => {
    const store = memoryOutbox(),
      hub = new FakeHub();
    hub
      .on('POST', path, envelope(409, 'REPEAT_PREVIEW_CHANGED', 'Review current prices'))
      .install();
    await expect(createOrderClient(store).apply(original(), [repeat])).rejects.toMatchObject({
      code: 'REPEAT_PREVIEW_CHANGED',
    });
    expect(await store.count()).toBe(0);
    hub.on('POST', path, {
      status: 200,
      body: { ...original().snapshot, revision: 3, cart: repeat.cart },
    });
    const confirmed = await createOrderClient(store).apply(original(), [repeat]);
    expect(confirmed.kind).toBe('confirmed');
    expect(await store.count()).toBe(0);
  });
});
