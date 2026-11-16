import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeClock, type FakeClock } from '@cassidys/testing';
import { ApiError } from '../../src/api/request';
import { createDrainer, memoryOutbox } from '../../src/outbox';
import type { OutboxEntry, OutboxStore } from '../../src/outbox';
import { SERVER_FAULT_TRIES, SERVER_FAULT_WAITS_MS } from '../../src/outbox/drain';
import { newEntry } from './store-suite';

/**
 * Backlog 6: a fault of the hub's own (500, `retryable: false`) is tried three times over
 * about a minute and then stuck, so the orders behind it can go. Anything that may be the hub
 * being away still holds the queue, in order, as long as it takes. Nothing is ever deleted.
 */

/** What the hub sends for a bug (apps/api app.ts), as the request helper turns it into an error. */
const hubBug = () =>
  new ApiError(500, 'INTERNAL_ERROR', 'Something went wrong on the server.', undefined, false);
/** What the hub sends with its database down (error-mapping.ts). */
const hubUnavailable = () =>
  new ApiError(503, 'UNAVAILABLE', 'The hub cannot reach its database right now.', undefined, true);
/** A 5xx without the hub's answer in it: the request helper's fallback. */
const unreadable = (status: number) =>
  new ApiError(status, 'UNKNOWN', `Request failed (${String(status)})`);
const noNetwork = () => new ApiError(0, 'NETWORK', 'Cannot reach the hub.', undefined, true);
const timedOut = () =>
  new ApiError(0, 'NETWORK', 'Cannot reach the hub.', { timedOut: true }, true);
const ok = (entry: OutboxEntry) => ({ id: entry.orderId, revision: 1 });

describe('a hub fault does not hold the queue for ever (backlog 6)', () => {
  let store: OutboxStore;
  let clock: FakeClock;
  beforeEach(() => {
    store = memoryOutbox();
    clock = fakeClock('2026-11-15T18:00:00.000Z');
  });

  /** `a` (order 1) fails with `fault` while `failing()`; everything else is accepted. */
  function hub(fault: () => unknown, failing: () => boolean = () => true) {
    const log: string[] = [];
    const send = vi.fn((entry: OutboxEntry): Promise<unknown> => {
      log.push(entry.id);
      // Settles on a later tick like a real fetch; the reason may be any value, as in drain.test.
      return Promise.resolve().then(() => {
        if (entry.id === 'a' && failing()) throw fault();
        return ok(entry);
      });
    });
    return { send, log };
  }

  async function queueThree() {
    const a = await store.enqueue(newEntry({ id: 'a', orderId: 'ord_1', kind: 'create' }));
    const b = await store.enqueue(newEntry({ id: 'b', orderId: 'ord_1', kind: 'revise' }));
    const c = await store.enqueue(newEntry({ id: 'c', orderId: 'ord_2', kind: 'create' }));
    return { a, b, c };
  }

  it('tries three times over about a minute', () => {
    expect(SERVER_FAULT_TRIES).toBe(3);
    expect(SERVER_FAULT_WAITS_MS).toEqual([15_000, 45_000]);
  });

  it('500 retryable:false: holds the queue between tries, then sticks that one order and lets the rest go', async () => {
    const { a, b, c } = await queueThree();
    const { send, log } = hub(hubBug);
    const onStuck = vi.fn();
    const drain = createDrainer(store, send, () => clock.now());

    // Try 1 at 18:00:00: the queue waits 15 s behind it.
    let report = await drain({ onStuck });
    expect(report).toMatchObject({ hubAway: true, sent: [], stuck: [] });
    expect(report.retryAt).toBe('2026-11-15T18:00:15.000Z');
    expect(await store.get('a')).toMatchObject({
      attempts: 1,
      serverFault: { count: 1, retryAt: '2026-11-15T18:00:15.000Z' },
    });
    expect((await store.get('a'))?.lastError).toBeUndefined();

    // Drains before the wait is over send nothing at all: order matters.
    clock.advance(10_000);
    report = await drain({ onStuck });
    expect(report).toMatchObject({ hubAway: true, retryAt: '2026-11-15T18:00:15.000Z' });
    expect(log).toEqual(['a']);

    // Try 2 at 18:00:15: the next wait is 45 s.
    clock.advance(5_000);
    report = await drain({ onStuck });
    expect(report.retryAt).toBe('2026-11-15T18:01:00.000Z');
    expect((await store.get('a'))?.serverFault).toEqual({
      count: 2,
      retryAt: '2026-11-15T18:01:00.000Z',
    });
    clock.advance(44_999);
    await drain({ onStuck });
    expect(log).toEqual(['a', 'a']);

    // Try 3 at 18:01:00: stuck. The rest of order 1 waits with it; order 2 goes.
    clock.advance(1);
    report = await drain({ onStuck });
    expect(log).toEqual(['a', 'a', 'a', 'c']);
    expect(report.hubAway).toBe(false);
    expect(report.retryAt).toBeUndefined();
    // The entry as it was found, with its two earlier faults.
    expect(report.stuck).toEqual([
      { ...a, attempts: 2, serverFault: { count: 2, retryAt: '2026-11-15T18:01:00.000Z' } },
    ]);
    expect(report.sent).toEqual([c]);
    const error = {
      status: 500,
      code: 'INTERNAL_ERROR',
      message: 'Something went wrong on the server.',
      at: '2026-11-15T18:01:00.000Z',
    };
    expect(onStuck).toHaveBeenCalledTimes(1);
    expect(onStuck).toHaveBeenCalledWith(expect.objectContaining({ id: a.id }), error);

    // Kept on the terminal, never dropped, in the same order; nothing more is tried for it.
    const left = await store.list();
    expect(left.map((e) => e.id)).toEqual([a.id, b.id]);
    expect(left[0]).toMatchObject({ attempts: 3, lastError: error });
    expect(left[1]).toMatchObject({ attempts: 0 });
    expect(left[1]?.lastError).toBeUndefined();
    clock.advance(3_600_000);
    await drain({ onStuck });
    expect(log).toEqual(['a', 'a', 'a', 'c']);
    expect((await store.list()).map((e) => e.id)).toEqual([a.id, b.id]);
  });

  it('the count is kept with the entry: a reload (a new drainer on the same store) does not reset it', async () => {
    await queueThree();
    const { send, log } = hub(hubBug);
    await createDrainer(store, send, () => clock.now())();
    clock.advance(15_000);
    await createDrainer(store, send, () => clock.now())();
    // The page reloads: a fresh drainer, the same stored queue.
    clock.advance(45_000);
    const report = await createDrainer(store, send, () => clock.now())();
    expect(log).toEqual(['a', 'a', 'a', 'c']);
    expect(report.stuck.map((e) => e.id)).toEqual(['a']);
  });

  it('a deploy in progress: the hub takes it on the second try and nothing is stuck', async () => {
    await queueThree();
    let failing = true;
    const { send, log } = hub(hubBug, () => failing);
    const drain = createDrainer(store, send, () => clock.now());
    await drain();
    failing = false;
    clock.advance(15_000);
    const report = await drain();
    expect(log).toEqual(['a', 'a', 'b', 'c']);
    expect(report).toMatchObject({ hubAway: false, stuck: [] });
    expect(report.sent.map((e) => e.id)).toEqual(['a', 'b', 'c']);
    expect(await store.count()).toBe(0);
  });

  it('a hub away between two faults neither counts as a try nor resets the count', async () => {
    await queueThree();
    let answer: () => unknown = hubBug;
    const { send } = hub(() => answer());
    const drain = createDrainer(store, send, () => clock.now());
    await drain();
    clock.advance(15_000);
    answer = noNetwork;
    await drain();
    expect((await store.get('a'))?.serverFault?.count).toBe(1);
    answer = hubBug;
    await drain();
    expect((await store.get('a'))?.serverFault?.count).toBe(2);
    clock.advance(45_000);
    const report = await drain();
    expect(report.stuck.map((e) => e.id)).toEqual(['a']);
  });

  it.each([
    ['503 retryable:true (database down)', hubUnavailable],
    ['500 retryable:true', () => new ApiError(500, 'INTERNAL_ERROR', 'x', undefined, true)],
    ['500 with no readable body', () => unreadable(500)],
    ['502 from something in between', () => unreadable(502)],
    ['504 with no readable body', () => unreadable(504)],
    ['a timeout', timedOut],
    ['no network', noNetwork],
    [
      'a 5xx shaped error that does not say retryable',
      () => ({ status: 500, code: 'INTERNAL_ERROR', message: 'x' }),
    ],
  ])(
    '%s: still "hub away": the queue waits in order for as long as it takes',
    async (_label, fault) => {
      await queueThree();
      const { send, log } = hub(fault);
      const onStuck = vi.fn();
      const drain = createDrainer(store, send, () => clock.now());
      for (let i = 0; i < 10; i += 1) {
        const report = await drain({ onStuck });
        expect(report).toMatchObject({ hubAway: true, sent: [], stuck: [] });
        expect(report.retryAt).toBeUndefined();
        clock.advance(60_000);
      }
      expect(log).toEqual(Array.from({ length: 10 }, () => 'a'));
      expect(onStuck).not.toHaveBeenCalled();
      const left = await store.list();
      expect(left.map((e) => e.id)).toEqual(['a', 'b', 'c']);
      expect(left[0]).toMatchObject({ attempts: 10 });
      expect(left[0]?.lastError).toBeUndefined();
      expect(left[0]?.serverFault).toBeUndefined();
    },
  );

  it('a 503 that says retryable:false (not what the hub sends today) is a fault like a 500', async () => {
    await queueThree();
    const { send } = hub(() => new ApiError(503, 'SOMETHING', 'x', undefined, false));
    const drain = createDrainer(store, send, () => clock.now());
    for (const wait of [0, 15_000, 45_000]) {
      clock.advance(wait);
      await drain();
    }
    expect((await store.get('a'))?.lastError).toMatchObject({ status: 503, code: 'SOMETHING' });
  });

  it('a fault on a later order holds only what is behind it; what went before is sent', async () => {
    const first = await store.enqueue(newEntry({ id: 'z', orderId: 'ord_0', kind: 'create' }));
    await queueThree();
    const { send, log } = hub(hubBug);
    const report = await createDrainer(store, send, () => clock.now())();
    expect(log).toEqual(['z', 'a']);
    expect(report.sent).toEqual([first]);
    expect((await store.list()).map((e) => e.id)).toEqual(['a', 'b', 'c']);
  });
});
