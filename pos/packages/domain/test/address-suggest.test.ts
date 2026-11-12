import { describe, expect, it } from 'vitest';
import { addressSuggestQuery, shapeSuggestions } from '../src/customers/address-suggest';

const street = (n: number) => ({
  line1: `${String(n)} Synthetic Street`,
  city: 'Testville',
  region: 'CA',
  postalCode: '95000',
});

describe('address suggestion port (wave 11)', () => {
  it('builds a query of the typed text, the shop bias, the country and a limit only', () => {
    const query = addressSuggestQuery('  100 Synth ', { latitude: 36.9, longitude: -121.7 });
    expect(query).toEqual({
      text: '100 Synth',
      near: { latitude: 36.9, longitude: -121.7 },
      country: 'US',
      limit: 5,
    });
    expect(Object.isFrozen(query)).toBe(true);
    expect(Object.keys(addressSuggestQuery('100 Synth'))).toEqual(['text', 'country', 'limit']);
    // A broken bias is left out, not sent.
    expect(addressSuggestQuery('100 Synth', { latitude: 200, longitude: 0 }).near).toBeUndefined();
    expect(() => addressSuggestQuery('10')).toThrow();
  });

  it('keeps clean structured results, drops junk and repeats, and caps at five', () => {
    const shaped = shapeSuggestions([
      null,
      'a string',
      { city: 'No street' },
      { ...street(1), providerId: 'xyz', raw: { secret: 1 } },
      street(1),
      { ...street(2), coordinates: { latitude: 99, longitude: 0 } },
      { ...street(3), coordinates: { latitude: 36.9, longitude: -121.7 } },
      street(4),
      street(5),
      street(6),
      street(7),
    ]);
    expect(shaped).toHaveLength(5);
    expect(shaped[0]).toEqual(street(1));
    expect(shaped[1]).toEqual(street(2));
    expect(shaped[2]).toEqual({ ...street(3), coordinates: { latitude: 36.9, longitude: -121.7 } });
    expect(shaped.map((s) => s.line1)).not.toContain('7 Synthetic Street');
  });
});
