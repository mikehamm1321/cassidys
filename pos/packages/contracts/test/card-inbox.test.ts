import { expect, it } from 'vitest';
import { CardInboxRecordSchema, VerifiedCardObservationSchema } from '../src/card-inbox';
const id = '00000000-0000-4000-8000-000000000001';
const observation = {
  source: 'WEBHOOK',
  eventRef: 'synthetic-event',
  actor: { employeeId: id, deviceId: id },
  capture: {
    status: 'CAPTURED',
    orderId: id,
    expectedRevision: 1,
    providerAccountId: 'synthetic-account',
    providerRef: 'synthetic-capture',
    amountCents: 1000,
    tipCents: 0,
    capturedAt: '2026-11-08T20:00:00Z',
    providerScope: { provider: 'stripe', environment: 'TEST' },
  },
};
it('keeps only strict normalized captured facts with an explicit provider identity and local actor', () => {
  expect(VerifiedCardObservationSchema.parse(observation)).toEqual(observation);
  expect(
    VerifiedCardObservationSchema.parse({ ...observation, source: 'OPERATION' }),
  ).toMatchObject({ source: 'OPERATION' });
  for (const bad of [
    { ...observation, source: 'BROWSER' },
    { ...observation, eventRef: '' },
    { ...observation, eventRef: 'x'.repeat(256) },
    { ...observation, actor: { ...observation.actor, customer: 'unwanted' } },
    { ...observation, capture: { ...observation.capture, status: 'AUTHORIZED' } },
    { ...observation, capture: { ...observation.capture, providerScope: undefined } },
    { ...observation, capture: { ...observation.capture, rawProvider: {} } },
  ])
    expect(VerifiedCardObservationSchema.safeParse(bad).success).toBe(false);
});

it('rejects inconsistent inbox result states', () => {
  const result = { commandId: id, paymentId: id, orderRevision: 2 };
  for (const bad of [
    { id, state: 'PENDING', result, failureCode: null },
    { id, state: 'PENDING', result: null, failureCode: 'CONFLICT' },
    { id, state: 'APPLIED', result: null, failureCode: null },
    { id, state: 'APPLIED', result, failureCode: 'CONFLICT' },
    { id, state: 'EXCEPTION', result: null, failureCode: null },
    { id, state: 'EXCEPTION', result, failureCode: 'CONFLICT' },
  ])
    expect(CardInboxRecordSchema.safeParse(bad).success).toBe(false);
  for (const valid of [
    { id, state: 'PENDING', result: null, failureCode: null },
    { id, state: 'APPLIED', result, failureCode: null },
    { id, state: 'EXCEPTION', result: null, failureCode: 'CONFLICT' },
  ])
    expect(CardInboxRecordSchema.parse(valid)).toEqual(valid);
});
