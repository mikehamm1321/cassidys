import { describe, expect, it, vi } from 'vitest';
import { createHubSend } from '../src/support/hubSend';

describe('createHubSend', () => {
  it('posts JSON on the same origin with the device token header only', async () => {
    const fetch = vi.fn(() => Promise.resolve({ status: 204 }));
    sessionStorage.setItem('cassidys.pos.staffToken', 'staff_secret');
    const send = createHubSend({ deviceToken: () => 'dev_tok', fetch });
    await expect(send('/v1/screens/check-in', { a: 1 }, { keepalive: true })).resolves.toEqual({
      status: 204,
    });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/v1/screens/check-in');
    expect(init.method).toBe('POST');
    expect(init.keepalive).toBe(true);
    expect(init.body).toBe('{"a":1}');
    expect(init.headers).toEqual({
      'content-type': 'application/json',
      'x-device-token': 'dev_tok',
    });
    expect(JSON.stringify(init)).not.toContain('staff_secret');
    sessionStorage.clear();
  });

  it('an unpaired screen sends nothing and answers 0', async () => {
    const fetch = vi.fn(() => Promise.resolve({ status: 204 }));
    const send = createHubSend({ deviceToken: () => undefined, fetch });
    await expect(send('/v1/client-errors', {}, { keepalive: false })).resolves.toEqual({
      status: 0,
    });
    const throwing = createHubSend({
      deviceToken: () => {
        throw new Error('storage denied');
      },
      fetch,
    });
    await expect(throwing('/v1/client-errors', {}, { keepalive: false })).resolves.toEqual({
      status: 0,
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});
