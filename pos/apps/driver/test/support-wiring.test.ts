import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClientErrorBatchSchema, ScreenCheckInSchema } from '@cassidys/contracts';
import { DEVICE } from '../src/api';
import { supportReporter } from '../src/support';

// Support S0 wiring: this app's reporter uses its own device token, name and screen.
describe('support reporter wiring', () => {
  afterEach(() => {
    supportReporter.stop();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('checks in and reports a crash with this screen token, and nothing without pairing', async () => {
    vi.useFakeTimers();
    const fetch = vi.fn((_url: string, _init: { body: string; headers: unknown }) =>
      Promise.resolve({ status: 204 }),
    );
    vi.stubGlobal('fetch', fetch);
    supportReporter.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).not.toHaveBeenCalled();
    supportReporter.stop();

    localStorage.setItem(DEVICE, 'device_token_123456');
    supportReporter.start();
    supportReporter.crash(new Error('render failed'), '\n    at App');
    await vi.advanceTimersByTimeAsync(0);
    const [checkIn, crash] = fetch.mock.calls;
    expect(checkIn?.[0]).toBe('/v1/screens/check-in');
    expect(ScreenCheckInSchema.parse(JSON.parse(checkIn?.[1].body ?? ''))).toMatchObject({
      app: 'DRIVER',
      closing: false,
    });
    expect(crash?.[0]).toBe('/v1/client-errors');
    expect(crash?.[1].headers).toEqual({
      'content-type': 'application/json',
      'x-device-token': 'device_token_123456',
    });
    const [report] = ClientErrorBatchSchema.parse(JSON.parse(crash?.[1].body ?? '')).reports;
    expect(report).toMatchObject({ app: 'DRIVER', kind: 'CRASH', screen: 'driver' });
  });
});
