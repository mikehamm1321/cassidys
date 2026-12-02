import { afterEach, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { usePrinterHealth } from '../src/shell/usePrinterHealth';
import { getPrintingHealth } from '../src/api/printing';
vi.mock('../src/api/printing', () => ({ getPrintingHealth: vi.fn() }));
const ready = {
  state: 'ok' as const,
  message: 'Printers ready',
  queued: 0,
  attention: 0,
  serverTime: '2030-01-01T10:00:00Z',
  printers: [],
};
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});
it('drops a previous green status on hub failure and recovers on the next poll', async () => {
  vi.useFakeTimers();
  vi.mocked(getPrintingHealth).mockResolvedValue(ready);
  const hook = renderHook(({ active }) => usePrinterHealth(active), {
    initialProps: { active: true },
  });
  await act(async () => {
    await Promise.resolve();
  });
  expect(hook.result.current.state).toBe('ok');
  vi.mocked(getPrintingHealth).mockRejectedValue(new Error('hub unavailable'));
  await act(() => vi.advanceTimersByTimeAsync(10000));
  expect(hook.result.current.state).toBe('unknown');
  expect(hook.result.current.message).toContain('hub connection');
  vi.mocked(getPrintingHealth).mockResolvedValue(ready);
  await act(() => vi.advanceTimersByTimeAsync(10000));
  expect(hook.result.current.state).toBe('ok');
  hook.rerender({ active: false });
  expect(hook.result.current.state).toBe('unknown');
});
it('aborts a stalled health read and never shows a healthy device from a missing response', async () => {
  vi.useFakeTimers();
  let aborted = false;
  vi.mocked(getPrintingHealth).mockImplementation(
    (signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => {
          aborted = true;
          reject(new Error('timeout'));
        });
      }),
  );
  const hook = renderHook(() => usePrinterHealth(true));
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(aborted).toBe(true);
  expect(hook.result.current.state).toBe('unknown');
});
