import { describe, expect, it } from 'vitest';
import type { CartLine, PricedLine } from '@cassidys/contracts';
import {
  aiOrderDiscrepancies,
  compareAiOrder,
  reviewLines,
  type ReviewSnapshot,
} from '../src/index';

/** M7-T11: what staff changed in an AI order before sending it (each kind of difference). */

const NAMES: Record<string, string> = {
  pizza: 'Cheese Pizza',
  wings: 'Wings',
  large: 'Large',
  medium: 'Medium',
  pepperoni: 'Pepperoni',
  onion: 'Onion',
};

function line(lineId: string, over: Partial<CartLine> = {}): CartLine {
  return { lineId, itemId: 'pizza', variantId: 'large', quantity: 1, modifiers: [], ...over };
}

function snapshot(
  lines: CartLine[],
  totalCents: number,
  type: ReviewSnapshot['fulfillment']['type'] = 'PICKUP',
): ReviewSnapshot {
  const priced: PricedLine[] = lines.map((l) => ({
    lineId: l.lineId ?? '',
    itemId: l.itemId,
    itemName: NAMES[l.itemId] ?? l.itemId,
    variantId: l.variantId,
    variantName: NAMES[l.variantId] ?? l.variantId,
    sizeKey: l.variantId,
    quantity: l.quantity,
    taxCategoryId: 'food',
    components: [],
    unitCents: 1000,
    extendedCents: 1000 * l.quantity,
    discountCents: 0,
    taxableCents: 1000 * l.quantity,
    toppingCount: 0,
    kitchen: {
      name: NAMES[l.itemId] ?? l.itemId,
      modifiers: l.modifiers.map((m) => ({
        label: NAMES[m.modifierId] ?? m.modifierId,
        portion: m.portion,
        action: m.action,
      })),
    },
  }));
  return {
    fulfillment: { type },
    cart: { lines, couponCodes: [], declinedComplimentary: [] },
    quote: {
      ok: true,
      lines: priced,
      adjustments: [],
      fees: [],
      taxes: [],
      subtotalCents: totalCents,
      discountCents: 0,
      feeCents: 0,
      taxCents: 0,
      totalCents,
      explanation: [],
      complimentary: [],
      suggestions: [],
      warnings: [],
    },
  };
}

const pep = { modifierId: 'pepperoni', action: 'ADD', portion: 'WHOLE', quantity: 1 } as const;
const agent = snapshot(
  [line('ai-1', { modifiers: [pep] }), line('ai-2', { itemId: 'wings' })],
  2000,
);

describe('AI order discrepancies (M7-T11)', () => {
  it('finds nothing when staff sent it as the agent wrote it', () => {
    expect(compareAiOrder(agent, { kind: 'SENT', sent: agent })).toEqual({
      outcome: 'ACCEPTED_UNCHANGED',
      discrepancies: [],
    });
  });

  it('finds a line staff added', () => {
    const sent = snapshot([...agent.cart.lines, line('l-9', { variantId: 'medium' })], 2000);
    expect(aiOrderDiscrepancies(agent, sent)).toEqual([
      {
        kind: 'LINE_ADDED',
        line: { name: 'Cheese Pizza', size: 'Medium', quantity: 1, options: [] },
      },
    ]);
  });

  it('finds a line staff removed', () => {
    const sent = snapshot([agent.cart.lines[0]!], 2000);
    expect(aiOrderDiscrepancies(agent, sent)).toEqual([
      { kind: 'LINE_REMOVED', line: { name: 'Wings', size: 'Large', quantity: 1, options: [] } },
    ]);
  });

  it('finds a changed size, options and quantity on the same line', () => {
    const sent = snapshot(
      [
        line('ai-1', {
          variantId: 'medium',
          quantity: 2,
          modifiers: [pep, { modifierId: 'onion', action: 'REMOVE', portion: 'LEFT', quantity: 1 }],
        }),
        agent.cart.lines[1]!,
      ],
      2000,
    );
    const [change] = aiOrderDiscrepancies(agent, sent);
    expect(change).toEqual({
      kind: 'LINE_CHANGED',
      changes: ['SIZE', 'OPTIONS', 'QUANTITY'],
      before: { name: 'Cheese Pizza', size: 'Large', quantity: 1, options: ['Pepperoni'] },
      after: {
        name: 'Cheese Pizza',
        size: 'Medium',
        quantity: 2,
        options: ['Pepperoni', 'no Onion (left half)'],
      },
    });
  });

  it('finds a changed item and a changed note', () => {
    const sent = snapshot(
      [agent.cart.lines[0]!, line('ai-2', { itemId: 'pizza', note: 'well done' })],
      2000,
    );
    expect(aiOrderDiscrepancies(agent, sent)).toMatchObject([
      { kind: 'LINE_CHANGED', changes: ['ITEM', 'NOTE'] },
    ]);
  });

  it('finds a changed order type and a changed total', () => {
    const sent = snapshot(agent.cart.lines, 2350, 'DELIVERY');
    expect(compareAiOrder(agent, { kind: 'SENT', sent })).toEqual({
      outcome: 'ACCEPTED_CHANGED',
      discrepancies: [
        { kind: 'ORDER_TYPE_CHANGED', before: 'PICKUP', after: 'DELIVERY' },
        { kind: 'TOTAL_CHANGED', beforeCents: 2000, afterCents: 2350 },
      ],
    });
  });

  it('treats a line removed and typed in again the same as no change', () => {
    const sent = snapshot([agent.cart.lines[1]!, { ...agent.cart.lines[0]!, lineId: 'l-5' }], 2000);
    expect(aiOrderDiscrepancies(agent, sent)).toEqual([]);
  });

  it('pairs a retyped line for the same item as a change, not an add and a remove', () => {
    const sent = snapshot(
      [agent.cart.lines[1]!, line('l-5', { modifiers: [pep], quantity: 3 })],
      2000,
    );
    expect(aiOrderDiscrepancies(agent, sent)).toMatchObject([
      { kind: 'LINE_CHANGED', changes: ['QUANTITY'] },
    ]);
  });

  it('ignores the order options and toppings were written in', () => {
    const onion = { modifierId: 'onion', action: 'ADD', portion: 'WHOLE', quantity: 1 } as const;
    const a = snapshot([line('ai-1', { modifiers: [pep, onion] })], 1000);
    const b = snapshot([line('ai-1', { modifiers: [onion, pep] })], 1000);
    expect(aiOrderDiscrepancies(a, b)).toEqual([]);
  });

  it('counts rejected, cancelled by the caller and waiting orders as their own kinds', () => {
    expect(compareAiOrder(agent, { kind: 'REJECTED' }).outcome).toBe('REJECTED');
    expect(compareAiOrder(agent, { kind: 'CANCELLED_BY_CALLER' }).outcome).toBe(
      'CANCELLED_BY_CALLER',
    );
    expect(compareAiOrder(agent, { kind: 'WAITING' })).toEqual({
      outcome: 'WAITING',
      discrepancies: [],
    });
  });

  it('shows lines with menu ids when the order could not be priced', () => {
    const unpriced: ReviewSnapshot = {
      ...agent,
      quote: { ok: false, errors: [{ code: 'ITEM_UNKNOWN', message: 'x', suggestions: [] }] },
    };
    expect(reviewLines(unpriced)[0]).toEqual({
      name: 'pizza',
      size: 'large',
      quantity: 1,
      options: ['pepperoni'],
    });
  });
});
