import { describe, expect, it } from 'vitest';
import { CustomerCreditsExportSchema, CustomerInputSchema } from '../src/customer';

const input = () => ({
  name: 'Synthetic Customer',
  notes: 'Doorbell broken',
  flags: ['VIP'],
  phones: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      label: 'Mobile',
      number: '+18315550100',
      primary: true,
    },
  ],
  addresses: [
    {
      id: '22222222-2222-4222-8222-222222222222',
      label: 'Home',
      line1: '100 Test Street',
      line2: '',
      city: 'Testville',
      region: 'CA',
      postalCode: '95000',
      country: 'US',
      instructions: 'Side door',
      primary: true,
    },
  ],
});
describe('customer input contract', () => {
  it('accepts a minimal customer without inventing contact, delivery or marketing data', () => {
    expect(CustomerInputSchema.parse({ name: ' Walk-in ' })).toEqual({
      name: 'Walk-in',
      notes: '',
      flags: [],
      phones: [],
      addresses: [],
    });
    expect(CustomerInputSchema.parse(input())).toEqual(input());
  });
  it('rejects unknown/card fields, unknown flags and malformed canonical phone numbers', () => {
    expect(CustomerInputSchema.safeParse({ ...input(), cardNumber: 'not-collected' }).success).toBe(
      false,
    );
    expect(CustomerInputSchema.safeParse({ ...input(), flags: ['MARKETING_OPT_IN'] }).success).toBe(
      false,
    );
    expect(
      CustomerInputSchema.safeParse({
        ...input(),
        phones: [{ ...input().phones[0], number: '(831)5550100' }],
      }).success,
    ).toBe(false);
  });
  it('rejects duplicate contacts, duplicate IDs and multiple primary contacts/addresses', () => {
    const data = input();
    expect(
      CustomerInputSchema.safeParse({ ...data, phones: [...data.phones, ...data.phones] }).success,
    ).toBe(false);
    expect(
      CustomerInputSchema.safeParse({
        ...data,
        addresses: [
          ...data.addresses,
          { ...data.addresses[0], id: '33333333-3333-4333-8333-333333333333' },
        ],
      }).success,
    ).toBe(false);
    expect(CustomerInputSchema.safeParse({ ...data, flags: ['VIP', 'VIP'] }).success).toBe(false);
  });
  it('bounds customer notes and requires actual address fields', () => {
    expect(CustomerInputSchema.safeParse({ ...input(), notes: 'x'.repeat(2001) }).success).toBe(
      false,
    );
    expect(
      CustomerInputSchema.safeParse({
        ...input(),
        addresses: [{ ...input().addresses[0], line1: ' ' }],
      }).success,
    ).toBe(false);
  });
});

describe('customer export: credits (ADR-0019)', () => {
  const entry = {
    id: '44444444-4444-4444-8444-444444444444',
    kind: 'GRANT',
    cents: 1250,
    orderId: null,
    orderNumber: null,
    reason: 'Burnt pizza',
    employeeId: '55555555-5555-4555-8555-555555555555',
    approvedByEmployeeId: '66666666-6666-4666-8666-666666666666',
    at: '2026-11-24T20:00:00.000Z',
  };
  it('carries the balance and every entry with its reason, staff as ids', () => {
    const value = { balanceCents: 1250, entries: [entry, { ...entry, kind: 'REMOVE', cents: -1 }] };
    expect(CustomerCreditsExportSchema.parse(value)).toEqual(value);
  });
  it('refuses fractions, a negative balance, an unknown kind and extra fields', () => {
    const bad = [
      { balanceCents: 12.5, entries: [] },
      { balanceCents: -1, entries: [] },
      { balanceCents: 0, entries: [{ ...entry, cents: 0.5 }] },
      { balanceCents: 0, entries: [{ ...entry, kind: 'GIFT' }] },
      { balanceCents: 0, entries: [{ ...entry, customerName: 'Dana' }] },
      { balanceCents: 0, entries: [], extra: true },
    ];
    for (const value of bad)
      expect(CustomerCreditsExportSchema.safeParse(value).success).toBe(false);
  });
});
