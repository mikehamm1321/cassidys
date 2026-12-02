import { describe, expect, it } from 'vitest';
import {
  ItemAvailabilityParamsSchema,
  ModifierAvailabilityParamsSchema,
  SetAvailabilityRequestSchema,
  SetItemAvailabilityRequestSchema,
  SetItemAvailabilityResponseSchema,
  SetModifierAvailabilityResponseSchema,
  SetSizeAvailabilityResponseSchema,
  SizeAvailabilityParamsSchema,
  VariantSchema,
  variantAvailable,
  variantTappedOut,
} from '../src';

describe('item availability contract (M8-T08b)', () => {
  it('takes exactly { available } and nothing else', () => {
    expect(SetItemAvailabilityRequestSchema.parse({ available: false })).toEqual({
      available: false,
    });
    expect(SetItemAvailabilityRequestSchema.safeParse({}).success).toBe(false);
    expect(SetItemAvailabilityRequestSchema.safeParse({ available: 'no' }).success).toBe(false);
    expect(
      SetItemAvailabilityRequestSchema.safeParse({ available: true, priceCents: 1 }).success,
    ).toBe(false);
  });

  it('takes a menu id as the item, not free text', () => {
    expect(ItemAvailabilityParamsSchema.safeParse({ itemId: 'combination' }).success).toBe(true);
    expect(ItemAvailabilityParamsSchema.safeParse({ itemId: 'Not An Id' }).success).toBe(false);
  });

  it('answers with the item, its state, the version and whether anything changed', () => {
    const answer = {
      itemId: 'combination',
      available: false,
      menuVersionId: '018f3b7a-1c2d-7e3f-8a4b-5c6d7e8f9a0b',
      version: 7,
      changed: true,
    };
    expect(SetItemAvailabilityResponseSchema.parse(answer)).toEqual(answer);
    expect(SetItemAvailabilityResponseSchema.safeParse({ ...answer, extra: 1 }).success).toBe(
      false,
    );
    expect(SetItemAvailabilityResponseSchema.safeParse({ ...answer, version: 0 }).success).toBe(
      false,
    );
  });
});

describe('topping and size availability contract (Q-80)', () => {
  it('takes an optional manager approval, and still nothing else', () => {
    const overrideId = '018f3b7a-1c2d-7e3f-8a4b-5c6d7e8f9a0b';
    expect(SetAvailabilityRequestSchema.parse({ available: false, overrideId })).toEqual({
      available: false,
      overrideId,
    });
    expect(
      SetAvailabilityRequestSchema.safeParse({ available: false, overrideId: 'x' }).success,
    ).toBe(false);
    expect(SetAvailabilityRequestSchema.safeParse({ available: false, pin: '1234' }).success).toBe(
      false,
    );
  });

  it('names a topping by its id and a size by its size key', () => {
    expect(ModifierAvailabilityParamsSchema.safeParse({ modifierId: 'mushrooms' }).success).toBe(
      true,
    );
    expect(SizeAvailabilityParamsSchema.safeParse({ sizeKey: 'large' }).success).toBe(true);
    expect(SizeAvailabilityParamsSchema.safeParse({ sizeKey: 'Large Dough' }).success).toBe(false);
  });

  it('answers a size with the items that carry it', () => {
    const answer = {
      sizeKey: 'large',
      available: false,
      menuVersionId: '018f3b7a-1c2d-7e3f-8a4b-5c6d7e8f9a0b',
      version: 3,
      changed: true,
      itemIds: ['pizza_cheese', 'combination'],
    };
    expect(SetSizeAvailabilityResponseSchema.parse(answer)).toEqual(answer);
    const { itemIds: _dropped, sizeKey: _key, ...rest } = answer;
    expect(
      SetModifierAvailabilityResponseSchema.parse({ ...rest, modifierId: 'mushrooms' }),
    ).toEqual({ ...rest, modifierId: 'mushrooms' });
  });
});

describe('size flag on a menu variant (Q-80)', () => {
  const base = { id: 'large', sizeKey: 'large', name: 'Large', priceCents: 1599 };

  it('an old variant without the flag parses unchanged and means in stock', () => {
    const parsed = VariantSchema.parse(base);
    expect('available' in parsed).toBe(false);
    expect(variantAvailable(parsed)).toBe(true);
  });

  it('the one-tap mark: only with it is an out size the tap`s to bring back (R-89)', () => {
    const tapped = VariantSchema.parse({ ...base, available: false, soldOutByTap: true });
    expect(tapped.soldOutByTap).toBe(true);
    expect(variantTappedOut(tapped)).toBe(true);
    // Off in the back office: no mark.
    expect(variantTappedOut(VariantSchema.parse({ ...base, available: false }))).toBe(false);
    // A mark left on a size that is selling means nothing.
    expect(variantTappedOut(VariantSchema.parse({ ...base, soldOutByTap: true }))).toBe(false);
    expect(variantTappedOut(VariantSchema.parse(base))).toBe(false);
    expect('soldOutByTap' in VariantSchema.parse(base)).toBe(false);
    expect(VariantSchema.safeParse({ ...base, soldOutByTap: false }).success).toBe(false);
  });

  it('false means sold out; true is in stock', () => {
    expect(variantAvailable(VariantSchema.parse({ ...base, available: false }))).toBe(false);
    expect(variantAvailable(VariantSchema.parse({ ...base, available: true }))).toBe(true);
    expect(VariantSchema.safeParse({ ...base, available: 'no' }).success).toBe(false);
  });
});
