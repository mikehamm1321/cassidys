import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { EVENT_COALESCE_MS, useDraftOrdersWatch } from '../src/shell/useAiOrdersWaiting';
import { listOrders } from '../src/api';

/** Job 7 (w84): live order events no longer make every terminal ask for 500 orders each time. */
vi.mock('../src/api', () => ({ listOrders: vi.fn() }));

const waiting = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    id: `o-${String(i)}`,
    channel: 'AI_PHONE',
    createdAt: '2026-11-15T18:00:00.000Z',
  }));

beforeEach(() => {
  vi.useFakeTimers();
  vi.mocked(listOrders).mockResolvedValue(waiting(1) as never);
});
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

const flush = () => act(() => vi.advanceTimersByTimeAsync(0));

it('a burst of 20 order events within a second makes one check', async () => {
  const hook = renderHook(({ key }) => useDraftOrdersWatch('AI_PHONE', true, key), {
    initialProps: { key: 0 },
  });
  await flush();
  expect(listOrders).toHaveBeenCalledTimes(1); // the first look on sign-in
  vi.mocked(listOrders).mockResolvedValue(waiting(2) as never);
  for (let key = 1; key <= 20; key += 1) {
    hook.rerender({ key });
    await act(() => vi.advanceTimersByTimeAsync(40));
  }
  await act(() => vi.advanceTimersByTimeAsync(EVENT_COALESCE_MS));
  expect(listOrders).toHaveBeenCalledTimes(2);
  expect(hook.result.current.count).toBe(2);
});

it('an event while a check is on its way is checked again once that answer is in', async () => {
  let answer: (rows: Awaited<ReturnType<typeof listOrders>>) => void = () => undefined;
  const hook = renderHook(({ key }) => useDraftOrdersWatch('AI_PHONE', true, key), {
    initialProps: { key: 0 },
  });
  await flush();
  vi.mocked(listOrders).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  hook.rerender({ key: 1 });
  await act(() => vi.advanceTimersByTimeAsync(EVENT_COALESCE_MS));
  expect(listOrders).toHaveBeenCalledTimes(2);
  hook.rerender({ key: 2 });
  await act(() => vi.advanceTimersByTimeAsync(EVENT_COALESCE_MS));
  expect(listOrders).toHaveBeenCalledTimes(2); // still waiting on the second
  vi.mocked(listOrders).mockResolvedValue(waiting(3) as never);
  await act(async () => {
    answer(waiting(2) as never);
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(listOrders).toHaveBeenCalledTimes(3);
  expect(hook.result.current.count).toBe(3);
});

it('no pending check fires after sign-out', async () => {
  const hook = renderHook(({ key, active }) => useDraftOrdersWatch('AI_PHONE', active, key), {
    initialProps: { key: 0, active: true },
  });
  await flush();
  hook.rerender({ key: 1, active: true });
  hook.rerender({ key: 1, active: false });
  await act(() => vi.advanceTimersByTimeAsync(EVENT_COALESCE_MS * 2));
  expect(listOrders).toHaveBeenCalledTimes(1);
});
