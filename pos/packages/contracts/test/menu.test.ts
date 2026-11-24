import { describe, expect, it } from 'vitest';
import {
  CartSchema,
  MenuDocumentSchema,
  normalizeSpokenName,
  QuoteRequestSchema,
  type MenuDocumentInput,
} from '../src/index';

/** Smallest document that exercises every collection. Prices are fake (placeholder). */
export function tinyMenu(): MenuDocumentInput {
  return {
    schemaVersion: 1,
    locationId: 'loc_test',
    currency: 'USD',
    status: 'placeholder',
    taxCategories: [{ id: 'prepared_food', name: 'Prepared food', rateBps: 0 }],
    categories: [
      { id: 'pizza', name: 'Pizza', sortOrder: 1 },
      { id: 'drinks', name: 'Drinks', sortOrder: 2 },
    ],
    items: [
      {
        id: 'pizza_cheese',
        categoryId: 'pizza',
        name: 'Cheese Pizza',
        kind: 'PIZZA',
        taxCategoryId: 'prepared_food',
        variants: [
          { id: 'medium', sizeKey: 'medium', name: 'Medium 12"', priceCents: 1299 },
          { id: 'large', sizeKey: 'large', name: 'Large 14"', priceCents: 1599 },
        ],
        modifierGroupIds: ['toppings'],
      },
      {
        id: 'pizza_combination',
        categoryId: 'pizza',
        name: 'Combination',
        kind: 'PIZZA',
        taxCategoryId: 'prepared_food',
        variants: [{ id: 'large', sizeKey: 'large', name: 'Large 14"', priceCents: 2199 }],
        modifierGroupIds: ['toppings'],
        recipe: { includedModifierIds: ['pepperoni', 'mushroom'] },
      },
      {
        id: 'soda_2l',
        categoryId: 'drinks',
        name: '2-Liter Soda',
        kind: 'STANDARD',
        taxCategoryId: 'prepared_food',
        variants: [{ id: 'regular', sizeKey: 'regular', name: '2 L', priceCents: 349 }],
      },
    ],
    modifierGroups: [
      {
        id: 'toppings',
        name: 'Toppings',
        modifierIds: ['pepperoni', 'mushroom', 'onion'],
        portionable: true,
      },
    ],
    modifiers: [
      {
        id: 'pepperoni',
        name: 'Pepperoni',
        pricesBySize: { medium: 150, large: 200 },
        allowsPortions: true,
        countsAsTopping: true,
      },
      {
        id: 'mushroom',
        name: 'Mushroom',
        pricesBySize: { medium: 150, large: 200 },
        allowsPortions: true,
        countsAsTopping: true,
      },
      {
        id: 'onion',
        name: 'Onion',
        defaultPriceCents: 100,
        allowsPortions: true,
        countsAsTopping: true,
      },
    ],
    combos: [
      {
        id: 'family_deal',
        name: 'Family Deal',
        priceCents: 2499,
        slots: [
          {
            id: 'pizza',
            name: 'Large pizza',
            eligibleItemIds: ['pizza_cheese'],
            sizeKeys: ['large'],
            includedToppingCount: 1,
          },
          { id: 'drink', name: '2-Liter', eligibleCategoryIds: ['drinks'] },
        ],
      },
    ],
    coupons: [
      {
        id: 'save5',
        code: 'SAVE5',
        description: '$5 off $25',
        type: 'FIXED',
        amountCents: 500,
        minSubtotalCents: 2500,
      },
      {
        id: 'tenoff',
        code: 'TENOFF',
        description: '10% off pizza',
        type: 'PERCENT',
        percentBps: 1000,
        appliesTo: { categoryIds: ['pizza'] },
      },
    ],
    priceRules: [
      {
        id: 'lunch',
        name: 'Lunch medium',
        days: ['MON', 'TUE'],
        startTime: '11:00',
        endTime: '14:00',
        overrides: [{ itemId: 'pizza_cheese', variantId: 'medium', priceCents: 999 }],
      },
    ],
    hours: { MON: [{ open: '11:00', close: '22:00' }] },
    delivery: {
      zones: [{ id: 'zone_a', name: 'Zone A', feeCents: 300, minimumSubtotalCents: 1500 }],
      feeTaxable: false,
    },
  };
}

function issuesOf(doc: unknown): string[] {
  const r = MenuDocumentSchema.safeParse(doc);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
}

describe('MenuDocumentSchema', () => {
  it('accepts the tiny menu and applies defaults', () => {
    const parsed = MenuDocumentSchema.parse(tinyMenu());
    expect(parsed.policies.splitPricing).toBe('MAX_SECTION');
    expect(parsed.policies.partialToppingPricing).toBe('FLAT_HALF');
    expect(parsed.policies.halfPortionFactor).toEqual({ numerator: 1, denominator: 2 });
    expect(parsed.items[0]?.available).toBe(true);
    expect(parsed.modifiers[2]?.pricesBySize).toEqual({});
  });

  it('rejects dangling references with a path to the offending field', () => {
    const doc = tinyMenu();
    doc.items[0]!.categoryId = 'nope';
    doc.items[0]!.modifierGroupIds = ['ghost'];
    doc.coupons![0]!.appliesTo = { itemIds: ['missing_item'], categoryIds: [] };
    doc.priceRules![0]!.overrides[0]!.variantId = 'xlarge';
    const issues = issuesOf(doc);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^items\.0\.categoryId: unknown category "nope"/),
        expect.stringMatching(/^items\.0\.modifierGroupIds\.0: unknown modifier group "ghost"/),
        expect.stringMatching(/^coupons\.0\.appliesTo\.itemIds\.0: unknown item "missing_item"/),
        expect.stringMatching(
          /^priceRules\.0\.overrides\.0\.variantId: item "pizza_cheese" has no variant "xlarge"/,
        ),
      ]),
    );
  });

  it('rejects duplicate ids and coupon codes', () => {
    const doc = tinyMenu();
    doc.modifiers.push({ id: 'onion', name: 'Onion again' });
    doc.coupons!.push({
      id: 'save5_dup',
      code: 'SAVE5',
      description: 'dup',
      type: 'FIXED',
      amountCents: 100,
    });
    const issues = issuesOf(doc);
    expect(issues.some((i) => i.includes('duplicate modifiers id "onion"'))).toBe(true);
    expect(issues.some((i) => i.includes('duplicate coupon code "SAVE5"'))).toBe(true);
  });

  it('checks recipe toppings belong to the item’s groups and only pizzas have recipes', () => {
    const doc = tinyMenu();
    doc.items[2]!.recipe = { includedModifierIds: ['pepperoni'] }; // soda with a recipe
    doc.items[1]!.recipe = { includedModifierIds: ['sausage'] }; // unknown topping
    const issues = issuesOf(doc);
    expect(issues.some((i) => i.startsWith('items.2.recipe: only PIZZA items'))).toBe(true);
    expect(issues.some((i) => i.includes('unknown modifier "sausage"'))).toBe(true);
  });

  it('requires the fields each coupon type needs', () => {
    const doc = tinyMenu();
    doc.coupons = [
      { id: 'p', code: 'PP', description: 'x', type: 'PERCENT' },
      { id: 'f', code: 'FF', description: 'x', type: 'FIXED' },
      { id: 's', code: 'SS', description: 'x', type: 'FIXED_PRICE_SET', setPriceCents: 999 },
      { id: 'i', code: 'II', description: 'x', type: 'FREE_ITEM', freeItemId: 'nope' },
      { id: 'b', code: 'BB', description: 'x', type: 'BOGO' },
      { id: 'd', code: 'DD', description: 'x', type: 'FREE_DELIVERY' },
    ];
    const issues = issuesOf(doc);
    expect(issues).toEqual(
      expect.arrayContaining([
        'coupons.0.percentBps: PERCENT coupon needs percentBps',
        'coupons.1.amountCents: FIXED coupon needs amountCents',
        'coupons.2.appliesTo: FIXED_PRICE_SET coupon needs appliesTo',
        'coupons.3.freeItemId: FREE_ITEM coupon needs freeItemId',
        'coupons.4.bogo: BOGO coupon needs bogo',
      ]),
    );
    expect(issues.some((i) => i.startsWith('coupons.5'))).toBe(false);
  });

  it('rejects topping prices for size keys no item uses, and bad group bounds', () => {
    const doc = tinyMenu();
    doc.modifiers[0]!.pricesBySize = { xlarge: 250 };
    doc.modifierGroups[0]!.minSelect = 3;
    doc.modifierGroups[0]!.maxSelect = 2;
    doc.modifierGroups[0]!.defaultModifierIds = ['sausage'];
    const issues = issuesOf(doc);
    expect(issues.some((i) => i.includes('no variant uses size key "xlarge"'))).toBe(true);
    expect(issues.some((i) => i.includes('minSelect exceeds maxSelect'))).toBe(true);
    expect(issues.some((i) => i.includes('default "sausage" is not in modifierIds'))).toBe(true);
  });

  it('refuses a group that needs more choices than it offers (A9-06a)', () => {
    const doc = tinyMenu();
    doc.modifierGroups[0]!.minSelect = 4; // three toppings, no maximum
    expect(issuesOf(doc)).toContain(
      'modifierGroups.0.minSelect: Toppings needs 4 choices but offers only 3, so nothing with it could be ordered',
    );
    // A repeated choice is still one choice.
    const repeated = tinyMenu();
    repeated.modifierGroups[0]!.modifierIds = ['pepperoni', 'pepperoni'];
    repeated.modifierGroups[0]!.minSelect = 2;
    expect(issuesOf(repeated).some((i) => i.includes('offers only 1'))).toBe(true);
    const exact = tinyMenu();
    exact.modifierGroups[0]!.minSelect = 3;
    expect(issuesOf(exact)).toEqual([]);
  });

  it('refuses size keys no item has on a topping or a combo slot (A9-06b)', () => {
    const doc = tinyMenu();
    doc.modifiers[0]!.sizeKeys = ['large', 'xlarge'];
    doc.combos![0]!.slots[0]!.sizeKeys = ['family'];
    expect(issuesOf(doc)).toEqual([
      'modifiers.0.sizeKeys.1: no variant uses size key "xlarge"',
      'combos.0.slots.0.sizeKeys.0: no variant uses size key "family"',
    ]);
  });

  it('refuses free-item rules that name items or categories the menu does not have (A9-06c)', () => {
    const doc = tinyMenu();
    doc.complimentary = [
      {
        id: 'ranch',
        label: 'Ranch',
        itemId: 'side_ranch',
        grants: [
          {
            kind: 'PER_UNIT',
            selector: { itemIds: ['pizza_cheese', 'wings'], categoryIds: ['salads'] },
            quantity: 1,
          },
        ],
      },
    ];
    expect(issuesOf(doc)).toEqual([
      'complimentary.0.itemId: unknown item "side_ranch"',
      'complimentary.0.grants.0.selector.itemIds.1: unknown item "wings"',
      'complimentary.0.grants.0.selector.categoryIds.0: unknown category "salads"',
    ]);
    const ok = tinyMenu();
    ok.complimentary = [
      {
        id: 'ranch',
        label: 'Ranch',
        grants: [{ kind: 'PER_ORDER', selector: { categoryIds: ['pizza'] }, quantity: 1 }],
      },
    ];
    expect(issuesOf(ok)).toEqual([]);
  });

  // Owner, 2026-11-23: a pizza earns no free ranch on a delivery. The limit is data on the
  // grant, and optional, so every menu saved before it stays valid and means what it meant.
  it('a free-item grant may be limited to order types; without the list it is every type', () => {
    const grants = (extra: Record<string, unknown> = {}) => {
      const doc = tinyMenu();
      doc.complimentary = [
        {
          id: 'ranch',
          label: 'Ranch',
          grants: [
            { kind: 'PER_ORDER', selector: { categoryIds: ['pizza'] }, quantity: 1, ...extra },
          ],
        },
      ] as MenuDocumentInput['complimentary'];
      return doc;
    };
    const parsed = (extra?: Record<string, unknown>) =>
      MenuDocumentSchema.parse(grants(extra)).complimentary[0]?.grants[0];

    // A menu saved before the field: valid, and nothing is added to it (same shape, same checksum).
    const old = parsed();
    expect(old).toEqual({
      kind: 'PER_ORDER',
      selector: { itemIds: [], categoryIds: ['pizza'], sizeKeys: [] },
      quantity: 1,
    });
    expect(old !== undefined && 'fulfillmentTypes' in old).toBe(false);

    // The order types are the ones a quote's context and an order use.
    expect(
      parsed({ fulfillmentTypes: ['PICKUP', 'DINE_IN', 'CATERING'] })?.fulfillmentTypes,
    ).toEqual(['PICKUP', 'DINE_IN', 'CATERING']);
    expect(parsed({ fulfillmentTypes: ['DELIVERY'] })?.fulfillmentTypes).toEqual(['DELIVERY']);

    // Not an order type, and a list that would give it to nobody, are refused with the place.
    expect(issuesOf(grants({ fulfillmentTypes: ['TAKEOUT'] }))[0]).toMatch(
      /^complimentary\.0\.grants\.0\.fulfillmentTypes\.0: /,
    );
    expect(issuesOf(grants({ fulfillmentTypes: [] }))).toEqual([
      'complimentary.0.grants.0.fulfillmentTypes: list at least one order type, or leave the list out for every order type',
    ]);
    expect(issuesOf(grants({ fulfillmentTypes: 'PICKUP' }))[0]).toMatch(
      /^complimentary\.0\.grants\.0\.fulfillmentTypes: /,
    );
  });

  it('enforces id, time and money formats', () => {
    const doc = tinyMenu();
    doc.categories[0]!.id = 'Pizza!';
    doc.hours = { MON: [{ open: '9am', close: '22:00' }] };
    doc.items[2]!.variants[0]!.priceCents = 3.49;
    const issues = issuesOf(doc);
    expect(issues.some((i) => i.startsWith('categories.0.id'))).toBe(true);
    expect(issues.some((i) => i.startsWith('hours.MON.0.open'))).toBe(true);
    expect(issues.some((i) => i.startsWith('items.2.variants.0.priceCents'))).toBe(true);
  });
});

describe('CartSchema / QuoteRequestSchema', () => {
  it('parses a half-and-half pizza line with defaults and no prices anywhere', () => {
    const cart = CartSchema.parse({
      lines: [
        {
          itemId: 'pizza_cheese',
          variantId: 'large',
          halves: {
            LEFT: {
              itemId: 'pizza_combination',
              modifiers: [{ modifierId: 'onion', action: 'REMOVE' }],
            },
            RIGHT: {
              itemId: 'pizza_cheese',
              modifiers: [{ modifierId: 'pepperoni', action: 'EXTRA' }],
            },
          },
          modifiers: [{ modifierId: 'mushroom' }],
        },
      ],
      couponCodes: ['SAVE5'],
    });
    expect(cart.lines[0]?.quantity).toBe(1);
    expect(cart.lines[0]?.modifiers[0]).toEqual({
      modifierId: 'mushroom',
      action: 'ADD',
      portion: 'WHOLE',
      quantity: 1,
    });
    expect(JSON.stringify(cart)).not.toMatch(/cents|price/i);
  });

  it('rejects a quote without channel or with a bad timestamp', () => {
    const bad = QuoteRequestSchema.safeParse({
      cart: { lines: [] },
      context: { at: 'yesterday', fulfillmentType: 'PICKUP' },
    });
    expect(bad.success).toBe(false);
    const ok = QuoteRequestSchema.safeParse({
      cart: { lines: [] },
      context: { at: '2026-11-07T19:00:00-08:00', channel: 'COUNTER', fulfillmentType: 'PICKUP' },
    });
    expect(ok.success).toBe(true);
  });
});

describe('spoken-name aliases (M7-T02)', () => {
  it('normalizes what a caller says the same way for names and aliases', () => {
    expect(normalizeSpokenName('  Pep-Peróni!! ')).toBe('pep peroni');
    expect(normalizeSpokenName('2-Liter   Soda')).toBe('2 liter soda');
    expect(normalizeSpokenName("Hawaiian's")).toBe('hawaiians');
    expect(normalizeSpokenName('***')).toBe('');
  });

  it('defaults to no aliases and keeps the ones given, trimmed', () => {
    const doc = tinyMenu();
    doc.items[0]!.aliases = ['  cheese pie ', 'plain'];
    doc.modifiers[0]!.aliases = ['pep', 'roni'];
    const parsed = MenuDocumentSchema.parse(doc);
    expect(parsed.items[0]?.aliases).toEqual(['cheese pie', 'plain']);
    expect(parsed.items[1]?.aliases).toEqual([]);
    expect(parsed.modifiers[0]?.aliases).toEqual(['pep', 'roni']);
  });

  it('refuses an alias that would make a spoken name ambiguous', () => {
    const doc = tinyMenu();
    // Another item's name, said differently.
    doc.items[0]!.aliases = ['COMBINATION'];
    // The same alias on two toppings.
    doc.modifiers[0]!.aliases = ['the usual'];
    doc.modifiers[1]!.aliases = ['The Usual!'];
    // An alias that is just the entry's own name, and one that is empty once normalized.
    doc.items[2]!.aliases = ['2 liter soda', '!!'];
    expect(issuesOf(doc)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^items\.0\.aliases\.0: .*"Combination"/),
        expect.stringMatching(/^modifiers\.1\.aliases\.0: .*"Pepperoni"/),
        expect.stringMatching(/^items\.2\.aliases\.0: .*own name/),
        expect.stringMatching(/^items\.2\.aliases\.1: .*letters or digits/),
      ]),
    );
  });

  it('lets items and toppings share a spoken name (the agent knows which it is asking for)', () => {
    const doc = tinyMenu();
    doc.items[0]!.aliases = ['pepperoni'];
    expect(issuesOf(doc)).toEqual([]);
  });

  it('checks option aliases within each item that offers them', () => {
    // A second "Pepperoni" option offered only on the soda (like a sandwich's own jalapeño).
    const doc = tinyMenu();
    doc.modifierGroups.push({ id: 'soda_extras', name: 'Extras', modifierIds: ['pep_soda'] });
    doc.modifiers.push({ id: 'pep_soda', name: 'Pepperoni', aliases: ['the usual'] });
    doc.items[2]!.modifierGroupIds = ['soda_extras'];
    doc.modifiers[0]!.aliases = ['the usual'];
    // Two options never offered together may share an alias.
    expect(issuesOf(doc)).toEqual([]);
    // Offered together, they may not.
    doc.items[2]!.modifierGroupIds = ['soda_extras', 'toppings'];
    expect(issuesOf(doc).join()).toMatch(/aliases\.0: "the usual" already names "Pepperoni"/);
  });

  it('refuses a repeated alias or a comma, reads "&" as "and", and lets inactive items free a name', () => {
    expect(normalizeSpokenName('Mac & Cheese')).toBe('mac and cheese');
    const doc = tinyMenu();
    doc.items[0]!.aliases = ['plain', 'PLAIN', 'salt, pepper'];
    const issues = issuesOf(doc);
    expect(issues).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^items\.0\.aliases\.1: .*listed twice/),
        expect.stringMatching(/^items\.0\.aliases\.2: .*comma/),
      ]),
    );
    const freed = tinyMenu();
    freed.items[1]!.active = false;
    freed.items[0]!.aliases = ['combination'];
    expect(issuesOf(freed)).toEqual([]);
    // An inactive item still gets the per-entry checks.
    freed.items[1]!.aliases = ['Combination'];
    expect(issuesOf(freed).join()).toMatch(/items.1.aliases.0: .*own name/);
  });
});

describe('combo slots and the combo window (wave 21)', () => {
  it('a slot may name its line; blank or overlong names are refused', async () => {
    const { ComboSlotSchema, PricingContextSchema } = await import('../src/index');
    const slot = { id: 'salad', name: 'Salad', eligibleItemIds: ['salad'] };
    expect(ComboSlotSchema.parse(slot).lineName).toBeUndefined();
    expect(ComboSlotSchema.parse({ ...slot, lineName: ' Single serving salad ' }).lineName).toBe(
      'Single serving salad',
    );
    expect(ComboSlotSchema.safeParse({ ...slot, lineName: '  ' }).success).toBe(false);
    expect(ComboSlotSchema.safeParse({ ...slot, lineName: 'x'.repeat(61) }).success).toBe(false);
    const ctx = {
      locationId: 'l',
      at: '2026-11-16T16:01:00-08:00',
      channel: 'COUNTER',
      fulfillmentType: 'PICKUP',
    };
    expect(PricingContextSchema.parse(ctx).comboWindowAt).toBeUndefined();
    expect(
      PricingContextSchema.parse({ ...ctx, comboWindowAt: '2026-11-16T15:58:00-08:00' })
        .comboWindowAt,
    ).toBe('2026-11-16T15:58:00-08:00');
    expect(PricingContextSchema.safeParse({ ...ctx, comboWindowAt: 'soon' }).success).toBe(false);
    // A client cannot set it: a quote request carrying it has it stripped.
    const { locationId: _l, ...requestContext } = ctx;
    const request = QuoteRequestSchema.parse({
      cart: { lines: [] },
      context: { ...requestContext, comboWindowAt: '2026-11-16T12:00:00-08:00' },
    });
    expect(request.context).not.toHaveProperty('comboWindowAt');
  });
});
