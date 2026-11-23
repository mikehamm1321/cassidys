import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { MenuDocument } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import type { LocalOrder, NewOutboxEntry, OutboxError, OutboxStore } from '../../src/outbox';

let counter = 0;

/** A queued hub call with a fresh id; override what the test cares about. */
export function newEntry(overrides: Partial<NewOutboxEntry> = {}): NewOutboxEntry {
  counter += 1;
  const orderId = overrides.orderId ?? 'ord_1';
  return {
    id: `entry_${counter}`,
    orderId,
    kind: 'revise',
    path: `/v1/orders/${orderId}/revise`,
    body: { expectedRevision: counter, lines: [] },
    idempotencyKey: `idem_${counter}`,
    createdAt: '2026-11-07T18:00:00.000Z',
    ...overrides,
  };
}

export function refusal(overrides: Partial<OutboxError> = {}): OutboxError {
  return {
    status: 409,
    code: 'REVISION_MISMATCH',
    message: 'Order changed since you last saw it',
    at: '2026-11-07T18:05:00.000Z',
    ...overrides,
  };
}

export function localOrder(overrides: Partial<LocalOrder> = {}): LocalOrder {
  return {
    id: 'ord_1',
    fulfillment: { type: 'PICKUP' },
    cart: { lines: [], couponCodes: [], declinedComplimentary: [] },
    nextExpectedRevision: 1,
    queued: 1,
    startedAt: '2026-11-07T17:59:00.000Z',
    ...overrides,
  };
}

export const testMenu: MenuDocument = cassidysMenu('loc_test');

/**
 * Behaviour every OutboxStore must share. Both implementations register the
 * same `it`s, so the memory store used by shell tests cannot drift from the
 * IndexedDB store a real terminal runs on.
 */
export function storeSuite(open: () => Promise<OutboxStore>): void {
  describe('OutboxStore contract', () => {
    let store: OutboxStore;

    beforeEach(async () => {
      store = await open();
    });

    afterEach(() => {
      store.close();
    });

    it('stages intent and pending order together, rolling back both on duplicate entry', async () => {
      const pending = localOrder({ nextExpectedRevision: 3 });
      const entry = newEntry();
      await store.enqueue(entry, pending);
      expect(await store.loadOpenOrder()).toEqual(pending);
      await expect(
        store.enqueue(entry, { ...pending, nextExpectedRevision: 99 }),
      ).rejects.toThrow();
      expect(await store.loadOpenOrder()).toEqual(pending);
      expect(await store.count()).toBe(1);
    });
    it('removes an intent and replaces only the matching saved pending revision', async () => {
      const pending = localOrder({ nextExpectedRevision: 3 }),
        confirmed = localOrder({ nextExpectedRevision: 3, queued: 0 });
      const entry = await store.enqueue(newEntry(), pending);
      await store.remove(entry.id, { order: confirmed, expectedRevision: 3 });
      expect(await store.loadOpenOrder()).toEqual(confirmed);
      expect(await store.count()).toBe(0);
      const later = { ...pending, nextExpectedRevision: 4, queued: 2 };
      const next = await store.enqueue(newEntry(), later);
      await store.remove(next.id, { order: confirmed, expectedRevision: 3 });
      expect(await store.loadOpenOrder()).toEqual(later);
      const another = localOrder({ id: 'different', nextExpectedRevision: 3 });
      await store.saveOpenOrder(another);
      await store.remove(next.id, { order: confirmed, expectedRevision: 3 });
      expect(await store.loadOpenOrder()).toEqual(another);
    });
    it('assigns strictly increasing seqs and never reuses one after a removal', async () => {
      const a = await store.enqueue(newEntry());
      const b = await store.enqueue(newEntry());
      expect(a.seq).toBeLessThan(b.seq);
      expect(a.attempts).toBe(0);
      expect(a.lastError).toBeUndefined();

      await store.remove(b.id);
      const c = await store.enqueue(newEntry());
      expect(c.seq).toBeGreaterThan(b.seq);

      await store.remove(a.id);
      await store.remove(c.id);
      const d = await store.enqueue(newEntry());
      expect(d.seq).toBeGreaterThan(c.seq);
    });

    it('lists entries oldest first regardless of id order', async () => {
      const first = await store.enqueue(newEntry({ id: 'zzz' }));
      const second = await store.enqueue(newEntry({ id: 'aaa' }));
      const third = await store.enqueue(newEntry({ id: 'mmm' }));
      const listed = await store.list();
      expect(listed.map((e) => e.id)).toEqual([first.id, second.id, third.id]);
      expect(listed.map((e) => e.seq)).toEqual([first.seq, second.seq, third.seq]);
    });

    it('stores the entry verbatim: path, body and idempotency key come back unchanged', async () => {
      const body = { expectedRevision: 3, lines: [{ id: 'line_1', qty: 2 }] };
      const stored = await store.enqueue(
        newEntry({ path: '/v1/orders/ord_9/submit', body, idempotencyKey: 'idem_fixed' }),
      );
      const loaded = await store.get(stored.id);
      expect(loaded).toEqual(stored);
      expect(loaded?.body).toEqual(body);
      expect(loaded?.idempotencyKey).toBe('idem_fixed');
    });

    it('get, remove and count', async () => {
      expect(await store.count()).toBe(0);
      const a = await store.enqueue(newEntry());
      const b = await store.enqueue(newEntry());
      expect(await store.count()).toBe(2);
      expect((await store.get(a.id))?.id).toBe(a.id);
      expect(await store.get('missing')).toBeUndefined();

      await store.remove(a.id);
      expect(await store.count()).toBe(1);
      expect(await store.get(a.id)).toBeUndefined();
      expect((await store.get(b.id))?.id).toBe(b.id);

      await store.remove(a.id);
      expect(await store.count()).toBe(1);
    });

    it('recordAttempt counts attempts and records the error only when given one', async () => {
      const entry = await store.enqueue(newEntry());

      await store.recordAttempt(entry.id);
      let loaded = await store.get(entry.id);
      expect(loaded?.attempts).toBe(1);
      expect(loaded?.lastError).toBeUndefined();

      const error = refusal();
      await store.recordAttempt(entry.id, error);
      loaded = await store.get(entry.id);
      expect(loaded?.attempts).toBe(2);
      expect(loaded?.lastError).toEqual(error);

      await store.recordAttempt(entry.id);
      loaded = await store.get(entry.id);
      expect(loaded?.attempts).toBe(3);
      expect(loaded?.lastError).toEqual(error);

      const later = refusal({ code: 'ORDER_CLOSED', at: '2026-11-07T18:06:00.000Z' });
      await store.recordAttempt(entry.id, later);
      loaded = await store.get(entry.id);
      expect(loaded?.attempts).toBe(4);
      expect(loaded?.lastError).toEqual(later);
    });

    it('recordAttempt keeps the hub fault count and next try, replacing the previous one (backlog 6)', async () => {
      const entry = await store.enqueue(newEntry());
      expect(entry.serverFault).toBeUndefined();

      await store.recordAttempt(entry.id, undefined, {
        count: 1,
        retryAt: '2026-11-07T18:00:15.000Z',
      });
      let loaded = await store.get(entry.id);
      expect(loaded?.attempts).toBe(1);
      expect(loaded?.serverFault).toEqual({ count: 1, retryAt: '2026-11-07T18:00:15.000Z' });
      expect(loaded?.lastError).toBeUndefined();

      // A plain attempt (the hub away) leaves the count alone.
      await store.recordAttempt(entry.id);
      loaded = await store.get(entry.id);
      expect(loaded?.serverFault).toEqual({ count: 1, retryAt: '2026-11-07T18:00:15.000Z' });

      const error = refusal({ status: 500, code: 'INTERNAL_ERROR' });
      await store.recordAttempt(entry.id, error, { count: 2, retryAt: error.at });
      loaded = await store.get(entry.id);
      expect(loaded?.attempts).toBe(3);
      expect(loaded?.serverFault).toEqual({ count: 2, retryAt: error.at });
      expect(loaded?.lastError).toEqual(error);
    });

    it('recordAttempt on a missing id is a no-op', async () => {
      await store.recordAttempt('missing');
      await store.recordAttempt('missing', refusal());
      expect(await store.count()).toBe(0);
    });

    it('removeOrder drops every entry of one order and reports how many', async () => {
      await store.enqueue(newEntry({ orderId: 'ord_a' }));
      const other = await store.enqueue(newEntry({ orderId: 'ord_b' }));
      await store.enqueue(newEntry({ orderId: 'ord_a' }));
      await store.enqueue(newEntry({ orderId: 'ord_a' }));

      expect(await store.removeOrder('ord_a')).toBe(3);
      expect(await store.count()).toBe(1);
      expect((await store.list()).map((e) => e.id)).toEqual([other.id]);
      expect(await store.removeOrder('ord_a')).toBe(0);
      expect(await store.removeOrder('never')).toBe(0);
    });

    it('round-trips the open order and clears it with undefined', async () => {
      expect(await store.loadOpenOrder()).toBeUndefined();

      const order = localOrder();
      await store.saveOpenOrder(order);
      expect(await store.loadOpenOrder()).toEqual(order);

      const revised = localOrder({ nextExpectedRevision: 2, queued: 2 });
      await store.saveOpenOrder(revised);
      expect(await store.loadOpenOrder()).toEqual(revised);

      await store.saveOpenOrder(undefined);
      expect(await store.loadOpenOrder()).toBeUndefined();
    });

    it('round-trips the menu', async () => {
      expect(await store.loadMenu()).toBeUndefined();
      await store.saveMenu(testMenu);
      expect(await store.loadMenu()).toEqual(testMenu);
    });

    // R-76: a payment taken while the order could not reach the hub is kept until recorded.
    it('keeps payments taken and not recorded: one per order, oldest first, until cleared', async () => {
      const taken = (orderId: string, method: 'CASH' | 'CREDIT' = 'CASH') => ({
        orderId,
        method,
        amountCents: 932,
        takenAt: '2026-11-07T18:42:00.000Z',
        takenBy: 'Dana',
        items: ['Bread Sticks'],
      });
      expect(await store.listTakenPayments()).toEqual([]);
      await store.noteTakenPayment(taken('ord_1'));
      await store.noteTakenPayment(taken('ord_2'));
      // A second Done on the same order replaces the first; it does not make two.
      await store.noteTakenPayment(taken('ord_1', 'CREDIT'));
      expect((await store.listTakenPayments()).map((t) => [t.orderId, t.method])).toEqual([
        ['ord_2', 'CASH'],
        ['ord_1', 'CREDIT'],
      ]);
      // Removing an order's waiting changes does not forget that money was taken for it.
      await store.enqueue(newEntry({ orderId: 'ord_1' }));
      await store.removeOrder('ord_1');
      expect((await store.listTakenPayments()).map((t) => t.orderId)).toEqual(['ord_2', 'ord_1']);
      // Q-93: a person removes one. The note goes and its removal is kept, in one step, until
      // the hub has been told.
      const removal = (orderId: string, id: string) => ({
        ...taken(orderId),
        id,
        removedAt: '2026-11-07T19:05:00.000Z',
        removedBy: 'Sam',
        removedByEmployeeId: null,
      });
      expect(await store.listRemovedReminders()).toEqual([]);
      await store.removeTakenPayment(removal('ord_2', 'rem_1'));
      // Said twice (a double tap): still one.
      await store.removeTakenPayment(removal('ord_2', 'rem_1'));
      await store.removeTakenPayment(removal('no-such-order', 'rem_2'));
      expect((await store.listTakenPayments()).map((t) => t.orderId)).toEqual(['ord_1']);
      expect(
        (await store.listRemovedReminders()).map((r) => [r.id, r.orderId, r.removedBy]),
      ).toEqual([
        ['rem_1', 'ord_2', 'Sam'],
        ['rem_2', 'no-such-order', 'Sam'],
      ]);
      await store.clearRemovedReminder('rem_2');
      await store.clearRemovedReminder('no-such-removal');
      expect((await store.listRemovedReminders()).map((r) => r.id)).toEqual(['rem_1']);
      // Copies: changing what was handed out does not change the store.
      const listed = await store.listTakenPayments();
      listed[0]!.items.push('changed');
      expect((await store.listTakenPayments())[0]?.items).toEqual(['Bread Sticks']);
    });

    it('hands out copies: mutating a returned entry does not change the store', async () => {
      const stored = await store.enqueue(newEntry({ body: { n: 1 } }));
      (stored.body as { n: number }).n = 99;
      stored.attempts = 42;
      const loaded = await store.get(stored.id);
      expect(loaded?.body).toEqual({ n: 1 });
      expect(loaded?.attempts).toBe(0);

      const listed = await store.list();
      listed[0]!.attempts = 7;
      expect((await store.get(stored.id))?.attempts).toBe(0);
    });
  });
}
