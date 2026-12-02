import { expect, it } from 'vitest';
import { OrderSnapshotSchema } from '../src';
const draft = {
  id: '11111111-1111-4111-8111-111111111111',
  locationId: 'synthetic',
  revision: 1,
  channel: 'COUNTER',
  fulfillment: { type: 'DELIVERY' },
  fulfillmentStatus: 'DRAFT',
  paymentStatus: 'UNPAID',
  displayNumber: null,
  businessDate: null,
  submittedAt: null,
  cart: { lines: [], couponCodes: [] },
  menuVersionId: '22222222-2222-4222-8222-222222222222',
  quote: {
    ok: false,
    errors: [{ code: 'OUT_OF_ZONE', message: 'Select a delivery address', suggestions: [] }],
  },
  pricedAt: '2026-11-08T20:00:00Z',
  createdAt: '2026-11-08T20:00:00Z',
  updatedAt: '2026-11-08T20:00:00Z',
  createdBy: { deviceId: 'synthetic', employeeId: null },
};
it('preserves a failed hub quote on an unsubmitted draft and its cancellation', () => {
  expect(OrderSnapshotSchema.safeParse(draft).success).toBe(true);
  expect(OrderSnapshotSchema.safeParse({ ...draft, fulfillmentStatus: 'CANCELLED' }).success).toBe(
    true,
  );
});
it.each([
  { fulfillmentStatus: 'ACCEPTED' },
  { paymentStatus: 'PAID' },
  { displayNumber: 1 },
  { submittedAt: '2026-11-08T20:00:00Z' },
])('never represents an accepted, paid or numbered order with unknown prices', (extra) => {
  expect(OrderSnapshotSchema.safeParse({ ...draft, ...extra }).success).toBe(false);
});
