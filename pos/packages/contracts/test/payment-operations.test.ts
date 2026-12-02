import { describe, expect, it } from 'vitest';
import { PaymentOperationResultSchema } from '../src/payment-operations';
describe('internal operation receipts', () => {
  it('rejects raw provider properties and unsafe or fractional money', () => {
    const fact = {
      kind: 'INTENT',
      reference: 'synthetic-intent',
      state: 'CAPTURED',
      receivedCents: 6000,
    };
    expect(PaymentOperationResultSchema.parse(fact)).toEqual(fact);
    for (const receivedCents of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(PaymentOperationResultSchema.safeParse({ ...fact, receivedCents }).success).toBe(
        false,
      );
    }
    expect(PaymentOperationResultSchema.safeParse({ ...fact, payment_method: {} }).success).toBe(
      false,
    );
    expect(
      PaymentOperationResultSchema.safeParse({
        kind: 'READER',
        reference: 'synthetic-intent',
        action: 'IDLE',
        failure: null,
      }).success,
    ).toBe(true);
    expect(
      PaymentOperationResultSchema.safeParse({
        kind: 'READER',
        reference: 'synthetic-intent',
        action: 'CAPTURED',
        failure: null,
      }).success,
    ).toBe(false);
  });
});
