import { describe, expect, it } from 'vitest';
import { ComplimentaryLineSchema, KitchenOrderSchema, QuoteOkSchema } from '../src';

/**
 * Owner, 2026-11-24: free ranch prints on the driver's receipt "under the wings or twists ...
 * tied to the wings and twist". The quote says which line earned each free item
 * (`sources`). The field is optional: every quote stored before it has none and still reads.
 */
const stored = {
  ruleId: 'ranch',
  label: 'Ranch',
  quantity: 3,
  declined: false,
  reasons: ['1 with the pizza', '2 with Regular Buffalo Wings, 10 pc'],
};
const quote = (complimentary: unknown[]) => ({
  ok: true,
  lines: [],
  adjustments: [],
  fees: [],
  taxes: [],
  subtotalCents: 0,
  discountCents: 0,
  feeCents: 0,
  taxCents: 0,
  totalCents: 0,
  explanation: [],
  complimentary,
});

describe('which line earned a free item (ComplimentaryLine.sources)', () => {
  it('a line stored before the field reads as it was, with no sources key added', () => {
    const parsed = ComplimentaryLineSchema.parse(stored);
    expect(parsed).toEqual(stored);
    expect('sources' in parsed).toBe(false);
    const q = QuoteOkSchema.parse(quote([stored]));
    expect(q.complimentary).toEqual([stored]);
  });

  it('keeps the sources it is given: a line id and how many that line earned', () => {
    const line = {
      ...stored,
      sources: [
        { lineId: 'p', quantity: 1 },
        { lineId: 'w', quantity: 2 },
      ],
    };
    expect(ComplimentaryLineSchema.parse(line)).toEqual(line);
    expect(QuoteOkSchema.parse(quote([line])).complimentary[0]?.sources).toEqual(line.sources);
  });

  it('a declined line may carry an empty list', () => {
    const line = { ...stored, quantity: 0, declined: true, sources: [] };
    expect(ComplimentaryLineSchema.parse(line).sources).toEqual([]);
  });

  it('refuses a source that names no line or earns nothing', () => {
    const bad = (source: unknown) =>
      ComplimentaryLineSchema.safeParse({ ...stored, sources: [source] }).success;
    expect(bad({ lineId: 'w', quantity: 0 })).toBe(false);
    expect(bad({ lineId: 'w', quantity: 1.5 })).toBe(false);
    expect(bad({ lineId: 'w', quantity: -1 })).toBe(false);
    expect(bad({ lineId: '', quantity: 1 })).toBe(false);
    expect(bad({ quantity: 1 })).toBe(false);
    expect(bad({ lineId: 'w' })).toBe(false);
  });

  it('the kitchen order still takes its four fields and needs no sources', () => {
    const order = {
      displayNumber: 7,
      fulfillment: { type: 'PICKUP' },
      lines: [],
      complimentary: [{ ruleId: 'ranch', label: 'Ranch', quantity: 1, declined: false }],
    };
    expect(KitchenOrderSchema.parse(order).complimentary).toEqual(order.complimentary);
  });
});
