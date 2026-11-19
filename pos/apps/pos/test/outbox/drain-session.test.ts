import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../../src/api/request';
import { createDrainer, memoryOutbox } from '../../src/outbox';
import type { OutboxEntry, OutboxStore } from '../../src/outbox';
import { newEntry } from './store-suite';

/**
 * Audit A7-01: a session that ended while the hub was away (idle limit, sign-out
 * elsewhere) is not the hub refusing the order. The queue waits for the next
 * sign-in instead of every order being marked stuck.
 */
describe('drain when the session has ended', () => {
  let store: OutboxStore;

  beforeEach(() => {
    store = memoryOutbox();
  });

  it.each([
    ['401 session expired', () => new ApiError(401, 'SESSION_EXPIRED', 'Your session timed out')],
    ['401 unauthenticated', () => new ApiError(401, 'UNAUTHENTICATED', 'Sign in')],
    [
      '403 permission denied',
      () => new ApiError(403, 'PERMISSION_DENIED', 'A manager needs to approve this'),
    ],
  ])('a %s stops the drain without marking anything stuck', async (_label, make) => {
    await store.enqueue(newEntry({ id: 'a', orderId: 'o1', kind: 'create' }));
    await store.enqueue(newEntry({ id: 'b', orderId: 'o2', kind: 'create' }));
    const send = vi.fn((_entry: OutboxEntry) => Promise.reject(make()));
    const onStuck = vi.fn();

    const report = await createDrainer(store, send)({ onStuck });

    expect(send).toHaveBeenCalledTimes(1);
    expect(report.stuck).toEqual([]);
    expect(report.sent).toEqual([]);
    expect(report.signInNeeded).toBe(true);
    expect(onStuck).not.toHaveBeenCalled();
    const left = await store.list();
    expect(left.map((e) => e.id)).toEqual(['a', 'b']);
    expect(left.every((e) => e.lastError === undefined)).toBe(true);

    // The next sign-in drains the same queue.
    const again = await createDrainer(store, () => Promise.resolve({}))();
    expect(again.sent.map((e) => e.id)).toEqual(['a', 'b']);
    expect(await store.count()).toBe(0);
  });

  it('a wrong manager PIN (401 PIN_INVALID) is still a refusal of that order', async () => {
    const a = await store.enqueue(newEntry({ id: 'a', orderId: 'o1' }));
    const send = () => Promise.reject(new ApiError(401, 'PIN_INVALID', 'Wrong PIN'));

    const report = await createDrainer(store, send)();

    expect(report.stuck).toEqual([a]);
    expect(report.signInNeeded).toBeUndefined();
  });

  it('an approval that no longer holds (403 APPROVAL_NOT_VALID) is still a refusal', async () => {
    const a = await store.enqueue(newEntry({ id: 'a', orderId: 'o1' }));
    const send = () =>
      Promise.reject(new ApiError(403, 'APPROVAL_NOT_VALID', 'That approval has expired'));

    const report = await createDrainer(store, send)();

    expect(report.stuck).toEqual([a]);
    expect((await store.get('a'))?.lastError).toMatchObject({ status: 403 });
  });
});
