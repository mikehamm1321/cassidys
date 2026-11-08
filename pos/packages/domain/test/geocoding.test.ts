import { describe, expect, it } from 'vitest';
import { addressCacheKey, geocodingAddress } from '../src/customers/geocoding';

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
  it('does not reuse coordinates after any address component changes', () => {
    const input = geocodingAddress(address),
      key = addressCacheKey(input);
    for (const [field, value] of [
      ['line1', '101 Test Street'],
      ['line2', 'Apt 3'],
      ['city', 'Elsewhere'],
      ['region', 'NV'],
      ['postalCode', '95001'],
      ['country', 'CA'],
    ] as const)
      expect(addressCacheKey({ ...input, [field]: value })).not.toBe(key);
  });
});
