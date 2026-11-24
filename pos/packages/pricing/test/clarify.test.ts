import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  MenuDocumentSchema,
  PricingContextSchema,
  PricingErrorCodeSchema,
  type Cart,
  type MenuDocument,
  type PricingError,
  type PricingErrorCode,
} from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { clarifyForAgent, price, type Clarification } from '../src/index';

const ctx = PricingContextSchema.parse({
  locationId: 'loc_hub',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'AI_PHONE',
  fulfillmentType: 'PICKUP',
});
const fixture = (): MenuDocument =>
  MenuDocumentSchema.parse(structuredClone(cassidysMenu('loc_hub')));

function errorsOf(cart: Cart, menu: MenuDocument): PricingError[] {
  const result = price(cart, menu, ctx);
  return result.ok ? [] : result.errors;
}

/** What an agent does with one option: put it back into the cart as the clarification says. */
function apply(cart: Cart, c: Clarification, optionId: string): Cart {
  const next = structuredClone(cart);
  const path = (c.path ?? '').split('.');
  // Walk to the object that holds the field (replace) or the line/section (add, keep).
  const target = (steps: string[]) =>
    steps.reduce<Record<string, unknown>>(
      (node, step) => node[step] as Record<string, unknown>,
      next as unknown as Record<string, unknown>,
    );
  if (c.fix === 'replace') {
    const field = path.at(-1) ?? '';
    target(path.slice(0, -1))[field] = optionId;
  } else if (c.fix === 'add') {
    const holder = target(path) as { modifiers: unknown[] };
    holder.modifiers.push({ modifierId: optionId, action: 'ADD', portion: 'WHOLE', quantity: 1 });
  } else if (c.fix === 'keep') {
    const holder = target(path) as { modifiers: { modifierId: string }[] };
    const others = new Set(c.options.map((o) => o.id).filter((id) => id !== optionId));
    holder.modifiers = holder.modifiers.filter((m) => !others.has(m.modifierId));
  }
  return CartSchema.parse(next);
}

interface Case {
  name: string;
  code: PricingErrorCode;
  path: string;
  fix: Clarification['fix'];
  lines: unknown[];
  menu?: (m: MenuDocument) => void;
  /** Option ids that must be offered (in this order when `exact`). */
  options?: string[];
  exact?: boolean;
  /** Ids that must not be offered. */
  never?: string[];
  ask?: RegExp;
}

const pizza = (variantId: string, modifiers: unknown[] = []) => ({
  itemId: 'pizza_cheese',
  variantId,
  modifiers,
});

/** Every error an AI cart can meet, with a cart that triggers it (the error catalog). */
const CASES: Case[] = [
  {
    name: 'an item id the menu does not know, close to a real one',
    code: 'ITEM_UNKNOWN',
    path: 'lines.0.itemId',
    fix: 'replace',
    lines: [{ itemId: 'bread_sticks', variantId: 'regular' }],
    options: ['breadsticks'],
    exact: true,
    ask: /"bread sticks".*Bread Sticks/,
  },
  {
    name: 'an item that is out right now',
    code: 'ITEM_UNAVAILABLE',
    path: 'lines.0.itemId',
    fix: 'replace',
    lines: [{ itemId: 'breadsticks', variantId: 'regular' }],
    menu: (m) => {
      const item = m.items.find((i) => i.id === 'breadsticks');
      if (item) item.available = false;
    },
    never: ['breadsticks'],
    options: ['wings_5'],
    ask: /Bread Sticks is out right now/,
  },
  {
    name: 'an item not sold by phone',
    code: 'ITEM_NOT_ON_CHANNEL',
    path: 'lines.0.itemId',
    fix: 'replace',
    lines: [{ itemId: 'garlic_bread', variantId: 'regular' }],
    menu: (m) => {
      const item = m.items.find((i) => i.id === 'garlic_bread');
      if (item) item.channels = ['COUNTER'];
    },
    // Garlic Twists come small or large only, so they do not fit a "regular" line.
    never: ['garlic_bread', 'garlic_twists'],
    options: ['wings_5'],
    ask: /Garlic Bread can't be ordered by phone/,
  },
  {
    name: 'a size the item does not come in',
    code: 'VARIANT_UNKNOWN',
    path: 'lines.0.variantId',
    fix: 'replace',
    lines: [pizza('huge')],
    options: ['personal', 'small', 'medium', 'large', 'xlarge'],
    exact: true,
    ask: /What size.*Cheese Pizza/,
  },
  {
    // G1 finding 4: one size fits, so say so and ask yes or no.
    name: 'a size the item does not come in, when it comes in one size only',
    code: 'VARIANT_UNKNOWN',
    path: 'lines.0.variantId',
    fix: 'replace',
    lines: [{ itemId: 'pizza_strawberry', variantId: 'small' }],
    options: ['large'],
    exact: true,
    ask: /^The Strawberry Pizza only comes in Large\. Would you like a Large\?$/,
  },
  {
    name: 'an option id the menu does not know',
    code: 'MODIFIER_UNKNOWN',
    path: 'lines.0.modifiers.0.modifierId',
    fix: 'replace',
    lines: [pizza('large', [{ modifierId: 'peperoni' }])],
    options: ['pepperoni'],
    ask: /Pepperoni/,
  },
  {
    name: 'an option the item does not offer',
    code: 'MODIFIER_NOT_ALLOWED',
    path: 'lines.0.modifiers.0.modifierId',
    fix: 'replace',
    lines: [{ itemId: 'salad', variantId: 'regular', modifiers: [{ modifierId: 'pepperoni' }] }],
    options: [
      'ranch_dressing',
      'thousand_island',
      'italian_dressing',
      'blue_cheese',
      'no_dressing',
    ],
    exact: true,
    ask: /Salad/,
  },
  {
    name: 'an option only some sizes offer',
    code: 'MODIFIER_NOT_ALLOWED',
    path: 'lines.0.modifiers.0.modifierId',
    fix: 'none',
    lines: [pizza('small', [{ modifierId: 'strawberries' }])],
    ask: /Strawberries/,
  },
  {
    name: 'an option that is out right now',
    code: 'MODIFIER_UNAVAILABLE',
    path: 'lines.0.modifiers.0.modifierId',
    fix: 'replace',
    lines: [
      {
        itemId: 'sandwich_ham',
        variantId: 'regular',
        modifiers: [{ modifierId: 'side_salad' }],
      },
    ],
    menu: (m) => {
      const mod = m.modifiers.find((x) => x.id === 'side_salad');
      if (mod) mod.available = false;
    },
    options: ['side_chips'],
    exact: true,
    ask: /Side green salad is out right now/,
  },
  {
    name: 'a part of the pizza an option cannot go on',
    code: 'INVALID_PORTION',
    path: 'lines.0.modifiers.0.portion',
    fix: 'replace',
    lines: [pizza('large', [{ modifierId: 'extra_sauce', portion: 'LEFT' }])],
    options: ['WHOLE'],
    exact: true,
    ask: /^Extra sauce goes on the whole pizza\. Is that all right\?$/,
  },
  {
    // G1 finding 6: a soda is not a pizza; the question uses the item's own word.
    name: 'a part of an item that is not a pizza',
    code: 'INVALID_PORTION',
    path: 'lines.0.modifiers.0.portion',
    fix: 'replace',
    lines: [
      {
        itemId: 'soda_2l',
        variantId: 'regular',
        modifiers: [{ modifierId: 'coke', portion: 'LEFT' }],
      },
    ],
    options: ['WHOLE'],
    exact: true,
    ask: /^Coke can't go on part of a 2 Liter Soda\. Is a 2 Liter Soda with Coke all right\?$/,
  },
  {
    // A Personal is made whole: no halves offered, and the size is the reason (G1 finding 8).
    name: 'a part of a pizza that is made whole',
    code: 'INVALID_PORTION',
    path: 'lines.0.modifiers.0.portion',
    fix: 'replace',
    lines: [pizza('personal', [{ modifierId: 'pepperoni', portion: 'T1' }])],
    menu: (m) => {
      m.policies.portionModes = ['WHOLE', 'LEFT', 'RIGHT'];
    },
    options: ['WHOLE'],
    exact: true,
    ask: /^A Personal pizza is made whole, so Pepperoni goes on the whole pizza\. Is that all right\?$/,
  },
  {
    name: 'a part of a pizza the shop does not offer, on a size that splits',
    code: 'INVALID_PORTION',
    path: 'lines.0.modifiers.0.portion',
    fix: 'replace',
    lines: [pizza('large', [{ modifierId: 'pepperoni', portion: 'T1' }])],
    menu: (m) => {
      m.policies.portionModes = ['WHOLE', 'LEFT', 'RIGHT'];
    },
    options: ['WHOLE', 'LEFT', 'RIGHT'],
    exact: true,
    ask: /^Where should Pepperoni go: the whole pizza, the left half or the right half\?$/,
  },
  {
    name: 'a portion inside a section of a split pizza',
    code: 'INVALID_PORTION',
    path: 'lines.0.sections.parts.0.modifiers.0.portion',
    fix: 'replace',
    lines: [
      {
        itemId: 'pizza_cheese',
        variantId: 'large',
        sections: {
          style: 'HALVES',
          parts: [
            {
              portion: 'LEFT',
              itemId: 'pizza_cheese',
              modifiers: [{ modifierId: 'pepperoni', portion: 'LEFT' }],
            },
            { portion: 'RIGHT', itemId: 'pizza_hawaiian' },
          ],
        },
      },
    ],
    options: ['WHOLE'],
    exact: true,
  },
  {
    name: 'a whole-pizza option inside a section',
    code: 'INVALID_PORTION',
    path: 'lines.0.sections.parts.0.modifiers.0.modifierId',
    fix: 'none',
    lines: [
      {
        itemId: 'pizza_cheese',
        variantId: 'large',
        sections: {
          style: 'HALVES',
          parts: [
            { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [{ modifierId: 'crust_pan' }] },
            { portion: 'RIGHT', itemId: 'pizza_hawaiian' },
          ],
        },
      },
    ],
    ask: /Pan crust/,
  },
  {
    name: 'an amount an option does not come in',
    code: 'INVALID_ACTION',
    path: 'lines.0.modifiers.0.action',
    fix: 'replace',
    lines: [pizza('large', [{ modifierId: 'extra_sauce', action: 'EXTRA' }])],
    // G1 finding 1: a sauce is a single pick, not an amount: no light or on the side.
    options: ['ADD'],
    exact: true,
    never: ['LIGHT', 'ON_SIDE', 'EXTRA', 'DOUBLE', 'REMOVE'],
    ask: /^Extra sauce can't be ordered extra\. Would you like Extra sauce as it comes\?$/,
  },
  {
    name: 'an amount a crust does not come in',
    code: 'INVALID_ACTION',
    path: 'lines.0.modifiers.0.action',
    fix: 'replace',
    lines: [pizza('large', [{ modifierId: 'crust_pan', action: 'DOUBLE' }])],
    options: ['ADD'],
    exact: true,
    ask: /^Pan crust can't be ordered double\. Would you like Pan crust as it comes\?$/,
  },
  {
    name: 'an amount a topping does not come in offers the topping amounts',
    code: 'INVALID_ACTION',
    path: 'lines.0.modifiers.0.action',
    fix: 'replace',
    lines: [pizza('large', [{ modifierId: 'pepperoni', action: 'EXTRA' }])],
    menu: (m) => {
      const pep = m.modifiers.find((x) => x.id === 'pepperoni');
      if (pep) pep.allowsExtra = false;
    },
    options: ['ADD', 'LIGHT', 'ON_SIDE'],
    exact: true,
    ask: /^How would you like Pepperoni on the Cheese Pizza: regular, light or on the side\?$/,
  },
  {
    name: 'removing an option that is not on the item',
    code: 'INVALID_ACTION',
    path: 'lines.0.modifiers.0.action',
    fix: 'replace',
    lines: [pizza('large', [{ modifierId: 'pepperoni', action: 'REMOVE' }])],
    options: ['ADD'],
    exact: true,
    never: ['REMOVE'],
    ask: /^The Cheese Pizza doesn't come with Pepperoni, so there is nothing to take off\. Would you like to add it\?$/,
  },
  {
    // G1 finding 5: not "regular, light, on the side…" but what is true.
    name: 'removing a topping a specialty does not come with',
    code: 'INVALID_ACTION',
    path: 'lines.0.modifiers.0.action',
    fix: 'replace',
    lines: [
      {
        itemId: 'pizza_combination',
        variantId: 'large',
        modifiers: [{ modifierId: 'pineapple', action: 'REMOVE' }],
      },
    ],
    options: ['ADD'],
    exact: true,
    ask: /^The Combination doesn't come with Pineapple, so there is nothing to take off\. Would you like to add it\?$/,
  },
  {
    name: 'a swap without the topping it replaces',
    code: 'INVALID_ACTION',
    path: 'lines.0.modifiers.0.replacesModifierId',
    fix: 'replace',
    lines: [
      {
        itemId: 'pizza_hawaiian',
        variantId: 'large',
        modifiers: [{ modifierId: 'pepperoni', action: 'SUBSTITUTE' }],
      },
    ],
    options: ['ham', 'pineapple'],
    exact: true,
    ask: /Which topping should Pepperoni replace/,
  },
  {
    name: 'a choice the item needs',
    code: 'REQUIRED_GROUP_MISSING',
    path: 'lines.0',
    fix: 'add',
    lines: [{ itemId: 'soda_2l', variantId: 'regular' }],
    options: ['coke', 'diet_coke', 'sprite', 'root_beer', 'orange'],
    exact: true,
    ask: /2 Liter Soda/,
  },
  {
    name: 'a choice one half needs (Pesto Chicken on half a pizza asks about bacon)',
    code: 'REQUIRED_GROUP_MISSING',
    path: 'lines.0.sections.parts.0',
    fix: 'add',
    lines: [
      {
        ...pizza('large'),
        sections: {
          style: 'HALVES',
          parts: [
            { portion: 'LEFT', itemId: 'pizza_pesto_chicken' },
            { portion: 'RIGHT', itemId: 'pizza_cheese' },
          ],
        },
      },
    ],
    options: ['pc_bacon', 'pc_no_bacon'],
    exact: true,
    ask: /Pesto Chicken needs a bacon/,
  },
  {
    // Wave 17: the sandwich's dressing is asked only with a side salad.
    name: 'a choice asked only with another (dressing with chips)',
    code: 'GROUP_NOT_APPLICABLE',
    path: 'lines.0.modifiers.2.modifierId',
    fix: 'none',
    lines: [
      {
        itemId: 'sandwich_ham',
        variantId: 'regular',
        modifiers: [
          { modifierId: 'sw_american' },
          { modifierId: 'side_chips' },
          { modifierId: 'ranch_dressing' },
        ],
      },
    ],
    ask: /^Ranch comes only with Side green salad\. Would you like Side green salad, or no dressing\?$/,
  },
  {
    // Wave 17: once the side is a salad, the dressing is the next question.
    name: 'the dressing a side salad asks',
    code: 'REQUIRED_GROUP_MISSING',
    path: 'lines.0',
    fix: 'add',
    lines: [
      {
        itemId: 'sandwich_turkey',
        variantId: 'regular',
        modifiers: [{ modifierId: 'sw_swiss' }, { modifierId: 'side_salad' }],
      },
    ],
    options: [
      'ranch_dressing',
      'thousand_island',
      'italian_dressing',
      'blue_cheese',
      'no_dressing',
    ],
    exact: true,
    ask: /Turkey Sandwich needs a dressing/,
  },
  {
    name: 'too many options in one choice',
    code: 'MAX_SELECTIONS_EXCEEDED',
    path: 'lines.0',
    fix: 'keep',
    lines: [pizza('large', [{ modifierId: 'crust_regular' }, { modifierId: 'crust_pan' }])],
    options: ['crust_regular', 'crust_pan'],
    exact: true,
    ask: /Regular crust or Pan crust/,
  },
  {
    name: 'splitting an item that is not a pizza',
    code: 'SECTIONS_INVALID',
    path: 'lines.0.sections',
    fix: 'none',
    lines: [
      {
        itemId: 'garlic_bread',
        variantId: 'regular',
        sections: {
          style: 'HALVES',
          parts: [
            { portion: 'LEFT', itemId: 'pizza_cheese' },
            { portion: 'RIGHT', itemId: 'pizza_cheese' },
          ],
        },
      },
    ],
    ask: /^Garlic Bread can't be split\. Would you like it whole\?$/,
  },
  {
    // G1 finding 3: the size is the reason, and a larger size can be split. Nothing to
    // pick: the error's path is the sections, where no size can be put.
    name: 'splitting a size sold whole only',
    code: 'SECTIONS_INVALID',
    path: 'lines.0.sections',
    fix: 'none',
    lines: [
      {
        ...pizza('personal'),
        sections: {
          style: 'HALVES',
          parts: [
            { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [{ modifierId: 'pepperoni' }] },
            { portion: 'RIGHT', itemId: 'pizza_hawaiian' },
          ],
        },
      },
    ],
    ask: /^A Personal pizza can't be split\. Would you like it whole, or a larger size \(Small, Medium, Large or Extra Large\)\?$/,
  },
  {
    name: 'a size that is sold out today (Q-80)',
    code: 'VARIANT_UNAVAILABLE',
    path: 'lines.0.variantId',
    fix: 'replace',
    lines: [pizza('large')],
    menu: (m) => {
      for (const item of m.items)
        for (const v of item.variants) if (v.sizeKey === 'large') v.available = false;
    },
    never: ['large'],
    options: ['personal', 'small', 'medium', 'xlarge'],
    exact: true,
    ask: /Large Cheese Pizza is sold out right now/,
  },
  {
    name: 'a split pizza whose section is sold out in that size (Q-80)',
    code: 'VARIANT_UNAVAILABLE',
    path: 'lines.0.sections.parts.1.itemId',
    fix: 'replace',
    lines: [
      {
        ...pizza('large'),
        sections: {
          style: 'HALVES',
          parts: [
            { portion: 'LEFT', itemId: 'pizza_cheese' },
            { portion: 'RIGHT', itemId: 'pizza_veggie_delight' },
          ],
        },
      },
    ],
    menu: (m) => {
      const veggie = m.items.find((i) => i.id === 'pizza_veggie_delight');
      for (const v of veggie?.variants ?? []) if (v.sizeKey === 'large') v.available = false;
    },
    never: ['pizza_veggie_delight'],
    ask: /sold out right now/,
  },
  {
    name: 'two lines sent with the same id',
    code: 'LINE_ID_DUPLICATE',
    path: 'lines.1.lineId',
    fix: 'none',
    lines: [
      { ...pizza('large'), lineId: 'a' },
      { ...pizza('medium'), lineId: 'a' },
    ],
  },
  {
    name: 'a combo the menu does not have',
    code: 'COMBO_INVALID',
    path: 'lines.0.combo.comboId',
    fix: 'none',
    lines: [
      { ...pizza('large'), combo: { comboId: 'family_deal', instance: '1', slotId: 'pizza' } },
    ],
  },
];

/** Codes an AI cart cannot reach, and why (the catalog must name every code). */
const UNREACHABLE: Partial<Record<PricingErrorCode, string>> = {
  QUANTITY_INVALID: 'the AI cart schema refuses quantities below 1',
  COUPON_UNKNOWN: 'AI carts cannot carry coupon codes (Q-05)',
  COUPON_NOT_ELIGIBLE: 'AI carts cannot carry coupon codes (Q-05)',
  COUPON_EXPIRED: 'AI carts cannot carry coupon codes (Q-05)',
  COUPON_STACKING: 'AI carts cannot carry coupon codes (Q-05)',
  OUT_OF_ZONE: 'AI orders are pickup only for now',
  DELIVERY_UNRESOLVED: 'AI orders are pickup only for now',
  BELOW_DELIVERY_MINIMUM: 'AI orders are pickup only for now',
};
/** Codes that come from the shop, not the cart: covered with the error alone. */
const SHOP_LEVEL: PricingErrorCode[] = ['STORE_CLOSED', 'MENU_EMPTY'];

describe('clarifications for the AI agent (M7-T04)', () => {
  it('the catalog names every pricing error code', () => {
    const named = new Set<string>([
      ...CASES.map((c) => c.code),
      ...Object.keys(UNREACHABLE),
      ...SHOP_LEVEL,
    ]);
    expect(PricingErrorCodeSchema.options.filter((code) => !named.has(code))).toEqual([]);
  });

  it.each(CASES)('$code: $name', (c) => {
    const menu = fixture();
    c.menu?.(menu);
    const cart = CartSchema.parse({ lines: c.lines });
    const errors = errorsOf(cart, menu);
    const error = errors.find((e) => e.code === c.code && e.path === c.path);
    expect(error, JSON.stringify(errors)).toBeDefined();

    const clarifications = clarifyForAgent(errors, cart, menu);
    expect(clarifications).toHaveLength(errors.length);
    const found = clarifications.find((x) => x.code === c.code && x.path === c.path);
    if (found === undefined) throw new Error(`no clarification at ${c.path}`);
    const clarification = found;
    expect(clarification.fix).toBe(c.fix);
    expect(clarification.message).toBe(error?.message);
    // The question reads menu names to the caller, never ids.
    expect(clarification.ask).not.toMatch(/\b[a-z0-9]+_[a-z0-9_]+\b/);
    if (c.ask) expect(clarification.ask).toMatch(c.ask);

    const ids = clarification.options.map((o) => o.id);
    if (c.fix === 'none') expect(ids).toEqual([]);
    else expect(ids.length).toBeGreaterThan(0);
    expect(ids.length).toBeLessThanOrEqual(6);
    if (c.options && c.exact) expect(ids).toEqual(c.options);
    else for (const id of c.options ?? []) expect(ids).toContain(id);
    for (const id of c.never ?? []) expect(ids).not.toContain(id);
    for (const o of clarification.options) expect(o.name).not.toBe('');

    // Every option, put back as the clarification says, clears that error and breaks
    // nothing new on that line (a choice still to make is the next question, not a break).
    const line = /^lines\.\d+/.exec(c.path)?.[0] ?? c.path;
    const known = new Set(errors.map((e) => `${e.code}@${e.path ?? ''}`));
    for (const option of clarification.options) {
      const after = errorsOf(apply(cart, clarification, option.id), menu).filter(
        (e) =>
          (e.path === c.path && (c.fix === 'replace' || e.code === c.code)) ||
          ((e.path ?? '').startsWith(line) &&
            e.code !== 'REQUIRED_GROUP_MISSING' &&
            !known.has(`${e.code}@${e.path ?? ''}`)),
      );
      expect(after, `${option.id}: ${JSON.stringify(after)}`).toEqual([]);
    }
  });

  it('never asks "which one" with a single option to pick (G1 finding 4)', () => {
    let singles = 0;
    for (const c of CASES) {
      const menu = fixture();
      c.menu?.(menu);
      const cart = CartSchema.parse({ lines: c.lines });
      for (const x of clarifyForAgent(errorsOf(cart, menu), cart, menu)) {
        if (x.options.length !== 1) continue;
        singles += 1;
        // "What size Strawberry Pizza: Large?" lists one answer as if there were a choice.
        expect(x.ask, c.name).not.toMatch(/: [^:?]+\?$/);
      }
    }
    expect(singles).toBeGreaterThan(5);
  });

  it('says a lone fitting size fits, without claiming the item comes in one size only', () => {
    const menu = fixture();
    const cart = CartSchema.parse({ lines: [pizza('huge', [{ modifierId: 'strawberries' }])] });
    const [c] = clarifyForAgent(errorsOf(cart, menu), cart, menu);
    expect(c?.options.map((o) => o.id)).toEqual(['large']);
    expect(c?.ask).toBe('Only a Large Cheese Pizza fits this order. Would you like a Large?');
  });

  it('asks a missing choice with one option left as a yes or no', () => {
    const menu = fixture();
    for (const m of menu.modifiers)
      if (['coke', 'diet_coke', 'sprite', 'root_beer'].includes(m.id)) m.available = false;
    const cart = CartSchema.parse({ lines: [{ itemId: 'soda_2l', variantId: 'regular' }] });
    const [c] = clarifyForAgent(errorsOf(cart, menu), cart, menu);
    expect([c?.fix, c?.options.map((o) => o.id)]).toEqual(['add', ['orange']]);
    expect(c?.ask).toBe(
      'The 2 Liter Soda needs a flavor, and Orange is the one we have. Would you like Orange?',
    );
  });

  it('reads back a spoken name sent as an id, and both entries when it is ambiguous', () => {
    const menu = fixture();
    const cart = CartSchema.parse({ lines: [{ itemId: 'two_liter_soda', variantId: 'regular' }] });
    const [first] = clarifyForAgent(errorsOf(cart, menu), cart, menu);
    expect(first?.options.map((o) => o.id)).toContain('soda_2l');

    // "No sauce" is a pizza option and a wing option, but an item scopes its own options.
    const wings = CartSchema.parse({
      lines: [{ itemId: 'wings_10', variantId: 'regular', modifiers: [{ modifierId: 'nosauce' }] }],
    });
    const [scoped] = clarifyForAgent(errorsOf(wings, menu), wings, menu);
    expect(scoped?.options.map((o) => o.id)).toEqual(['wings_no_sauce']);
  });

  it('answers shop-level errors with the hub message and nothing to pick', () => {
    const menu = fixture();
    const cart = CartSchema.parse({ lines: [pizza('large')] });
    const errors: PricingError[] = SHOP_LEVEL.map((code) => ({
      code,
      message: `${code} message`,
      suggestions: [],
    }));
    const out = clarifyForAgent(errors, cart, menu);
    expect(out.map((c) => [c.code, c.fix, c.options.length])).toEqual(
      SHOP_LEVEL.map((code) => [code, 'none', 0]),
    );
    expect(out.every((c) => c.ask.length > 0)).toBe(true);
  });

  it('offers only options that are available, active and sold by phone', () => {
    const menu = fixture();
    const wings = menu.items.find((i) => i.id === 'wings_5');
    if (wings) wings.available = false;
    const garlic = menu.items.find((i) => i.id === 'garlic_bread');
    if (garlic) garlic.channels = ['COUNTER'];
    const breadsticks = menu.items.find((i) => i.id === 'breadsticks');
    if (breadsticks) breadsticks.available = false;
    const cart = CartSchema.parse({ lines: [{ itemId: 'breadsticks', variantId: 'regular' }] });
    const [c] = clarifyForAgent(errorsOf(cart, menu), cart, menu);
    // Out (wings 5), counter only (garlic bread) and the wrong size (garlic twists) are left out.
    expect(c?.options.map((o) => o.id)).toEqual(['wings_10']);
  });

  it('never offers an option that is out, or one this size does not come with', () => {
    const menu = fixture();
    const ranch = menu.modifiers.find((m) => m.id === 'ranch_dressing');
    if (ranch) ranch.available = false;
    const salad = CartSchema.parse({
      lines: [{ itemId: 'salad', variantId: 'regular', modifiers: [{ modifierId: 'pepperoni' }] }],
    });
    const [dressing] = clarifyForAgent(errorsOf(salad, menu), salad, menu);
    expect(dressing?.options.map((o) => o.id)).toEqual([
      'thousand_island',
      'italian_dressing',
      'blue_cheese',
      'no_dressing',
    ]);

    // Strawberries come on a Large only: a Small pizza never hears them offered.
    const small = CartSchema.parse({ lines: [pizza('small', [{ modifierId: 'strawberies' }])] });
    const [topping] = clarifyForAgent(errorsOf(small, menu), small, menu);
    expect(topping?.code).toBe('MODIFIER_UNKNOWN');
    expect(topping?.options.map((o) => o.id)).not.toContain('strawberries');
    const large = CartSchema.parse({ lines: [pizza('large', [{ modifierId: 'strawberies' }])] });
    const [onLarge] = clarifyForAgent(errorsOf(large, menu), large, menu);
    expect(onLarge?.options.map((o) => o.id)).toContain('strawberries');
  });

  it('offers taking off a topping that is already on the pizza', () => {
    const menu = fixture();
    const ham = menu.modifiers.find((m) => m.id === 'ham');
    if (ham) ham.allowsExtra = false;
    const cart = CartSchema.parse({
      lines: [
        {
          itemId: 'pizza_hawaiian',
          variantId: 'large',
          modifiers: [{ modifierId: 'ham', action: 'EXTRA' }],
        },
      ],
    });
    const [amount] = clarifyForAgent(errorsOf(cart, menu), cart, menu);
    expect(amount?.path).toBe('lines.0.modifiers.0.action');
    expect(amount?.options.map((o) => o.id)).toEqual(['ADD', 'LIGHT', 'ON_SIDE', 'REMOVE']);
    expect(amount?.options.at(-1)?.name).toBe('none (take it off)');
  });

  it('inside a section, offers only toppings that can go on part of a pizza', () => {
    const menu = fixture();
    const cart = CartSchema.parse({
      lines: [
        {
          itemId: 'pizza_cheese',
          variantId: 'large',
          sections: {
            style: 'HALVES',
            parts: [
              { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [{ modifierId: 'cheese' }] },
              { portion: 'RIGHT', itemId: 'pizza_cheese' },
            ],
          },
        },
      ],
    });
    const [c] = clarifyForAgent(errorsOf(cart, menu), cart, menu);
    expect(c?.code).toBe('MODIFIER_UNKNOWN');
    const ids = c?.options.map((o) => o.id) ?? [];
    // Extra, light and no cheese are whole-pizza choices: the hub refuses them in a section.
    for (const whole of ['extra_cheese', 'light_cheese', 'no_cheese'])
      expect(ids).not.toContain(whole);
    expect(ids).toContain('cream_cheese');
  });

  it('offers no swap when the topping is already on the pizza', () => {
    const menu = fixture();
    const cart = CartSchema.parse({
      lines: [
        {
          itemId: 'pizza_hawaiian',
          variantId: 'large',
          modifiers: [{ modifierId: 'ham', action: 'SUBSTITUTE' }],
        },
      ],
    });
    const [c] = clarifyForAgent(errorsOf(cart, menu), cart, menu);
    expect(c?.path).toBe('lines.0.modifiers.0.replacesModifierId');
    expect([c?.fix, c?.options]).toEqual(['none', []]);
    expect(c?.ask).toMatch(/Ham/);
  });

  it('offers a split pizza only sizes every section comes in', () => {
    const menu = fixture();
    const cart = CartSchema.parse({
      lines: [
        {
          itemId: 'pizza_cheese',
          variantId: 'huge',
          sections: {
            style: 'HALVES',
            parts: [
              { portion: 'LEFT', itemId: 'pizza_strawberry' },
              { portion: 'RIGHT', itemId: 'pizza_cheese' },
            ],
          },
        },
      ],
    });
    const [c] = clarifyForAgent(errorsOf(cart, menu), cart, menu);
    expect(c?.code).toBe('VARIANT_UNKNOWN');
    // The Strawberry Pizza comes in Large only.
    expect(c?.options.map((o) => o.id)).toEqual(['large']);
  });

  it('offers only sizes that keep the options already on the line', () => {
    const menu = fixture();
    const cart = CartSchema.parse({
      lines: [pizza('huge', [{ modifierId: 'strawberries' }])],
    });
    const [c] = clarifyForAgent(errorsOf(cart, menu), cart, menu);
    expect(c?.code).toBe('VARIANT_UNKNOWN');
    // Strawberries come on a Large only.
    expect(c?.options.map((o) => o.id)).toEqual(['large']);
  });

  it('never offers an option that would break a choice rule on the line', () => {
    const menu = fixture();
    const cart = CartSchema.parse({
      lines: [pizza('large', [{ modifierId: 'crust_pan' }, { modifierId: 'crust_regullar' }])],
    });
    const [c] = clarifyForAgent(errorsOf(cart, menu), cart, menu);
    expect(c?.code).toBe('MODIFIER_UNKNOWN');
    // Regular crust is the close name, but a pizza takes one crust and Pan is already on it.
    expect(c?.options.map((o) => o.id)).not.toContain('crust_regular');
  });

  it('offers only swaps the tier rule allows', () => {
    const menu = fixture();
    menu.policies.substitutionHigherTier = 'NOT_ALLOWED';
    const tiers: Record<string, 'A' | 'B' | 'C'> = { pepperoni: 'B', ham: 'A', pineapple: 'C' };
    for (const m of menu.modifiers) m.tier = tiers[m.id] ?? m.tier;
    const cart = CartSchema.parse({
      lines: [
        {
          itemId: 'pizza_hawaiian',
          variantId: 'large',
          modifiers: [{ modifierId: 'pepperoni', action: 'SUBSTITUTE' }],
        },
      ],
    });
    const [swap] = clarifyForAgent(errorsOf(cart, menu), cart, menu);
    expect(swap?.options.map((o) => o.id)).toEqual(['pineapple']);
  });

  it('lists only the options of the choice that has too many', () => {
    const menu = fixture();
    const cart = CartSchema.parse({
      lines: [
        pizza('large', [
          { modifierId: 'pepperoni' },
          { modifierId: 'crust_regular' },
          { modifierId: 'crust_pan' },
        ]),
      ],
    });
    const max = clarifyForAgent(errorsOf(cart, menu), cart, menu).find(
      (c) => c.code === 'MAX_SELECTIONS_EXCEEDED',
    );
    expect(max?.options.map((o) => o.id)).toEqual(['crust_regular', 'crust_pan']);
    expect(max?.keep).toBe(1);
  });

  it('offers a pizza section only pizzas in the line size', () => {
    const menu = fixture();
    const cart = CartSchema.parse({
      lines: [
        {
          itemId: 'pizza_cheese',
          variantId: 'small',
          sections: {
            style: 'HALVES',
            parts: [
              { portion: 'LEFT', itemId: 'garlic_bred' },
              { portion: 'RIGHT', itemId: 'pizza_cheese' },
            ],
          },
        },
      ],
    });
    const [part] = clarifyForAgent(errorsOf(cart, menu), cart, menu);
    expect(part?.path).toBe('lines.0.sections.parts.0.itemId');
    const offered = part?.options.map((o) => o.id) ?? [];
    expect(offered).not.toContain('garlic_bread');
    // The Strawberry Pizza comes in Large only, so it cannot be half of a Small.
    const sweet = CartSchema.parse({
      lines: [
        {
          itemId: 'pizza_cheese',
          variantId: 'small',
          sections: {
            style: 'HALVES',
            parts: [
              { portion: 'LEFT', itemId: 'strawberry_pizza' },
              { portion: 'RIGHT', itemId: 'pizza_cheese' },
            ],
          },
        },
      ],
    });
    const [half] = clarifyForAgent(errorsOf(sweet, menu), sweet, menu);
    expect(half?.code).toBe('ITEM_UNKNOWN');
    expect(half?.options.map((o) => o.id)).not.toContain('pizza_strawberry');
  });
});
