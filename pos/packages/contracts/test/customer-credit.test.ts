import { describe, expect, it } from 'vitest';
import {
  ALL_PERMISSIONS,
  AUDIT_ACTION_LABELS,
  CUSTOMER_CREDIT_HARD_MAX_CENTS,
  CustomerCreditEntrySchema,
  CustomerCreditsSchema,
  GrantCustomerCreditRequestSchema,
  RemoveCustomerCreditRequestSchema,
} from '../src/index';

/**
 * ADR-0019 customer credits: the ledger's shapes. The owner, 2026-11-24: "for credits on
 * customer files, I want the system to track and apply them with manager codes". On an order
 * a credit is a payment (a recorded tender), so a cart never carries it.
 */
describe('giving and removing credit', () => {
  it('a grant needs whole cents within the hard limit and a reason; nothing unknown', () => {
    const ok = { cents: 1200, reason: '  burnt pizza, order 1042  ' };
    expect(GrantCustomerCreditRequestSchema.parse(ok).reason).toBe('burnt pizza, order 1042');
    for (const bad of [
      { ...ok, cents: 0 },
      { ...ok, cents: 10.5 },
      { ...ok, cents: CUSTOMER_CREDIT_HARD_MAX_CENTS + 1 },
      { ...ok, reason: '   ' },
      { ...ok, reason: 'x'.repeat(201) },
      { ...ok, orderId: 'not-an-id' },
      { ...ok, customerId: '019a4b2c-0000-7000-8000-000000000001' },
    ])
      expect(GrantCustomerCreditRequestSchema.safeParse(bad).success).toBe(false);
    expect(RemoveCustomerCreditRequestSchema.safeParse(ok).success).toBe(true);
    // A removal is not about an order: the field is refused.
    expect(
      RemoveCustomerCreditRequestSchema.safeParse({
        ...ok,
        orderId: '019a4b2c-0000-7000-8000-000000000001',
      }).success,
    ).toBe(false);
  });

  it('the file`s answer never shows a balance below zero', () => {
    const entry = {
      id: '019a4b2c-0000-7000-8000-000000000011',
      kind: 'GRANT',
      cents: 1200,
      orderId: null,
      orderNumber: null,
      reason: 'burnt pizza',
      enteredBy: { id: '019a4b2c-0000-7000-8000-000000000021', displayName: 'Casey' },
      approvedBy: { id: '019a4b2c-0000-7000-8000-000000000022', displayName: 'Morgan' },
      createdAt: '2026-11-24T19:00:00.000Z',
    };
    expect(CustomerCreditEntrySchema.safeParse(entry).success).toBe(true);
    const file = {
      customerId: '019a4b2c-0000-7000-8000-000000000001',
      balanceCents: 1200,
      entries: [entry],
      maxGrantCents: 10_000,
    };
    expect(CustomerCreditsSchema.safeParse(file).success).toBe(true);
    expect(CustomerCreditsSchema.safeParse({ ...file, balanceCents: -1 }).success).toBe(false);
  });
});

describe('the permission and the audit names', () => {
  it('CUSTOMER_CREDIT is a permission, and both audit actions have a label', () => {
    expect(ALL_PERMISSIONS).toContain('CUSTOMER_CREDIT');
    expect(AUDIT_ACTION_LABELS['CUSTOMER_CREDIT_GRANTED']).toBe('Customer credit given');
    expect(AUDIT_ACTION_LABELS['CUSTOMER_CREDIT_REMOVED']).toBe(
      'Customer credit taken off the file',
    );
  });
});
