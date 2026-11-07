import { describe, expect, it } from 'vitest';
import { fakeClock } from '@cassidys/testing';
import { backoffMs, OutboxWorker } from '../src/outbox/worker';
import type { OutboxQueue } from '../src/outbox/queue';

describe('backoffMs', () => {
  it('doubles from the base and caps at max', () => {
    const policy = { baseMs: 1000, maxMs: 60_000 };
    expect([1, 2, 3, 4, 5, 6, 7, 8].map((a) => backoffMs(a, policy))).toEqual([
      1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000,
    ]);
    expect(backoffMs(0, policy)).toBe(1000);
  });
});

describe('OutboxWorker.resolveHandler', () => {
  it('prefers exact topic, then prefix, then wildcard', () => {
    const worker = new OutboxWorker({
      queue: {} as OutboxQueue,
      clock: fakeClock(),
      workerId: 'w',
    });
    const exact = (): void => undefined;
    const prefix = (): void => undefined;
    const any = (): void => undefined;
    worker.register('orders.loc_1', exact).register('orders', prefix).register('*', any);
    expect(worker.resolveHandler('orders.loc_1')).toBe(exact);
    expect(worker.resolveHandler('orders.loc_2')).toBe(prefix);
    expect(worker.resolveHandler('print.kitchen')).toBe(any);
  });

  it('returns undefined when nothing matches', () => {
    const worker = new OutboxWorker({
      queue: {} as OutboxQueue,
      clock: fakeClock(),
      workerId: 'w',
    });
    expect(worker.resolveHandler('cloud.sync')).toBeUndefined();
  });
});
