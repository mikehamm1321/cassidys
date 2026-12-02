import { expect, it } from 'vitest';
import { DeliveryPreviewRequestSchema, DeliveryPreviewSchema } from '../src';
it('accepts only a target revision, never caller-selected zones or coordinates', () => {
  expect(DeliveryPreviewRequestSchema.safeParse({ expectedRevision: 2 }).success).toBe(true);
  expect(
    DeliveryPreviewRequestSchema.safeParse({
      expectedRevision: 2,
      zoneId: 'cheaper',
      coordinates: { latitude: 1, longitude: 1 },
    }).success,
  ).toBe(false);
});
it('requires explicit unavailable pricing instead of an invented zero-price quote', () => {
  const blocked = {
    orderId: '11111111-1111-4111-8111-111111111111',
    orderRevision: 2,
    menuVersionId: '22222222-2222-4222-8222-222222222222',
    checkedAt: '2026-11-08T20:00:00Z',
    eligibility: { status: 'BLOCKED', reason: 'ADDRESS_REQUIRED' },
    location: null,
    quote: null,
    notices: [],
  };
  expect(DeliveryPreviewSchema.safeParse(blocked).success).toBe(true);
  expect(
    DeliveryPreviewSchema.safeParse({ ...blocked, quote: { ok: true, totalCents: 0 } }).success,
  ).toBe(false);
});
