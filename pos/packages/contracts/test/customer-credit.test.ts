import { describe, expect, it } from 'vitest';
import {
  AiCartSchema,
  AdjustmentSchema,
  ALL_PERMISSIONS,
  AUDIT_ACTION_LABELS,
  CartSchema,
  CUSTOMER_CREDIT_HARD_MAX_CENTS,
  CUSTOMER_CREDIT_ORDER_MAX_CENTS,
  CustomerCreditEntrySchema,
  CustomerCreditsSchema,
  GrantCustomerCreditRequestSchema,
  OrderEventBodySchema,
  RemoveCustomerCreditRequestSchema,
  StorefrontCartSchema,
} from '../src/index';

/**
 * ADR-0019 customer credits: the shapes. The owner, 2026-11-24: "for credits on customer
 * files, I want the system to track and apply them with manager codes".
 */
const line = { lineId: 'l-1', itemId: 'pizza_cheese', variantId: 'large', quantity: 1 };

describe('credit on a cart', () => {
  it('a staff cart may carry it, in whole cents from 1 up', () => {
    const cart = CartSchema.parse({ lines: [line], customerCredit: { cents: 1200 } });
    expect(cart.customerCredit).toEqual({ cents: 1200 });
    expect(CartSchema.parse({ lines: [line] }).customerCredit).toBeUndefined();
    for (const cents of [0, -5, 12.5, CUSTOMER_CREDIT_ORDER_MAX_CENTS + 1])
      expect(CartSchema.safeParse({ lines: [line], customerCredit: { cents } }).success).toBe(
        false,
      );
  });

  it('a phone-agent cart and a website cart can never carry it', () => {
    const ai = { lines: [{ ...line, modifiers: [] }], declinedComplimentary: [] };
    expect(AiCartSchema.safeParse(ai).success).toBe(true);
    expect(AiCartSchema.safeParse({ ...ai, customerCredit: { cents: 500 } }).success).toBe(false);
    const web = { lines: [{ ...line, modifiers: [] }], couponCodes: [], declinedComplimentary: [] };
    expect(StorefrontCartSchema.safeParse(web).success).toBe(true);
    expect(StorefrontCartSchema.safeParse({ ...web, customerCredit: { cents: 500 } }).success).toBe(
      false,
    );
  });

  it('is put on, changed and taken off by order events, and is its own kind of adjustment', () => {
    expect(
      OrderEventBodySchema.safeParse({
        type: 'AdjustmentApplied',
        adjustment: { kind: 'CUSTOMER_CREDIT', credit: { cents: 800 } },
      }).success,
    ).toBe(true);
    expect(
      OrderEventBodySchema.safeParse({
        type: 'AdjustmentApplied',
        adjustment: { kind: 'CUSTOMER_CREDIT', credit: { cents: 0 } },
      }).success,
    ).toBe(false);
    expect(
      OrderEventBodySchema.safeParse({
        type: 'AdjustmentRemoved',
        adjustment: { kind: 'CUSTOMER_CREDIT' },
      }).success,
    ).toBe(true);
    expect(
      AdjustmentSchema.parse({
        id: 'customer-credit',
        kind: 'CUSTOMER_CREDIT',
        label: 'Customer credit',
        cents: -800,
        lineIds: ['l-1'],
      }).requiresManager,
    ).toBe(false);
  });
});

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
