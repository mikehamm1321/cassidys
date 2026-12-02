import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';
import { getRegister } from '../src/api/register';
import { useRegisterDrawer } from '../src/register/useRegisterDrawer';

vi.mock('../src/api/register', () => ({ getRegister: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.useRealTimers();
});

it('recovers the drawer button after the first hub lookup fails', async () => {
  vi.useFakeTimers();
  vi.mocked(getRegister)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({
      drawer: { printerId: 'printer', printerName: 'Receipt', usable: true },
    });
  const { result } = renderHook(() => useRegisterDrawer('session', false));
  await act(() => Promise.resolve());
  expect(result.current.ready).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(result.current.ready).toBe(true);
  expect(getRegister).toHaveBeenCalledTimes(2);
});

it('cancels pending lookup retries when the session ends', async () => {
  vi.useFakeTimers();
  vi.mocked(getRegister).mockRejectedValue(new Error('offline'));
  const { rerender } = renderHook<
    ReturnType<typeof useRegisterDrawer>,
    { session: string | undefined }
  >(({ session }: { session: string | undefined }) => useRegisterDrawer(session, false), {
    initialProps: { session: 'session' },
  });
  await act(() => Promise.resolve());
  rerender({ session: undefined });
  await act(() => vi.advanceTimersByTimeAsync(5000));
  expect(getRegister).toHaveBeenCalledTimes(1);
});
