import { describe, expect, it } from 'vitest';
import {
  UNRESOLVED_GEOCODE_FRESH_SECONDS,
  addressCacheKey,
  addressCacheKeysForErasure,
  geocodeFreshForSeconds,
  geocodingAddress,
} from '../src/customers/geocoding';

const address = {
  id: '019a4b2c-0000-7000-8000-000000000201',
  label: 'Home',
  line1: ' 100  Test Street ',
  line2: 'Apt 2',
  city: 'Testville',
  region: 'CA',
  postalCode: '95000',
  country: 'US',
  instructions: 'Private door note',
  primary: true,
};
describe('geocoding address identity', () => {
  it('sends only address fields and treats spacing/case changes as the same address', () => {
    const input = geocodingAddress(address);
    expect(Object.keys(input).sort()).toEqual([
      'city',
      'country',
      'line1',
      'line2',
      'postalCode',
      'region',
    ]);
    expect(JSON.stringify(input)).not.toContain('Private');
    expect(addressCacheKey(input)).toBe(
      addressCacheKey({ ...input, line1: '100 test STREET', city: 'TESTVILLE' }),
    );
  });
  it('does not reuse coordinates after any street address component changes', () => {
    const input = geocodingAddress(address),
      key = addressCacheKey(input);
    for (const [field, value] of [
      ['line1', '101 Test Street'],
      ['city', 'Elsewhere'],
      ['region', 'NV'],
      ['postalCode', '95001'],
      ['country', 'CA'],
    ] as const)
      expect(addressCacheKey({ ...input, [field]: value })).not.toBe(key);
  });
  // N-9 (review B2): the unit is never sent to the provider, so one building is one lookup.
  it('gives every unit of one street address the same key', () => {
    const input = geocodingAddress(address);
    const key = addressCacheKey(input);
    expect(addressCacheKey({ ...input, line2: 'Apt 3' })).toBe(key);
    expect(addressCacheKey({ ...input, line2: '' })).toBe(key);
  });
  it('keeps the key of an address without a unit exactly as it was before N-9', () => {
    // Rows stored earlier for an address with no unit are found again: the old key had the
    // (empty) unit in second place, and so does the new one.
    const input = geocodingAddress({ ...address, line2: '' });
    expect(addressCacheKey(input)).toBe(
      JSON.stringify(['100 test street', '', 'testville', 'ca', '95000', 'us']),
    );
  });
  it('erases both the street key and the key an older hub stored with the unit', () => {
    const input = geocodingAddress(address);
    expect(addressCacheKeysForErasure(input)).toEqual([
      addressCacheKey(input),
      JSON.stringify(['100 test street', 'apt 2', 'testville', 'ca', '95000', 'us']),
    ]);
    // Without a unit the two are one.
    expect(addressCacheKeysForErasure({ ...input, line2: ' ' })).toEqual([addressCacheKey(input)]);
  });
});

describe('how long a stored answer stays fresh (N-9, review B1)', () => {
  it('keeps a located address as long as the provider allows', () => {
    const match = {
      kind: 'MATCH',
      coordinates: { latitude: 1, longitude: 1 },
      precision: 'ROOFTOP',
    } as const;
    expect(geocodeFreshForSeconds(match, 31_536_000)).toBe(31_536_000);
  });
  it.each(['NO_MATCH', 'AMBIGUOUS'] as const)('keeps %s for one day at most', (kind) => {
    expect(UNRESOLVED_GEOCODE_FRESH_SECONDS).toBe(86_400);
    expect(geocodeFreshForSeconds({ kind }, 31_536_000)).toBe(86_400);
    // Never longer than the provider itself allows.
    expect(geocodeFreshForSeconds({ kind }, 60)).toBe(60);
  });
});
