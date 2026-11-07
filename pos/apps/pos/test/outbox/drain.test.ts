import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/api/request';
import { createDrainer, memoryOutbox } from '../../src/outbox';
import type { OutboxEntry, OutboxStore } from '../../src/outbox';
import { newEntry, refusal } from './store-suite';

/** Scripts `send` per entry id: a body to resolve with, or a rejection to throw. */
type Script = Record<string, { body: unknown } | { reject: unknown }>;

function scripted(script: Script, log: string[] = []) {
  return vi.fn((entry: OutboxEntry): Promise<unknown> => {
    log.push(entry.id);
    // Settle on a later tick like a real fetch; the rejection reason is
    // deliberately any value, since the drain must cope with non-Errors too.
    return Promise.resolve().then(() => {
      const step = script[entry.id];
      if (step === undefined) throw new Error(`no script for ${entry.id}`);
      if ('reject' in step) throw step.reject;
      return step.body;
    });
  });
}

const hubDown = () => new ApiError(0, 'NETWORK', 'Cannot reach the hub.', undefined, true);
const serverError = () => new ApiError(503, 'UNAVAILABLE', 'Hub restarting');
const retryLater = () => new ApiError(429, 'RATE_LIMITED', 'Slow down', undefined, true);
const orderExists = () => new ApiError(409, 'ORDER_EXISTS', 'Order already exists');
const mismatch = () => new ApiError(409, 'REVISION_MISMATCH', 'Order changed');
const snapshot = (orderId: string, revision: number) => ({ id: orderId, revision });

describe('createDrainer', () => {
  let store: OutboxStore;

  beforeEach(() => {
    store = memoryOutbox();
  });

  it('sends every entry in seq order, removes each and reports them sent', async () => {
    const a = await store.enqueue(newEntry({ id: 'a', orderId: 'ord_1', kind: 'create' }));
    const b = await store.enqueue(newEntry({ id: 'b', orderId: 'ord_2', kind: 'create' }));
    const c = await store.enqueue(newEntry({ id: 'c', orderId: 'ord_1', kind: 'submit' }));
    const log: string[] = [];
    const send = scripted(
      {
        a: { body: snapshot('ord_1', 1) },
        b: { body: snapshot('ord_2', 1) },
        c: { body: snapshot('ord_1', 2) },
      },
      log,
    );
    const onSent = vi.fn();
    const onStuck = vi.fn();

    const report = await createDrainer(store, send)({ onSent, onStuck });

    expect(log).toEqual(['a', 'b', 'c']);
    expect(report).toEqual({ sent: [a, b, c], stuck: [], hubAway: false });
    expect(await store.count()).toBe(0);
    expect(onSent.mock.calls).toEqual([
      [a, snapshot('ord_1', 1)],
      [b, snapshot('ord_2', 1)],
      [c, snapshot('ord_1', 2)],
    ]);
    expect(onStuck).not.toHaveBeenCalled();
  });

  it('passes the stored entry to send untouched (path, body, idempotency key)', async () => {
    const stored = await store.enqueue(
      newEntry({ id: 'a', path: '/v1/orders/ord_1/fire', body: { x: 1 }, idempotencyKey: 'k1' }),
    );
    const send = scripted({ a: { body: undefined } });
    await createDrainer(store, send)();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toEqual(stored);
  });

  it('works with no hooks and an empty queue', async () => {
    const send = scripted({});
    expect(await createDrainer(store, send)()).toEqual({ sent: [], stuck: [], hubAway: false });
    expect(send).not.toHaveBeenCalled();
  });

  describe('hub away', () => {
    it.each([
      ['status 0', hubDown],
      ['status 503', serverError],
      ['retryable 4xx', retryLater],
    ])('stops the whole drain on %s and leaves later entries untouched', async (_label, make) => {
      const a = await store.enqueue(newEntry({ id: 'a', orderId: 'ord_1' }));
      await store.enqueue(newEntry({ id: 'b', orderId: 'ord_1' }));
      await store.enqueue(newEntry({ id: 'c', orderId: 'ord_2' }));
      const log: string[] = [];
      const send = scripted(
        { a: { body: snapshot('ord_1', 1) }, b: { reject: make() }, c: { body: {} } },
        log,
      );
      const onSent = vi.fn();
      const onStuck = vi.fn();

      const report = await createDrainer(store, send)({ onSent, onStuck });

      expect(log).toEqual(['a', 'b']);
      expect(report.hubAway).toBe(true);
      expect(report.sent).toEqual([a]);
      expect(report.stuck).toEqual([]);
      expect(onSent).toHaveBeenCalledTimes(1);
      expect(onStuck).not.toHaveBeenCalled();

      const left = await store.list();
      expect(left.map((e) => e.id)).toEqual(['b', 'c']);
      expect(left[0]).toMatchObject({ attempts: 1 });
      expect(left[0]?.lastError).toBeUndefined();
      expect(left[1]).toMatchObject({ attempts: 0 });
      expect(left[1]?.lastError).toBeUndefined();
    });

    it('a later drain picks up where it stopped, with the same entries', async () => {
      await store.enqueue(newEntry({ id: 'a' }));
      await store.enqueue(newEntry({ id: 'b' }));
      const log: string[] = [];
      let hubUp = false;
      const send = vi.fn((entry: OutboxEntry): Promise<unknown> => {
        log.push(entry.id);
        if (!hubUp) return Promise.reject(hubDown());
        return Promise.resolve(snapshot(entry.orderId, 1));
      });
      const drain = createDrainer(store, send);

      expect((await drain()).hubAway).toBe(true);
      expect((await drain()).hubAway).toBe(true);
      expect((await store.get('a'))?.attempts).toBe(2);

      hubUp = true;
      const report = await drain();
      expect(report.hubAway).toBe(false);
      expect(report.sent.map((e) => e.id)).toEqual(['a', 'b']);
      expect(log).toEqual(['a', 'a', 'a', 'b']);
      expect(await store.count()).toBe(0);
    });
  });

  describe('refusals', () => {
    it('records the hub answer, marks the entry stuck and skips the rest of that order while other orders still send', async () => {
      const a = await store.enqueue(newEntry({ id: 'a', orderId: 'ord_1' }));
      const b = await store.enqueue(newEntry({ id: 'b', orderId: 'ord_2' }));
      await store.enqueue(newEntry({ id: 'c', orderId: 'ord_1' }));
      const d = await store.enqueue(newEntry({ id: 'd', orderId: 'ord_2' }));
      await store.enqueue(newEntry({ id: 'e', orderId: 'ord_1' }));
      const log: string[] = [];
      const send = scripted(
        {
          a: { reject: mismatch() },
          b: { body: snapshot('ord_2', 1) },
          c: { body: {} },
          d: { body: snapshot('ord_2', 2) },
          e: { body: {} },
        },
        log,
      );
      const onSent = vi.fn();
      const onStuck = vi.fn();
      const before = Date.now();

      const report = await createDrainer(store, send)({ onSent, onStuck });

      expect(log).toEqual(['a', 'b', 'd']);
      expect(report.hubAway).toBe(false);
      expect(report.sent).toEqual([b, d]);
      expect(report.stuck).toEqual([a]);

      expect(onStuck).toHaveBeenCalledTimes(1);
      const [stuckEntry, error] = onStuck.mock.calls[0] as [OutboxEntry, unknown];
      expect(stuckEntry).toEqual(a);
      expect(error).toMatchObject({
        status: 409,
        code: 'REVISION_MISMATCH',
        message: 'Order changed',
      });
      const at = (error as { at: string }).at;
      expect(Date.parse(at)).toBeGreaterThanOrEqual(before);
      expect(Date.parse(at)).toBeLessThanOrEqual(Date.now());

      const left = await store.list();
      expect(left.map((e) => e.id)).toEqual(['a', 'c', 'e']);
      expect(left[0]).toMatchObject({ attempts: 1, lastError: error });
      expect(left[1]).toMatchObject({ attempts: 0 });
      expect(left[1]?.lastError).toBeUndefined();
      expect(left[2]).toMatchObject({ attempts: 0 });
      expect(onSent.mock.calls).toEqual([
        [b, snapshot('ord_2', 1)],
        [d, snapshot('ord_2', 2)],
      ]);
    });

    it('skips an order that was already stuck before the drain started, without resending the stuck entry', async () => {
      await store.enqueue(newEntry({ id: 'a', orderId: 'ord_1' }));
      await store.enqueue(newEntry({ id: 'b', orderId: 'ord_1' }));
      const c = await store.enqueue(newEntry({ id: 'c', orderId: 'ord_2' }));
      await store.recordAttempt('a', refusal());
      const log: string[] = [];
      const send = scripted({ a: { body: {} }, b: { body: {} }, c: { body: {} } }, log);

      const report = await createDrainer(store, send)();

      expect(log).toEqual(['c']);
      expect(report).toEqual({ sent: [c], stuck: [], hubAway: false });
      expect((await store.list()).map((e) => e.id)).toEqual(['a', 'b']);
      expect((await store.get('a'))?.attempts).toBe(1);
    });

    it('a stuck order does not stop a hub-away from halting later orders', async () => {
      await store.enqueue(newEntry({ id: 'a', orderId: 'ord_1' }));
      await store.enqueue(newEntry({ id: 'b', orderId: 'ord_2' }));
      await store.enqueue(newEntry({ id: 'c', orderId: 'ord_3' }));
      const log: string[] = [];
      const send = scripted(
        { a: { reject: mismatch() }, b: { reject: hubDown() }, c: { body: {} } },
        log,
      );

      const report = await createDrainer(store, send)();

      expect(log).toEqual(['a', 'b']);
      expect(report.hubAway).toBe(true);
      expect(report.stuck.map((e) => e.id)).toEqual(['a']);
      expect(report.sent).toEqual([]);
      expect(await store.count()).toBe(3);
    });

    it('treats ORDER_EXISTS on a create as sent (the hub already has the order)', async () => {
      const a = await store.enqueue(newEntry({ id: 'a', orderId: 'ord_1', kind: 'create' }));
      const b = await store.enqueue(newEntry({ id: 'b', orderId: 'ord_1', kind: 'revise' }));
      const send = scripted({ a: { reject: orderExists() }, b: { body: snapshot('ord_1', 2) } });
      const onSent = vi.fn();
      const onStuck = vi.fn();

      const report = await createDrainer(store, send)({ onSent, onStuck });

      expect(report).toEqual({ sent: [a, b], stuck: [], hubAway: false });
      expect(onSent.mock.calls).toEqual([
        [a, undefined],
        [b, snapshot('ord_1', 2)],
      ]);
      expect(onStuck).not.toHaveBeenCalled();
      expect(await store.count()).toBe(0);
    });

    it('treats ORDER_EXISTS on anything but a create as a refusal', async () => {
      const a = await store.enqueue(newEntry({ id: 'a', orderId: 'ord_1', kind: 'revise' }));
      await store.enqueue(newEntry({ id: 'b', orderId: 'ord_1', kind: 'submit' }));
      const log: string[] = [];
      const send = scripted({ a: { reject: orderExists() }, b: { body: {} } }, log);
      const onStuck = vi.fn();

      const report = await createDrainer(store, send)({ onStuck });

      expect(log).toEqual(['a']);
      expect(report.sent).toEqual([]);
      expect(report.stuck).toEqual([a]);
      expect(onStuck).toHaveBeenCalledTimes(1);
      expect((await store.get('a'))?.lastError).toMatchObject({
        status: 409,
        code: 'ORDER_EXISTS',
      });
      expect(await store.count()).toBe(2);
    });

    it('treats a non-retryable 4xx as a refusal', async () => {
      const a = await store.enqueue(newEntry({ id: 'a' }));
      const send = scripted({ a: { reject: new ApiError(422, 'VALIDATION', 'Bad line') } });

      const report = await createDrainer(store, send)();

      expect(report.stuck).toEqual([a]);
      expect(report.hubAway).toBe(false);
      expect((await store.get('a'))?.lastError).toMatchObject({
        status: 422,
        code: 'VALIDATION',
        message: 'Bad line',
      });
    });

    it('recognises an ApiError by shape, not by class', async () => {
      await store.enqueue(newEntry({ id: 'a', orderId: 'ord_1' }));
      await store.enqueue(newEntry({ id: 'b', orderId: 'ord_2' }));
      const send = scripted({
        a: { reject: { status: 0, code: 'NETWORK', message: 'nope', retryable: true } },
        b: { body: {} },
      });

      const report = await createDrainer(store, send)();

      expect(report.hubAway).toBe(true);
      expect(report.stuck).toEqual([]);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['an Error', new TypeError('boom'), 'boom'],
      ['a string', 'kaput', 'kaput'],
      ['undefined', undefined, 'undefined'],
    ])(
      'a non-ApiError thrown by send (%s) becomes a stuck entry with code CLIENT_ERROR',
      async (_label, thrown, message) => {
        const a = await store.enqueue(newEntry({ id: 'a', orderId: 'ord_1' }));
        const b = await store.enqueue(newEntry({ id: 'b', orderId: 'ord_2' }));
        const send = scripted({ a: { reject: thrown }, b: { body: {} } });
        const onStuck = vi.fn();

        const report = await createDrainer(store, send)({ onStuck });

        expect(report.hubAway).toBe(false);
        expect(report.stuck).toEqual([a]);
        expect(report.sent).toEqual([b]);
        const error = (await store.get('a'))?.lastError;
        expect(error).toMatchObject({ status: -1, code: 'CLIENT_ERROR', message });
        expect(onStuck).toHaveBeenCalledWith(a, error);
      },
    );
  });

  describe('re-entrancy', () => {
    it('returns the running drain to a concurrent caller and sends each entry once', async () => {
      await store.enqueue(newEntry({ id: 'a' }));
      await store.enqueue(newEntry({ id: 'b' }));
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const send = vi.fn(async (entry: OutboxEntry): Promise<unknown> => {
        await gate;
        return snapshot(entry.orderId, 1);
      });
      const drain = createDrainer(store, send);

      const first = drain();
      const second = drain();
      expect(second).toBe(first);
      release?.();

      const [r1, r2] = await Promise.all([first, second]);
      expect(r1).toBe(r2);
      expect(r1.sent.map((e) => e.id)).toEqual(['a', 'b']);
      expect(send).toHaveBeenCalledTimes(2);

      // Once it settles, the next call is a fresh drain.
      const third = drain();
      expect(third).not.toBe(first);
      expect(await third).toEqual({ sent: [], stuck: [], hubAway: false });
    });

    it('releases the lock after a hub-away stop', async () => {
      await store.enqueue(newEntry({ id: 'a' }));
      const send = scripted({ a: { reject: hubDown() } });
      const drain = createDrainer(store, send);
      expect((await drain()).hubAway).toBe(true);
      expect((await drain()).hubAway).toBe(true);
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('releases the lock when the store itself throws, and lets that error through', async () => {
      await store.enqueue(newEntry({ id: 'a' }));
      const broken: OutboxStore = {
        ...store,
        remove: () => Promise.reject(new Error('disk gone')),
      };
      const send = scripted({ a: { body: {} } });
      const drain = createDrainer(broken, send);

      await expect(drain()).rejects.toThrow('disk gone');
      await expect(drain()).rejects.toThrow('disk gone');
      expect(send).toHaveBeenCalledTimes(2);
    });
  });
});
