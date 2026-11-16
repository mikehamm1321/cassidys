/**
 * Cart lines the rush rings up, by kind, from Cassidy's menu ids. The hub prices them; the
 * runner never computes a price. Each kind is quoted once at start-up so a menu change that
 * breaks one shows up as a setup error, not as a mystery mid-run.
 */
import type { LineKind } from './plan';

export interface CartModifier {
  modifierId: string;
  portion?: string;
  action?: string;
}
export interface CartLine {
  lineId: string;
  itemId: string;
  variantId: string;
  quantity: number;
  modifiers: CartModifier[];
  sections?: {
    style: string;
    parts: { portion: string; itemId: string; modifiers?: CartModifier[] }[];
  };
  combo?: { comboId: string; instance: string; slotId: string };
}

type Template = Omit<CartLine, 'lineId'>;

export const LINE_TEMPLATES: Record<LineKind, Template> = {
  CHEESE_LARGE: { itemId: 'pizza_cheese', variantId: 'large', quantity: 1, modifiers: [] },
  // A whole pizza with different toppings on each half (§3.6).
  HALF_AND_HALF: {
    itemId: 'pizza_cheese',
    variantId: 'large',
    quantity: 1,
    modifiers: [
      { modifierId: 'pepperoni', portion: 'LEFT' },
      { modifierId: 'mushroom', portion: 'RIGHT' },
      { modifierId: 'black_olives', portion: 'RIGHT' },
    ],
  },
  // Two specialties, one on each half (priced as the dearer whole pizza).
  SECTIONS: {
    itemId: 'pizza_cheese',
    variantId: 'large',
    quantity: 1,
    modifiers: [],
    sections: {
      style: 'HALVES',
      parts: [
        { portion: 'LEFT', itemId: 'pizza_combination' },
        { portion: 'RIGHT', itemId: 'pizza_veggie_delight' },
      ],
    },
  },
  SPECIALTY_NO_ONION: {
    itemId: 'pizza_combination',
    variantId: 'large',
    quantity: 1,
    modifiers: [{ modifierId: 'white_onion', action: 'REMOVE' }],
  },
  MEDIUM_EXTRA_CHEESE: {
    itemId: 'pizza_cheese',
    variantId: 'medium',
    quantity: 1,
    modifiers: [{ modifierId: 'extra_cheese' }, { modifierId: 'sausage' }],
  },
  XL_TWO_TOPPINGS: {
    itemId: 'pizza_cheese',
    variantId: 'xlarge',
    quantity: 1,
    modifiers: [{ modifierId: 'pepperoni' }, { modifierId: 'jalapeno' }],
  },
  WINGS: { itemId: 'wings_10', variantId: 'regular', quantity: 1, modifiers: [] },
  BREADSTICKS: { itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] },
  GARLIC_BREAD: { itemId: 'garlic_bread', variantId: 'regular', quantity: 1, modifiers: [] },
  SALAD: {
    itemId: 'salad',
    variantId: 'regular',
    quantity: 1,
    modifiers: [{ modifierId: 'ranch_dressing' }],
  },
  SODA: {
    itemId: 'soda_16oz',
    variantId: 'regular',
    quantity: 2,
    modifiers: [{ modifierId: 'coke' }],
  },
  TWO_LITER: {
    itemId: 'soda_2l',
    variantId: 'regular',
    quantity: 1,
    modifiers: [{ modifierId: 'sprite' }],
  },
};

/** "Lunch special: Personal pizza and soda" (owner's flyer), as the POS rings a combo. */
export function lunchLines(instance: string): CartLine[] {
  return [
    {
      lineId: `${instance}-pizza`,
      itemId: 'pizza_cheese',
      variantId: 'personal',
      quantity: 1,
      modifiers: [{ modifierId: 'pepperoni' }],
      combo: { comboId: 'lunch_pizza_soda', instance, slotId: 'pizza' },
    },
    {
      lineId: `${instance}-soda`,
      itemId: 'soda_16oz',
      variantId: 'regular',
      quantity: 1,
      modifiers: [{ modifierId: 'sprite' }],
      combo: { comboId: 'lunch_pizza_soda', instance, slotId: 'soda' },
    },
  ];
}

export function line(kind: LineKind, lineId: string): CartLine {
  return { lineId, ...structuredClone(LINE_TEMPLATES[kind]) };
}

/** What the website and the phone agent send: item, size, quantity and the forced flavour. */
export function simpleLine(kind: LineKind): {
  itemId: string;
  variantId: string;
  quantity: number;
  modifiers: { modifierId: string }[];
} {
  const t = LINE_TEMPLATES[kind];
  return {
    itemId: t.itemId,
    variantId: t.variantId,
    quantity: t.quantity,
    modifiers: t.modifiers.map((m) => ({ modifierId: m.modifierId })),
  };
}
