import { describe, expect, it } from 'vitest';
import {
  ItemAvailabilityParamsSchema,
  SetItemAvailabilityRequestSchema,
  SetItemAvailabilityResponseSchema,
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
