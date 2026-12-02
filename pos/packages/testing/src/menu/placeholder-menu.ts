import { MenuDocumentSchema, type MenuDocument, type MenuDocumentInput } from '@cassidys/contracts';

/**
 * PLACEHOLDER MENU — every price in this file is fake.
 *
 * A realistic independent-pizzeria menu (M2-T02) that the pricing tests use
 * until the owner's real menu arrives through the CSV templates in
 * `docs/discovery/menu-template/` and the M0-T04 importer. It makes no claim
 * to be Cassidy's items or prices: `status` is `'placeholder'`, and no pricing
 * fixture built on it may be marked `verified` (BLUEPRINT §9.10) until the
 * real menu has replaced it.
 *
 * Shape and ids mirror the CSV templates so the importer can round-trip it:
 * size keys `small|medium|large|xlarge|regular`, modifier ids like
 * `pepperoni`, `crust_original`, `sauce_red`, item ids like `pizza_cheese`.
 *
 * Decisions documented here (see the task report for the rest):
 * - Tiers follow the template README: A = regular, B = premium, C = top-tier.
 *   A swap is free when the new topping's tier is the same or lower (Q-04).
 * - Topping prices per whole pizza, cents, by size (small/medium/large/xlarge):
 *   tier A 125/150/200/250 · tier B 200/225/275/325 · tier C 250/275/325/375.
 * - Tax rates are all 0 bps until Q-01 is answered.
 * - `policies` is left to the schema defaults on purpose: those defaults are
 *   the placeholders for Q-02 (half-portion factor, portion modes), Q-03
 *   (half-and-half pricing), Q-04 (extra/double/light, removal credit,
 *   substitution tiers), Q-05 (coupon stacking), Q-06 (delivery fee tax) and
 *   Q-07 (manager discount threshold).
 */

type ItemInput = MenuDocumentInput['items'][number];
type VariantInput = ItemInput['variants'][number];
type ModifierInput = MenuDocumentInput['modifiers'][number];
type Tier = NonNullable<ModifierInput['tier']>;

const PIZZA_SIZE_KEYS = ['small', 'medium', 'large', 'xlarge'] as const;
type PizzaSizeKey = (typeof PIZZA_SIZE_KEYS)[number];
type PizzaPrices = Record<PizzaSizeKey, number>;

const PIZZA_SIZE_NAMES: Record<PizzaSizeKey, string> = {
  small: 'Small 10"',
  medium: 'Medium 12"',
  large: 'Large 14"',
  xlarge: 'X-Large 16"',
};

/** Whole-pizza topping prices by tier (cents). */
const TOPPING_PRICES: Record<Tier, PizzaPrices> = {
  A: { small: 125, medium: 150, large: 200, xlarge: 250 },
  B: { small: 200, medium: 225, large: 275, xlarge: 325 },
  C: { small: 250, medium: 275, large: 325, xlarge: 375 },
};

const PIZZA_GROUPS = ['crust', 'sauce', 'toppings', 'bake', 'cut'];

function pizzaVariants(prices: PizzaPrices): VariantInput[] {
  return PIZZA_SIZE_KEYS.map((sizeKey, i) => ({
    id: sizeKey,
    sizeKey,
    name: PIZZA_SIZE_NAMES[sizeKey],
    priceCents: prices[sizeKey],
    sortOrder: i + 1,
  }));
}

function topping(id: string, name: string, tier: Tier, printLabel?: string): ModifierInput {
  const m: ModifierInput = {
    id,
    name,
    pricesBySize: { ...TOPPING_PRICES[tier] },
    allowsPortions: true,
    allowsExtra: true,
    countsAsTopping: true,
    tier,
  };
  if (printLabel !== undefined) m.printLabel = printLabel;
  return m;
}

/** A free, whole-pizza-only choice (crust, sauce, bake, cut, wing sauce, dressing). */
function choice(id: string, name: string, extra: Partial<ModifierInput> = {}): ModifierInput {
  return { id, name, allowsPortions: false, allowsExtra: false, countsAsTopping: false, ...extra };
}

function specialty(
  id: string,
  name: string,
  description: string,
  prices: PizzaPrices,
  includedModifierIds: string[],
  sortOrder: number,
): ItemInput {
  return {
    id,
    categoryId: 'specialty_pizza',
    name,
    description,
    kind: 'PIZZA',
    taxCategoryId: 'prepared_food',
    variants: pizzaVariants(prices),
    modifierGroupIds: [...PIZZA_GROUPS],
    recipe: { includedModifierIds },
    sortOrder,
  };
}

function single(
  id: string,
  categoryId: string,
  name: string,
  priceCents: number,
  extra: Partial<ItemInput> = {},
): ItemInput {
  return {
    id,
    categoryId,
    name,
    kind: 'STANDARD',
    taxCategoryId: 'prepared_food',
    variants: [{ id: 'regular', sizeKey: 'regular', name: 'Regular', priceCents }],
    ...extra,
  };
}

/** The ids of the six specialty pizzas, in menu order. */
export const PLACEHOLDER_SPECIALTY_IDS = [
  'pizza_combination',
  'pizza_meat_lovers',
  'pizza_veggie',
  'pizza_hawaiian',
  'pizza_bbq_chicken',
  'pizza_margherita',
] as const;

/**
 * The placeholder menu as schema *input* (defaults not yet applied). Returns a
 * fresh object on every call so tests may mutate it freely.
 */
export function placeholderMenuInput(locationId = 'loc_placeholder'): MenuDocumentInput {
  const toppings: ModifierInput[] = [
    // Meats
    topping('pepperoni', 'Pepperoni', 'A'),
    topping('sausage', 'Italian Sausage', 'A'),
    topping('ham', 'Ham', 'A'),
    topping('bacon', 'Bacon', 'A'),
    topping('salami', 'Salami', 'A'),
    topping('chicken', 'Grilled Chicken', 'B'),
    topping('meatball', 'Meatball', 'B'),
    topping('anchovy', 'Anchovy', 'A'),
    // Vegetables
    topping('mushroom', 'Mushroom', 'A', 'MUSH'),
    topping('onion', 'Red Onion', 'A'),
    topping('green_pepper', 'Green Pepper', 'A', 'GRN PEP'),
    topping('black_olive', 'Black Olive', 'A', 'BLK OLV'),
    topping('jalapeno', 'Jalapeño', 'A', 'JALAP'),
    topping('tomato', 'Fresh Tomato', 'A'),
    topping('pineapple', 'Pineapple', 'A', 'PINEAPL'),
    topping('spinach', 'Spinach', 'A'),
    topping('garlic', 'Fresh Garlic', 'A'),
    topping('artichoke', 'Artichoke Hearts', 'C'),
    // Cheeses
    topping('extra_cheese', 'Extra Cheese', 'A', 'XTRA CHZ'),
    topping('feta', 'Feta', 'B'),
  ];

  return {
    schemaVersion: 1,
    locationId,
    currency: 'USD',
    status: 'placeholder',
    name: 'Placeholder Pizzeria (fake prices)',
    notes:
      'PLACEHOLDER MENU: fake prices for pricing tests. Replace with the owner menu via the CSV importer (M0-T04) before marking any fixture verified.',

    taxCategories: [
      { id: 'prepared_food', name: 'Prepared food', rateBps: 0 },
      { id: 'beverage', name: 'Beverage', rateBps: 0 },
      { id: 'non_taxable', name: 'Non-taxable', rateBps: 0 },
    ],

    categories: [
      { id: 'pizza', name: 'Build Your Own Pizza', sortOrder: 1, kitchenStation: 'make_line' },
      {
        id: 'specialty_pizza',
        name: 'Specialty Pizzas',
        sortOrder: 2,
        kitchenStation: 'make_line',
      },
      { id: 'wings', name: 'Wings', sortOrder: 3, kitchenStation: 'fryer' },
      { id: 'salads', name: 'Salads', sortOrder: 4, kitchenStation: 'cold' },
      { id: 'sides', name: 'Sides', sortOrder: 5, kitchenStation: 'make_line' },
      { id: 'drinks', name: 'Drinks', sortOrder: 6, kitchenStation: 'expo' },
      { id: 'specials', name: 'Specials', sortOrder: 7 },
    ],

    items: [
      // ---- build your own -----------------------------------------------------
      {
        id: 'pizza_cheese',
        categoryId: 'pizza',
        name: 'Build Your Own Pizza',
        description: 'Red sauce and mozzarella. Add any toppings.',
        kind: 'PIZZA',
        taxCategoryId: 'prepared_food',
        variants: pizzaVariants({ small: 1099, medium: 1399, large: 1599, xlarge: 1899 }),
        modifierGroupIds: [...PIZZA_GROUPS],
        sortOrder: 1,
      },
      {
        id: 'pizza_cheese_gf',
        categoryId: 'pizza',
        name: 'Gluten-Free Pizza',
        description: 'Gluten-free crust, red sauce and mozzarella. Medium only.',
        kind: 'PIZZA',
        taxCategoryId: 'prepared_food',
        variants: [{ id: 'medium', sizeKey: 'medium', name: 'Medium 12"', priceCents: 1699 }],
        // No crust group: the crust is the item.
        modifierGroupIds: ['sauce', 'toppings', 'bake', 'cut'],
        sortOrder: 2,
      },

      // ---- specialty pizzas ---------------------------------------------------
      specialty(
        'pizza_combination',
        'Combination',
        'Pepperoni, sausage, mushroom, onion, green pepper, black olive.',
        { small: 1499, medium: 1849, large: 2149, xlarge: 2499 },
        ['pepperoni', 'sausage', 'mushroom', 'onion', 'green_pepper', 'black_olive'],
        1,
      ),
      specialty(
        'pizza_meat_lovers',
        "Meat Lover's",
        'Pepperoni, sausage, ham, bacon, salami.',
        { small: 1599, medium: 1949, large: 2249, xlarge: 2599 },
        ['pepperoni', 'sausage', 'ham', 'bacon', 'salami'],
        2,
      ),
      specialty(
        'pizza_veggie',
        'Garden Veggie',
        'Mushroom, onion, green pepper, black olive, tomato.',
        { small: 1399, medium: 1749, large: 2049, xlarge: 2399 },
        ['mushroom', 'onion', 'green_pepper', 'black_olive', 'tomato'],
        3,
      ),
      specialty(
        'pizza_hawaiian',
        'Hawaiian',
        'Ham, pineapple, bacon.',
        { small: 1349, medium: 1699, large: 1999, xlarge: 2349 },
        ['ham', 'pineapple', 'bacon'],
        4,
      ),
      specialty(
        'pizza_bbq_chicken',
        'BBQ Chicken',
        'Grilled chicken, red onion, bacon. Ask for BBQ sauce.',
        { small: 1549, medium: 1899, large: 2199, xlarge: 2549 },
        ['chicken', 'onion', 'bacon'],
        5,
      ),
      specialty(
        'pizza_margherita',
        'Margherita',
        'Fresh tomato, garlic, extra mozzarella.',
        { small: 1299, medium: 1649, large: 1949, xlarge: 2299 },
        ['tomato', 'garlic', 'extra_cheese'],
        6,
      ),

      // ---- wings ----------------------------------------------------------------
      {
        id: 'wings',
        categoryId: 'wings',
        name: 'Bone-In Wings',
        description: 'Tossed in your choice of sauce.',
        kind: 'STANDARD',
        taxCategoryId: 'prepared_food',
        variants: [
          { id: 'six', sizeKey: 'six', name: '6 piece', priceCents: 899, sortOrder: 1 },
          { id: 'twelve', sizeKey: 'twelve', name: '12 piece', priceCents: 1599, sortOrder: 2 },
          {
            id: 'twentyfour',
            sizeKey: 'twentyfour',
            name: '24 piece',
            priceCents: 2899,
            sortOrder: 3,
          },
        ],
        modifierGroupIds: ['wing_sauce', 'wing_extras'],
      },

      // ---- salads ---------------------------------------------------------------
      {
        id: 'salad_garden',
        categoryId: 'salads',
        name: 'Garden Salad',
        description: 'Lettuce, tomato, cucumber, croutons.',
        kind: 'STANDARD',
        taxCategoryId: 'prepared_food',
        variants: [
          { id: 'small', sizeKey: 'small', name: 'Small', priceCents: 599, sortOrder: 1 },
          { id: 'large', sizeKey: 'large', name: 'Large', priceCents: 899, sortOrder: 2 },
        ],
        modifierGroupIds: ['dressing'],
        sortOrder: 1,
      },
      {
        id: 'salad_caesar',
        categoryId: 'salads',
        name: 'Caesar Salad',
        description: 'Romaine, parmesan, croutons.',
        kind: 'STANDARD',
        taxCategoryId: 'prepared_food',
        variants: [
          { id: 'small', sizeKey: 'small', name: 'Small', priceCents: 699, sortOrder: 1 },
          { id: 'large', sizeKey: 'large', name: 'Large', priceCents: 999, sortOrder: 2 },
        ],
        modifierGroupIds: ['dressing'],
        sortOrder: 2,
      },

      // ---- sides ----------------------------------------------------------------
      single('breadsticks', 'sides', 'Breadsticks', 599, {
        description: 'Eight sticks with marinara.',
        sortOrder: 1,
      }),
      single('garlic_knots', 'sides', 'Garlic Knots', 549, {
        description: 'Six knots with marinara.',
        sortOrder: 2,
      }),
      single('cheesy_bread', 'sides', 'Cheesy Bread', 799, {
        description: 'Garlic bread with melted mozzarella.',
        sortOrder: 3,
      }),

      // ---- drinks ---------------------------------------------------------------
      single('soda_can', 'drinks', 'Can of Soda', 149, { taxCategoryId: 'beverage', sortOrder: 1 }),
      single('soda_2l', 'drinks', '2-Liter Soda', 349, { taxCategoryId: 'beverage', sortOrder: 2 }),
      single('bottled_water', 'drinks', 'Bottled Water', 199, {
        taxCategoryId: 'beverage',
        sortOrder: 3,
      }),
    ],

    modifierGroups: [
      {
        id: 'crust',
        name: 'Crust',
        minSelect: 1,
        maxSelect: 1,
        defaultModifierIds: ['crust_original'],
        modifierIds: ['crust_original', 'crust_thin', 'crust_deep_dish'],
        sortOrder: 1,
      },
      {
        id: 'sauce',
        name: 'Sauce',
        minSelect: 1,
        maxSelect: 1,
        defaultModifierIds: ['sauce_red'],
        modifierIds: ['sauce_red', 'sauce_white', 'sauce_bbq', 'sauce_pesto'],
        sortOrder: 2,
      },
      {
        id: 'toppings',
        name: 'Toppings',
        minSelect: 0,
        maxSelect: null,
        modifierIds: toppings.map((t) => t.id),
        portionable: true,
        sortOrder: 3,
      },
      {
        id: 'bake',
        name: 'Bake',
        minSelect: 0,
        maxSelect: 1,
        modifierIds: ['bake_well_done', 'bake_light'],
        sortOrder: 4,
      },
      {
        id: 'cut',
        name: 'Cut',
        minSelect: 0,
        maxSelect: 1,
        modifierIds: ['cut_square', 'cut_extra_slices'],
        sortOrder: 5,
      },
      {
        id: 'wing_sauce',
        name: 'Wing Sauce',
        minSelect: 1,
        maxSelect: 1,
        defaultModifierIds: ['wing_buffalo'],
        modifierIds: ['wing_buffalo', 'wing_bbq', 'wing_garlic_parm', 'wing_plain'],
        sortOrder: 1,
      },
      {
        id: 'wing_extras',
        name: 'Wing Extras',
        minSelect: 0,
        maxSelect: null,
        modifierIds: ['side_ranch', 'side_blue_cheese'],
        sortOrder: 2,
      },
      {
        id: 'dressing',
        name: 'Dressing',
        minSelect: 1,
        maxSelect: 1,
        defaultModifierIds: ['dressing_ranch'],
        modifierIds: ['dressing_ranch', 'dressing_italian', 'dressing_caesar', 'dressing_balsamic'],
        sortOrder: 1,
      },
    ],

    modifiers: [
      // Crust (deep dish costs more on the two big sizes; free on small/medium).
      choice('crust_original', 'Original'),
      choice('crust_thin', 'Thin'),
      choice('crust_deep_dish', 'Deep Dish', { pricesBySize: { large: 150, xlarge: 150 } }),
      // Sauce
      choice('sauce_red', 'Red Sauce', { allowsExtra: true }),
      choice('sauce_white', 'Garlic White Sauce', { allowsExtra: true }),
      choice('sauce_bbq', 'BBQ Sauce', { allowsExtra: true }),
      choice('sauce_pesto', 'Pesto', { allowsExtra: true }),
      // Toppings
      ...toppings,
      // Bake
      choice('bake_well_done', 'Well Done', { printLabel: 'WELL DONE' }),
      choice('bake_light', 'Light Bake', { printLabel: 'LITE BAKE' }),
      // Cut
      choice('cut_square', 'Square Cut', { printLabel: 'SQ CUT' }),
      choice('cut_extra_slices', 'Extra Slices', { printLabel: 'XTRA SLICE' }),
      // Wings
      choice('wing_buffalo', 'Buffalo', { allowsExtra: true }),
      choice('wing_bbq', 'BBQ', { allowsExtra: true }),
      choice('wing_garlic_parm', 'Garlic Parmesan', { allowsExtra: true }),
      choice('wing_plain', 'Plain'),
      choice('side_ranch', 'Ranch', { pricesBySize: { six: 75, twelve: 125, twentyfour: 200 } }),
      choice('side_blue_cheese', 'Blue Cheese', {
        pricesBySize: { six: 75, twelve: 125, twentyfour: 200 },
      }),
      // Dressing
      choice('dressing_ranch', 'Ranch', { allowsExtra: true }),
      choice('dressing_italian', 'Italian', { allowsExtra: true }),
      choice('dressing_caesar', 'Caesar', { allowsExtra: true }),
      choice('dressing_balsamic', 'Balsamic Vinaigrette', { allowsExtra: true }),
    ],

    combos: [
      {
        id: 'family_deal',
        name: 'Family Deal',
        priceCents: 2999,
        slots: [
          {
            id: 'pizza',
            name: 'Large 1-topping pizza',
            eligibleItemIds: ['pizza_cheese'],
            eligibleCategoryIds: ['specialty_pizza'],
            sizeKeys: ['large'],
            includedToppingCount: 1,
            // The "+$3.00 for any specialty" rule, spelled out per specialty item (an
            // upgrade may also key on categoryId; the golden fixtures pin this form).
            upgrades: PLACEHOLDER_SPECIALTY_IDS.map((itemId) => ({ itemId, extraCents: 300 })),
          },
          { id: 'side', name: 'Breadsticks', eligibleItemIds: ['breadsticks'] },
          { id: 'drink', name: '2-Liter', eligibleItemIds: ['soda_2l'] },
        ],
      },
      {
        id: 'two_mediums',
        name: 'Two Medium 1-Topping Pizzas',
        priceCents: 2299,
        slots: [
          {
            id: 'pizza_1',
            name: 'First medium pizza',
            eligibleItemIds: ['pizza_cheese'],
            sizeKeys: ['medium'],
            includedToppingCount: 1,
          },
          {
            id: 'pizza_2',
            name: 'Second medium pizza',
            eligibleItemIds: ['pizza_cheese'],
            sizeKeys: ['medium'],
            includedToppingCount: 1,
          },
        ],
      },
      {
        // No window here, so placeholder fixtures price it at any hour; a combo can carry
        // `days`, `startTime` and `endTime` (Cassidy's lunch specials do), checked by the engine.
        id: 'lunch_special',
        name: 'Lunch Special',
        priceCents: 899,
        slots: [
          {
            id: 'pizza',
            name: 'Small 1-topping pizza',
            eligibleItemIds: ['pizza_cheese'],
            sizeKeys: ['small'],
            includedToppingCount: 1,
          },
          { id: 'drink', name: 'Can of soda', eligibleItemIds: ['soda_can'] },
        ],
      },
    ],

    coupons: [
      {
        id: 'save5',
        code: 'SAVE5',
        description: '$5 off any order of $25 or more',
        type: 'FIXED',
        amountCents: 500,
        minSubtotalCents: 2500,
      },
      {
        id: 'tenoff',
        code: 'TENOFF',
        description: '10% off pizzas',
        type: 'PERCENT',
        percentBps: 1000,
        appliesTo: { categoryIds: ['pizza', 'specialty_pizza'] },
      },
      {
        id: 'bogo50',
        code: 'BOGO50',
        description: 'Buy one pizza, get the second (cheaper) one 50% off',
        type: 'BOGO',
        bogo: { buy: 1, get: 1, discountBps: 5000 },
        appliesTo: { categoryIds: ['pizza', 'specialty_pizza'] },
      },
      {
        id: 'freedeliv',
        code: 'FREEDELIV',
        description: 'Free delivery on orders of $30 or more',
        type: 'FREE_DELIVERY',
        minSubtotalCents: 3000,
        fulfillmentTypes: ['DELIVERY'],
      },
      {
        id: 'freeknots',
        code: 'FREEKNOTS',
        description: 'Free garlic knots with any order of $35 or more',
        type: 'FREE_ITEM',
        freeItemId: 'garlic_knots',
        minSubtotalCents: 3500,
        automatic: false,
      },
      {
        // The only automatic (line-level) deal. CouponSchema.appliesTo has no
        // size selector, so "medium" lives in the description only; the lead
        // may add `sizeKeys` to the selector (contract change) to enforce it.
        id: 'mondaymed',
        code: 'MONDAYMED',
        description: 'Monday deal: 15% off medium build-your-own pizzas',
        type: 'PERCENT',
        percentBps: 1500,
        appliesTo: { itemIds: ['pizza_cheese'], sizeKeys: ['medium'] },
        days: ['MON'],
        automatic: true,
        // Line deals combine with one order-level coupon (Q-05 default).
        stackable: true,
      },
    ],

    priceRules: [
      {
        id: 'lunch_small',
        name: 'Lunch small cheese',
        days: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
        startTime: '11:00',
        endTime: '14:00',
        overrides: [{ itemId: 'pizza_cheese', variantId: 'small', priceCents: 799 }],
      },
    ],

    hours: {
      MON: [{ open: '11:00', close: '22:00' }],
      TUE: [{ open: '11:00', close: '22:00' }],
      WED: [{ open: '11:00', close: '22:00' }],
      THU: [{ open: '11:00', close: '22:00' }],
      FRI: [{ open: '11:00', close: '23:30' }],
      SAT: [{ open: '11:00', close: '23:30' }],
      SUN: [{ open: '12:00', close: '21:00' }],
    },

    delivery: {
      zones: [
        {
          id: 'zone_a',
          name: 'Zone A (in town)',
          feeCents: 300,
          minimumSubtotalCents: 1500,
          shape: { kind: 'RADIUS_MILES', miles: 3 },
        },
        {
          id: 'zone_b',
          name: 'Zone B (outer)',
          feeCents: 500,
          minimumSubtotalCents: 2000,
          shape: { kind: 'RADIUS_MILES', miles: 6 },
        },
      ],
      feeTaxable: false,
    },
    // `policies` intentionally omitted: schema defaults are the Q-02…Q-07 placeholders.
  };
}

/** The placeholder menu, parsed (defaults applied). Throws if the fixture ever drifts from the schema. */
export function placeholderMenu(locationId?: string): MenuDocument {
  return MenuDocumentSchema.parse(placeholderMenuInput(locationId));
}
