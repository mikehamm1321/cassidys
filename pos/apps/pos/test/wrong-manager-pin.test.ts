import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError, managerOverride, onSignedOut, setStaffToken } from '../src/api';
import { request } from '../src/api/request';

/**
 * Seen on the dev hub, 2026-11-14: a cashier asked for a 20% discount, the manager mistyped
 * the PIN, and the terminal signed the cashier out with the order open. A wrong PIN on an
 * approval is the manager's mistake, not the end of the cashier's session.
 */
const respond = (status: number, code: string, message: string) =>
  vi.fn(() =>
    Promise.resolve(
      new Response(JSON.stringify({ error: { code, message, retryable: false } }), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
    ),
  );

describe('a wrong manager PIN', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    setStaffToken(undefined);
  });

  it('is refused without ending the session of the person signed in', async () => {
    setStaffToken('session-token');
    const signedOut = vi.fn();
    const stop = onSignedOut(signedOut);
    vi.stubGlobal('fetch', respond(401, 'PIN_INVALID', 'Wrong PIN'));
    const refused = await managerOverride('000000', 'DISCOUNT_OVER_LIMIT', 'a discount').catch(
      (e: unknown) => e,
    );
    expect(refused).toBeInstanceOf(ApiError);
    expect((refused as ApiError).code).toBe('PIN_INVALID');
    expect(signedOut).not.toHaveBeenCalled();
    stop();
  });

  it('a session that really ended still returns the terminal to the PIN screen', async () => {
    setStaffToken('session-token');
    const signedOut = vi.fn();
    const stop = onSignedOut(signedOut);
    vi.stubGlobal('fetch', respond(401, 'UNAUTHENTICATED', 'Sign in again'));
    await request('GET', '/v1/orders').catch(() => undefined);
    await managerOverride('000000', 'DISCOUNT_OVER_LIMIT', 'a discount').catch(() => undefined);
    expect(signedOut).toHaveBeenCalledTimes(2);
    stop();
  });
});
