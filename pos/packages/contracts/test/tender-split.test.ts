import { describe, expect, it } from 'vitest';
import { OrderTendersSchema, RecordTenderRequestSchema, RecordedTenderResultSchema } from '../src';

const orderId = '018f3b7a-1c2d-7e3f-8a4b-5c6d7e8f9a0b';
const paymentId = '018f3b7a-1c2d-7e3f-8a4b-5c6d7e8f9a0c';

describe('recorded payments as parts of a split check (M6-T07)', () => {
  const part = { orderId, expectedRevision: 1, tender: 'CREDIT', amountCents: 1000 };

  it('a request without dueCents is the whole-balance request it always was', () => {
    expect(RecordTenderRequestSchema.parse(part)).toEqual(part);
  });

  it('a part names the balance shown and is never more than it', () => {
    expect(RecordTenderRequestSchema.safeParse({ ...part, dueCents: 2599 }).success).toBe(true);
    expect(RecordTenderRequestSchema.safeParse({ ...part, dueCents: 1000 }).success).toBe(true);
    expect(RecordTenderRequestSchema.safeParse({ ...part, dueCents: 999 }).success).toBe(false);
    expect(RecordTenderRequestSchema.safeParse({ ...part, dueCents: 0 }).success).toBe(false);
    expect(RecordTenderRequestSchema.safeParse({ ...part, dueCents: 25.99 }).success).toBe(false);
    expect(RecordTenderRequestSchema.safeParse({ ...part, dueCents: null }).success).toBe(false);
  });

  it('cash for a part still needs the cash handed over to cover the part', () => {
    const cash = { ...part, tender: 'CASH', dueCents: 2599 };
    expect(RecordTenderRequestSchema.safeParse({ ...cash, tenderedCents: 2000 }).success).toBe(
      true,
    );
    expect(RecordTenderRequestSchema.safeParse({ ...cash, tenderedCents: 999 }).success).toBe(
      false,
    );
    expect(RecordTenderRequestSchema.safeParse(cash).success).toBe(false);
  });

  it('an answer saved before split checks still reads: nothing was left to pay', () => {
    const saved = {
      paymentId,
      orderId,
      orderRevision: 2,
      tender: 'CASH',
      amountCents: 2189,
      changeCents: 311,
    };
    expect(RecordedTenderResultSchema.parse(saved)).toEqual({ ...saved, remainingCents: 0 });
    expect(RecordedTenderResultSchema.parse({ ...saved, remainingCents: 1599 })).toMatchObject({
      remainingCents: 1599,
    });
    expect(RecordedTenderResultSchema.safeParse({ ...saved, remainingCents: -1 }).success).toBe(
      false,
    );
  });

  it('the list of payments always says what is still due, and at which revision', () => {
    expect(OrderTendersSchema.safeParse({ payments: [] }).success).toBe(false);
    // M6-T07b: a balance without the revision it was read at cannot be named in a record.
    expect(OrderTendersSchema.safeParse({ payments: [], dueCents: 0 }).success).toBe(false);
    expect(OrderTendersSchema.safeParse({ payments: [], orderRevision: 2 }).success).toBe(false);
    for (const orderRevision of [0, -1, 1.5, '2', null])
      expect(
        OrderTendersSchema.safeParse({ payments: [], dueCents: 0, orderRevision }).success,
      ).toBe(false);
    expect(OrderTendersSchema.parse({ payments: [], dueCents: 0, orderRevision: 2 })).toEqual({
      payments: [],
      dueCents: 0,
      orderRevision: 2,
    });
  });
});
