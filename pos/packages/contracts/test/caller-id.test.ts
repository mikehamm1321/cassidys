import { expect, it } from 'vitest';
import { IncomingCallInputSchema, topic } from '../src';

const event = {
  externalId: 'synthetic-1',
  lineLabel: 'Line 1',
  occurredAt: '2026-11-08T20:00:00Z',
  caller: { kind: 'NUMBER', phone: '+18315550188' },
};
it('accepts location-scoped call notifications', () => {
  expect(topic('calls', 'loc_main')).toBe('calls.loc_main');
});
it('accepts a bounded canonical number or explicit withheld/unavailable presentation', () => {
  expect(IncomingCallInputSchema.safeParse(event).success).toBe(true);
  expect(
    IncomingCallInputSchema.safeParse({ ...event, caller: { kind: 'WITHHELD' } }).success,
  ).toBe(true);
  expect(
    IncomingCallInputSchema.safeParse({ ...event, caller: { kind: 'UNAVAILABLE' } }).success,
  ).toBe(true);
});
it.each([
  { ...event, externalId: 'x'.repeat(129) },
  { ...event, caller: { kind: 'WITHHELD', phone: '+18315550188' } },
  { ...event, caller: { kind: 'NUMBER', phone: '8315550188' } },
  { ...event, audioUrl: 'https://invalid.example/audio' },
  { ...event, lineLabel: 'Line\u0000one' },
])('rejects ambiguous or out-of-scope caller payloads', (input) => {
  expect(IncomingCallInputSchema.safeParse(input).success).toBe(false);
});
