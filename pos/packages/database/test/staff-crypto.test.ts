import { describe, expect, it } from 'vitest';
import { hashPin, newPairingCode, newToken, tokenHash, verifyPin } from '../src/staff/crypto';

describe('staff credentials (M3-T02)', () => {
  it('hashes PINs with a fresh salt and verifies only the right PIN', async () => {
    const a = await hashPin('1234');
    const b = await hashPin('1234');
    expect(a).not.toBe(b);
    expect(a.startsWith('scrypt$16384$8$1$')).toBe(true);
    expect(await verifyPin('1234', a)).toBe(true);
    expect(await verifyPin('1234', b)).toBe(true);
    expect(await verifyPin('1235', a)).toBe(false);
    expect(await verifyPin('', a)).toBe(false);
  });

  it('rejects malformed stored hashes instead of throwing', async () => {
    expect(await verifyPin('1234', 'plain:1234')).toBe(false);
    expect(await verifyPin('1234', 'scrypt$x$8$1$AAAA$BBBB')).toBe(false);
    expect(await verifyPin('1234', '')).toBe(false);
  });

  it('mints opaque tokens and six-digit pairing codes', () => {
    const t = newToken();
    expect(t).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(newToken()).not.toBe(t);
    expect(tokenHash(t)).toMatch(/^[0-9a-f]{64}$/);
    expect(tokenHash(t)).toBe(tokenHash(t));
    for (let i = 0; i < 20; i++) expect(newPairingCode()).toMatch(/^\d{6}$/);
  });
});
