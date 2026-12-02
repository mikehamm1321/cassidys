import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEVICE, STAFF, SIGNED_OUT, mine, request, start } from '../src/api';
beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});
it('emits denial even when token removal fails', async () => {
  const signal = vi.fn();
  window.addEventListener(SIGNED_OUT, signal);
  try {
    sessionStorage.setItem(STAFF, 'synthetic-staff');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{}', { status: 401 })));
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
      throw new Error('storage unavailable');
    });
    await expect(request('GET', '/v1/dispatch/mine')).rejects.toThrow();
    expect(signal).toHaveBeenCalledTimes(1);
  } finally {
    window.removeEventListener(SIGNED_OUT, signal);
  }
});
afterEach(() => {
  vi.unstubAllGlobals();
});
it('sends credentials only to hub paths and preserves a command key', async () => {
  const fetcher = vi.fn().mockResolvedValue(new Response('{}'));
  vi.stubGlobal('fetch', fetcher);
  localStorage.setItem(DEVICE, 'synthetic-device');
  sessionStorage.setItem(STAFF, 'synthetic-staff');
  await request('POST', '/v1/dispatch/commands', { type: 'RETURN' }, 'original-key');
  expect(fetcher).toHaveBeenCalledWith(
    '/v1/dispatch/commands',
    expect.objectContaining({
      cache: 'no-store',
      headers: expect.objectContaining({
        authorization: 'Bearer synthetic-staff',
        'x-device-token': 'synthetic-device',
        'idempotency-key': 'original-key',
      }) as unknown,
    }),
  );
  await expect(request('GET', 'https://outside.test/v1/dispatch/mine')).rejects.toThrow(
    'same-origin',
  );
  expect(fetcher).toHaveBeenCalledTimes(1);
});
it('locks on malformed denied responses before attempting JSON and preserves a newer staff session', async () => {
  const signal = vi.fn();
  window.addEventListener(SIGNED_OUT, signal);
  try {
    sessionStorage.setItem(STAFF, 'synthetic-old');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('not json', { status: 403 })));
    await expect(request('GET', '/v1/dispatch/mine')).rejects.toThrow('could not be read');
    expect(signal).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(STAFF)).toBeNull();
    sessionStorage.setItem(STAFF, 'synthetic-old');
    vi.stubGlobal(
      'fetch',
      vi.fn().mockImplementation(() => {
        sessionStorage.setItem(STAFF, 'synthetic-new');
        return Promise.resolve(new Response('{}', { status: 401 }));
      }),
    );
    await expect(request('GET', '/v1/dispatch/mine')).rejects.toThrow();
    expect(signal).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(STAFF)).toBe('synthetic-new');
  } finally {
    window.removeEventListener(SIGNED_OUT, signal);
  }
});
it('reads an older hub that answers only { active } as no planned run and no line', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ active: null }))));
  await expect(mine()).resolves.toEqual({ active: null, next: null, line: null });
});
it('reads a newer hub with a place in line', async () => {
  vi.stubGlobal(
    'fetch',
    vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ active: null, next: null, line: { number: 2, of: 3 } })),
      ),
  );
  await expect(mine()).resolves.toEqual({ active: null, next: null, line: { number: 2, of: 3 } });
});
it('sends START to the plan commands with its key', async () => {
  const fetcher = vi
    .fn()
    .mockResolvedValue(
      new Response(
        JSON.stringify({ ok: true, runId: '00000000-0000-4000-8000-0000000000bb', runVersion: 1 }),
      ),
    );
  vi.stubGlobal('fetch', fetcher);
  const command = {
    type: 'START' as const,
    shiftId: '00000000-0000-4000-8000-0000000000aa',
    expectedVersion: 2,
    runId: '00000000-0000-4000-8000-0000000000bb',
    foodInHand: false,
  };
  await start({ key: '00000000-0000-4000-8000-0000000000cc', command });
  expect(fetcher).toHaveBeenCalledWith(
    '/v1/dispatch/plan-commands',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify(command),
      headers: expect.objectContaining({
        'idempotency-key': '00000000-0000-4000-8000-0000000000cc',
      }) as unknown,
    }),
  );
});
