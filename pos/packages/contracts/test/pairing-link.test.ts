import { describe, expect, it } from 'vitest';
import {
  pairingLinkHash,
  splitPairingHash,
  takePairingCode,
  type PairingLinkWindow,
} from '../src/pairing-link';

function fakeWindow(hash: string, search = ''): PairingLinkWindow & { replaced: string[] } {
  const replaced: string[] = [];
  return {
    replaced,
    location: { hash, pathname: '/admin/', search },
    history: {
      state: { kept: true },
      replaceState(_data, _unused, url) {
        replaced.push(url);
      },
    },
  };
}

describe('the pairing link', () => {
  it('puts the code after the #, beside a part that is already there', () => {
    expect(pairingLinkHash('123456')).toBe('#pair=123456');
    expect(pairingLinkHash('123456', '#')).toBe('#pair=123456');
    expect(pairingLinkHash('123456', '#reports')).toBe('#reports&pair=123456');
  });

  it('reads back what it wrote and leaves the rest of the address part', () => {
    expect(splitPairingHash('#pair=123456')).toEqual({ code: '123456', rest: '' });
    expect(splitPairingHash('#reports&pair=123456')).toEqual({ code: '123456', rest: '#reports' });
    expect(splitPairingHash('#pair=042917&editor')).toEqual({ code: '042917', rest: '#editor' });
  });

  it('leaves an address without a pairing part alone', () => {
    expect(splitPairingHash('')).toEqual({ code: undefined, rest: '' });
    expect(splitPairingHash('#reports')).toEqual({ code: undefined, rest: '#reports' });
    expect(splitPairingHash('#repair=123456')).toEqual({ code: undefined, rest: '#repair=123456' });
  });

  it('takes nothing but six digits as a code, and still drops the part', () => {
    for (const bad of ['12345', '1234567', '12345a', '', ' 123456', '123456 '])
      expect(splitPairingHash(`#reports&pair=${bad}`)).toEqual({
        code: undefined,
        rest: '#reports',
      });
  });

  it('takes the code out of the address and the history entry as it reads it', () => {
    const win = fakeWindow('#reports&pair=123456', '?x=1');
    expect(takePairingCode(win)).toBe('123456');
    expect(win.replaced).toEqual(['/admin/?x=1#reports']);
    const bare = fakeWindow('#pair=123456');
    expect(takePairingCode(bare)).toBe('123456');
    expect(bare.replaced).toEqual(['/admin/']);
  });

  it('drops an unusable code from the address too, and touches nothing without one', () => {
    const bad = fakeWindow('#pair=12ab');
    expect(takePairingCode(bad)).toBeUndefined();
    expect(bad.replaced).toEqual(['/admin/']);
    const none = fakeWindow('#reports');
    expect(takePairingCode(none)).toBeUndefined();
    expect(none.replaced).toEqual([]);
  });
});
