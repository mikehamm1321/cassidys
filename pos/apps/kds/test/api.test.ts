import { afterEach, expect, it, vi } from 'vitest';
import { DEVICE, STAFF, request, HubError } from '../src/api';
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});
it('sends paired credentials and the original event key with JSON only for a body', async () => {
  localStorage.setItem(DEVICE, 'dev-device');
  sessionStorage.setItem(STAFF, 'dev-staff');
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response('{}'));
  vi.stubGlobal('fetch', fetcher);
  await request('POST', '/v1/kitchen/events', { action: 'BUMP' }, 'original-key');
  expect(fetcher).toHaveBeenCalledWith(
    '/v1/kitchen/events',
    expect.objectContaining<RequestInit>({
      body: '{"action":"BUMP"}',
    }),
  );
  expect(fetcher.mock.calls[0]?.[1]?.headers).toMatchObject({
    'idempotency-key': 'original-key',
    'x-device-token': 'dev-device',
    authorization: 'Bearer dev-staff',
    'content-type': 'application/json',
  });
  fetcher.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await request('POST', '/v1/auth/logout')).toBeUndefined();
  expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get('content-type')).toBeNull();
});
it('ends an expired session but does not turn a wrong PIN into a sign-out event', async () => {
  const ended = vi.fn();
  window.addEventListener('kds-signed-out', ended);
  try {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { code: 'EXPIRED', message: 'Sign in again' } }), {
            status: 401,
          }),
        ),
      ),
    );
    await expect(request('GET', '/v1/kitchen/stations')).rejects.toBeInstanceOf(HubError);
    expect(ended).toHaveBeenCalledTimes(1);
    await expect(request('POST', '/v1/auth/pin', { pin: '0000' })).rejects.toBeInstanceOf(HubError);
    expect(ended).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener('kds-signed-out', ended);
  }
});
it('reports a plain hub error for empty proxy failures and malformed success replies', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 502 }))
      .mockResolvedValueOnce(new Response('<html>unexpected</html>')),
  );
  await expect(request('GET', '/v1/kitchen/stations')).rejects.toMatchObject({
    status: 502,
    message: 'Hub unavailable. Check the connection and retry.',
  });
  await expect(request('POST', '/v1/kitchen/events', {})).rejects.toMatchObject({
    status: 502,
    code: 'UNREADABLE_RESPONSE',
  });
});
