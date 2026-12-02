import { describe, expect, it } from 'vitest';
import {
  AddressSuggestRequestSchema,
  AddressSuggestResponseSchema,
  AddressSuggestionSchema,
} from '../src/address-suggest';

describe('address suggestion contract (wave 11)', () => {
  it('takes only the typed text, trimmed, of at least four characters', () => {
    expect(AddressSuggestRequestSchema.parse({ text: '  100 Syn  ' })).toEqual({ text: '100 Syn' });
    expect(AddressSuggestRequestSchema.safeParse({ text: '10 ' }).success).toBe(false);
    expect(AddressSuggestRequestSchema.safeParse({ text: 'x'.repeat(201) }).success).toBe(false);
    expect(AddressSuggestRequestSchema.safeParse({ text: '100 S\u0000' }).success).toBe(false);
  });

  it('refuses anything personal sent beside the text', () => {
    for (const extra of [
      { customerId: '019a4b2c-0000-7000-8000-000000000101' },
      { name: 'Synthetic Person' },
      { phone: '+18315550100' },
      { notes: 'gate code' },
      { latitude: 1, longitude: 2 },
    ])
      expect(
        AddressSuggestRequestSchema.safeParse({ text: '100 Synthetic', ...extra }).success,
      ).toBe(false);
  });

  it('returns structured fields, coordinates optional, at most five', () => {
    const one = {
      line1: '100 Synthetic Street',
      city: 'Testville',
      region: 'CA',
      postalCode: '95000',
    };
    expect(AddressSuggestionSchema.parse(one)).toEqual(one);
    expect(
      AddressSuggestionSchema.parse({ ...one, coordinates: { latitude: 36.9, longitude: -121.7 } }),
    ).toMatchObject({ coordinates: { latitude: 36.9 } });
    expect(AddressSuggestionSchema.safeParse({ ...one, line1: '' }).success).toBe(false);
    expect(AddressSuggestionSchema.safeParse({ ...one, raw: 'provider blob' }).success).toBe(false);
    expect(
      AddressSuggestionSchema.safeParse({ ...one, coordinates: { latitude: 91, longitude: 0 } })
        .success,
    ).toBe(false);
    expect(
      AddressSuggestResponseSchema.safeParse({ status: 'OK', suggestions: Array(6).fill(one) })
        .success,
    ).toBe(false);
    expect(AddressSuggestResponseSchema.parse({ status: 'NOT_CONFIGURED' })).toEqual({
      status: 'NOT_CONFIGURED',
    });
  });
});
