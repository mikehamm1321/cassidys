import { MenuDocumentSchema, type MenuDocument, type MenuDocumentInput } from '@cassidys/contracts';

/**
 * Cassidy's Pizza menu as the owner supplied it on 2026-11-07
 * (docs/discovery/CASSIDYS_MENU_AND_PRICING.md). Every price here comes from
 * that document; nothing is invented. Items whose price is still TO CONFIRM
 * (heart-shaped, beer and wine, merchandise, salad bar) are simply absent until
 * the owner answers Q-26…Q-30. On 2026-11-14 the owner priced the Sides (ranch,
 * chips, jalapeños, BBQ sauce, anchovies) and said the shop does not sell slices,
 * fried mushrooms, fries, bottled water, coffee or milk: those are not on the menu. The Pizza Sandwich takes up to three toppings (owner, 2026-11-09).
 *
 * `status` stays `placeholder` until the TO CONFIRM list is closed, because a
 * few option prices (extra cheese, the alternative sauces) follow the
 * document's "likely" rather than a confirmed answer (Q-04).
 */

type ItemInput = MenuDocumentInput['items'][number];
type VariantInput = ItemInput['variants'][number];
type ModifierInput = MenuDocumentInput['modifiers'][number];

export const CASSIDYS_SIZE_KEYS = ['personal', 'small', 'medium', 'large', 'xlarge'] as const;
export type CassidysSizeKey = (typeof CASSIDYS_SIZE_KEYS)[number];
type PizzaPrices = Record<CassidysSizeKey, number>;

const SIZE_NAMES: Record<CassidysSizeKey, string> = {
  personal: 'Personal',
  small: 'Small',
  medium: 'Medium',
  large: 'Large',
  xlarge: 'Extra Large',
};

/** §3.2 cheese pizza (build-your-own starts here). */
export const CASSIDYS_CHEESE: PizzaPrices = {
  personal: 719,
  small: 1159,
  medium: 1679,
  large: 2189,
  xlarge: 2669,
};
/** §3.3 each additional topping, or pan crust. */
export const CASSIDYS_ADD_ON: PizzaPrices = {
  personal: 95,
  small: 180,
  medium: 250,
  large: 310,
  xlarge: 370,
};
/** §3.5 the Combination row, used by every specialty except Hawaiian and Strawberry. */
export const CASSIDYS_SPECIALTY: PizzaPrices = {
  personal: 1099,
  small: 1879,
  medium: 2679,
  large: 3429,
  xlarge: 4149,
};
/** §3.5 Hawaiian = cheese + two toppings. */
export const CASSIDYS_HAWAIIAN: PizzaPrices = {
  personal: 909,
  small: 1519,
  medium: 2179,
  large: 2809,
  xlarge: 3409,
};

const PIZZA_GROUPS = ['crust', 'sauce', 'cheese', 'toppings'];

function pizzaVariants(prices: PizzaPrices, only?: readonly CassidysSizeKey[]): VariantInput[] {
  return CASSIDYS_SIZE_KEYS.filter((k) => only === undefined || only.includes(k)).map(
    (sizeKey, i) => ({
      id: sizeKey,
      sizeKey,
      name: SIZE_NAMES[sizeKey],
      priceCents: prices[sizeKey],
      sortOrder: i + 1,
      // §3.6: Personal and Personal Pan pizzas are one kind of pizza only.
      allowsSections: sizeKey !== 'personal',
    }),
  );
}

function topping(id: string, name: string, extra: Partial<ModifierInput> = {}): ModifierInput {
  return {
    id,
    name,
    // `regular` is the sandwiches' size: toppings come with the Pizza Sandwich (up to three).
    pricesBySize: { ...CASSIDYS_ADD_ON, regular: 0 },
    allowsPortions: true,
    allowsExtra: true,
    countsAsTopping: true,
    tier: 'A',
    ...extra,
  };
}

/** Large only (§3.4): priced for Large and nothing else, so other sizes refuse it. */
function largeOnlyTopping(id: string, name: string): ModifierInput {
  return topping(id, name, { pricesBySize: { large: CASSIDYS_ADD_ON.large }, sizeKeys: ['large'] });
}

/** A free whole-pizza choice. */
function choice(id: string, name: string, extra: Partial<ModifierInput> = {}): ModifierInput {
  return { id, name, allowsPortions: false, allowsExtra: false, countsAsTopping: false, ...extra };
}

/** A whole-pizza option priced like a topping (pan crust, extra cheese, alternative sauces). */
function pricedChoice(id: string, name: string, extra: Partial<ModifierInput> = {}): ModifierInput {
  return choice(id, name, { pricesBySize: { ...CASSIDYS_ADD_ON }, ...extra });
}

function pizza(
  id: string,
  name: string,
  prices: PizzaPrices,
  options: {
    categoryId?: string;
    description?: string;
    recipe?: string[];
    sizes?: readonly CassidysSizeKey[];
    sortOrder?: number;
  } = {},
): ItemInput {
  const item: ItemInput = {
    id,
    categoryId: options.categoryId ?? 'specialty_pizza',
    name,
    kind: 'PIZZA',
    taxCategoryId: 'prepared_food',
    variants: pizzaVariants(prices, options.sizes),
    modifierGroupIds: [...PIZZA_GROUPS],
    sortOrder: options.sortOrder ?? 0,
  };
  if (options.description !== undefined) item.description = options.description;
  if (options.recipe !== undefined) item.recipe = { includedModifierIds: options.recipe };
  return item;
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

/**
 * Owner, 2026-11-13: "sandwich type selected -> choice of cheese -> chips or salad ->
 * dressing -> list ingredients/add ons". Listed in the order asked (each group's sortOrder
 * says the same); the dressing is asked only with a side salad (requiresModifierIds).
 */
const SANDWICH_GROUPS = [
  'sandwich_cheese',
  'sandwich_side',
  'sandwich_salad_dressing',
  'sandwich_extras',
  'sandwich_comes_with',
];

/**
 * Owner, 2026-11-14: a meat sandwich "needs to list lettuce, tomato, mayo, mustard as
 * automatically included". Defaults of a group the kitchen does not print, so an untouched
 * sandwich prints as before and a removal prints "NO MAYO" (the engine's REMOVE of a default).
 */
const SANDWICH_COMES_WITH_IDS = ['sw_lettuce', 'sw_tomato', 'sw_mayo', 'sw_mustard'] as const;

/**
 * Owner, 2026-11-14: the sandwich meats as add-ons on the five meat sandwiches, and
 * pepperoni ("sometimes customers want that"), in the order he named them.
 */
const SANDWICH_ADD_ON_IDS = [
  'sw_add_pastrami',
  'sw_add_salami',
  'sw_add_ham',
  'sw_add_turkey',
  'sw_add_pepperoni',
] as const;

function sandwich(id: string, name: string, comesWith: string, sortOrder: number): ItemInput {
  return single(id, 'sandwiches', name, 989, {
    description: `${comesWith}. Oven baked on a French roll, with chips or a side green salad.`,
    modifierGroupIds: [...SANDWICH_GROUPS],
    sortOrder,
  });
}

type ComboInput = NonNullable<MenuDocumentInput['combos']>[number];
type ComboSlotInput = ComboInput['slots'][number];

/** Every sandwich takes part in the lunch specials (the flyer says "Sandwich"). */
const LUNCH_SANDWICH_IDS = [
  'sandwich_pastrami',
  'sandwich_salami',
  'sandwich_ham',
  'sandwich_turkey',
  'sandwich_combo',
  'sandwich_pizza',
];

/** A build-your-own Personal pizza with one topping; more toppings at the menu price. */
const LUNCH_PIZZA: ComboSlotInput = {
  id: 'pizza',
  name: 'Personal one-topping pizza',
  eligibleItemIds: ['pizza_cheese'],
  sizeKeys: ['personal'],
  includedToppingCount: 1,
};
/** "(*Pastrami +$1)". */
const LUNCH_SANDWICH: ComboSlotInput = {
  id: 'sandwich',
  name: 'Sandwich',
  eligibleItemIds: LUNCH_SANDWICH_IDS,
  upgrades: [{ itemId: 'sandwich_pastrami', extraCents: 100 }],
};
/**
 * The flyer's "single serving salad" is the small salad (owner, 2026-11-14: "the lunch special
 * salads served with the pizza and sandwiches is the small one"). The menu sells no small salad
 * by itself yet, so the slot takes the menu's Salad and its line reads "Small salad"
 * (`lineName`) on the ticket, the kitchen ticket and the receipt; the customer pays the
 * flyer price either way.
 */
const LUNCH_SALAD: ComboSlotInput = {
  id: 'salad',
  name: 'Small salad',
  eligibleItemIds: ['salad'],
  lineName: 'Small salad',
};
/** "One soda": the 16 oz bottle or a fountain soda, any flavour; not the 2 liter. */
const LUNCH_SODA: ComboSlotInput = {
  id: 'soda',
  name: 'Soda',
  eligibleItemIds: ['soda_16oz', 'fountain_soda'],
};

function lunchSpecial(
  id: string,
  name: string,
  priceCents: number,
  slots: ComboSlotInput[],
): ComboInput {
  return {
    id,
    name: `Lunch special: ${name}`,
    priceCents,
    slots,
    // The storefront and the phone agent have no combo flow yet.
    channels: ['COUNTER', 'PHONE'],
    // "Only available on Mondays - Fridays 11am-4pm": taken until 16:00, not at it.
    days: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
    startTime: '11:00',
    endTime: '16:00',
    autoSuggest: false,
    active: true,
  };
}

/** Owner, 2026-11-14 (the trifold flyer): the four lunch specials, plus tax. */
const LUNCH_SPECIALS: readonly ComboInput[] = [
  lunchSpecial('lunch_pizza_soda', 'Personal pizza and soda', 899, [LUNCH_PIZZA, LUNCH_SODA]),
  lunchSpecial('lunch_sandwich_soda', 'Sandwich and soda', 1149, [LUNCH_SANDWICH, LUNCH_SODA]),
  lunchSpecial('lunch_pizza_salad_soda', 'Personal pizza, salad and soda', 1399, [
    LUNCH_PIZZA,
    LUNCH_SALAD,
    LUNCH_SODA,
  ]),
  lunchSpecial('lunch_sandwich_salad_soda', 'Sandwich, salad and soda', 1459, [
    LUNCH_SANDWICH,
    LUNCH_SALAD,
    LUNCH_SODA,
  ]),
];

export function cassidysMenuInput(locationId = 'loc_cassidys'): MenuDocumentInput {
  // Owner, 2026-11-13: the fresh toppings on the shop's poster ("Create your own", and the
  // same list on cassidyspizza.com/full-menu). Beef, green onion, spinach and black beans came
  // from the old SelbySoft list and are not served. Pesto is the poster's twentieth "topping":
  // it stays a sauce, priced as a topping. Chicken and seasoning are not on the poster, but
  // specialties include them, so a cashier must be able to take them off; the Strawberry
  // pizza's two are Large only.
  //
  // In the owner's order (2026-11-14: "The mushroom and bell pepper should all be on the first
  // page of ingredients and the anchovies, zucchini on the second"): the first eleven are his
  // first page. `poster` marks the nineteen the Pizza Sandwich takes (owner, 2026-11-13).
  const ordered: { modifier: ModifierInput; poster: boolean }[] = [
    { modifier: topping('salami', 'Salami'), poster: true },
    { modifier: topping('pepperoni', 'Pepperoni'), poster: true },
    { modifier: topping('sausage', 'Sausage'), poster: true },
    { modifier: topping('linguica', 'Linguica'), poster: true },
    { modifier: topping('ham', 'Ham'), poster: true },
    { modifier: topping('bacon', 'Bacon'), poster: true },
    { modifier: topping('chorizo', 'Chorizo'), poster: true },
    { modifier: topping('chicken', 'Chicken'), poster: false },
    { modifier: topping('mushroom', 'Mushroom'), poster: true },
    { modifier: topping('bell_pepper', 'Bell Pepper'), poster: true },
    {
      modifier: topping('garlic', 'Fresh Chopped Garlic', { printLabel: 'GARLIC' }),
      poster: true,
    },
    { modifier: topping('anchovies', 'Anchovies'), poster: true },
    { modifier: topping('zucchini', 'Zucchini'), poster: true },
    { modifier: topping('artichoke_hearts', 'Artichoke Hearts'), poster: true },
    { modifier: topping('jalapeno', 'Jalapeño'), poster: true },
    { modifier: topping('black_olives', 'Black Olives'), poster: true },
    { modifier: topping('pineapple', 'Pineapple'), poster: true },
    { modifier: topping('tomatoes', 'Tomatoes'), poster: true },
    {
      modifier: topping('white_onion', 'White Onion', { printLabel: 'DICED ONION' }),
      poster: true,
    },
    { modifier: topping('red_onion', 'Red Onion'), poster: true },
    { modifier: topping('seasoning', 'Seasoning'), poster: false },
    { modifier: largeOnlyTopping('strawberries', 'Strawberries'), poster: false },
    { modifier: largeOnlyTopping('cream_cheese', 'Cream Cheese'), poster: false },
  ];
  const toppings = ordered.map((t) => t.modifier);
  /** The Pizza Sandwich takes the poster's nineteen, no more, in the same order. */
  const posterToppings = ordered.filter((t) => t.poster).map((t) => t.modifier);

  return {
    schemaVersion: 1,
    locationId,
    currency: 'USD',
    status: 'placeholder',
    name: "Cassidy's Pizza menu (owner-supplied 2026-11-07; open items per Q-26…Q-30)",

    // §1: 9.75% Watsonville combined rate on food and drink (Q-01; exemptions TO CONFIRM).
    taxCategories: [
      { id: 'prepared_food', name: 'Prepared food', rateBps: 975 },
      { id: 'beverage', name: 'Beverage', rateBps: 975 },
    ],

    categories: [
      { id: 'pizza', name: 'Build Your Own Pizza', sortOrder: 1, kitchenStation: 'make_line' },
      {
        id: 'specialty_pizza',
        name: 'Specialty Pizzas',
        sortOrder: 2,
        kitchenStation: 'make_line',
      },
      { id: 'appetizers', name: 'Appetizers', sortOrder: 3, kitchenStation: 'fryer' },
      // Owner 2026-11-22 (Q-78): salads, sides and drinks are added up front, never on a
      // kitchen ticket. `none` is that marker (shop-stations.ts FRONT_OF_HOUSE_STATION).
      { id: 'salads', name: 'Salads', sortOrder: 4, kitchenStation: 'none' },
      { id: 'sandwiches', name: 'Sandwiches', sortOrder: 5, kitchenStation: 'make_line' },
      { id: 'drinks', name: 'Beverages', sortOrder: 6 },
      // Owner, 2026-11-14: ranch, chips, jalapeños, BBQ sauce and anchovies by themselves.
      // Added up front like the salads (Q-78); last, where the menu update appends it on a
      // running hub.
      { id: 'sides', name: 'Sides', sortOrder: 7, kitchenStation: 'none' },
    ],

    items: [
      pizza('pizza_cheese', 'Cheese Pizza', CASSIDYS_CHEESE, {
        categoryId: 'pizza',
        description: 'Build your own: cheese pizza plus toppings at the per-size add-on price.',
        sortOrder: 1,
      }),
      // §3.5 specialties on the Combination row.
      pizza('pizza_combination', 'Combination', CASSIDYS_SPECIALTY, {
        description:
          'Three cheeses, salami, pepperoni, mushrooms, bell peppers, diced onions, black olives, linguica, sausage',
        recipe: [
          'salami',
          'pepperoni',
          'mushroom',
          'bell_pepper',
          'white_onion',
          'black_olives',
          'linguica',
          'sausage',
        ],
        sortOrder: 1,
      }),
      pizza('pizza_vegetarian_combo', 'Vegetarian Combo', CASSIDYS_SPECIALTY, {
        description:
          'Three cheeses, mushrooms, tomatoes, bell peppers, diced onions, black olives, artichokes',
        recipe: [
          'mushroom',
          'tomatoes',
          'bell_pepper',
          'white_onion',
          'black_olives',
          'artichoke_hearts',
        ],
        sortOrder: 2,
      }),
      pizza('pizza_all_meat', 'All Meat Combo', CASSIDYS_SPECIALTY, {
        description: 'Three cheeses, salami, pepperoni, linguica, sausage',
        recipe: ['salami', 'pepperoni', 'linguica', 'sausage'],
        sortOrder: 3,
      }),
      pizza('pizza_italian_delight', 'Italian Delight', CASSIDYS_SPECIALTY, {
        description:
          'Creamy sauce, three cheeses, pepperoni, mushrooms, sausage, fresh tomatoes, fresh chopped garlic',
        recipe: ['creamy_sauce', 'pepperoni', 'mushroom', 'sausage', 'tomatoes', 'garlic'],
        sortOrder: 4,
      }),
      pizza('pizza_chicken_delight', 'Chicken Delight', CASSIDYS_SPECIALTY, {
        description:
          'Creamy sauce, three cheeses, garlic, mushrooms, red onions, tomatoes, chicken, seasoning',
        recipe: [
          'creamy_sauce',
          'garlic',
          'mushroom',
          'red_onion',
          'tomatoes',
          'chicken',
          'seasoning',
        ],
        sortOrder: 5,
      }),
      pizza('pizza_veggie_delight', 'Veggie Delight', CASSIDYS_SPECIALTY, {
        description:
          'Creamy sauce, three cheeses, chopped garlic, artichoke hearts, tomatoes, red onion, mushroom, zucchini, seasoning',
        recipe: [
          'creamy_sauce',
          'garlic',
          'artichoke_hearts',
          'tomatoes',
          'red_onion',
          'mushroom',
          'zucchini',
          'seasoning',
        ],
        sortOrder: 6,
      }),
      pizza('pizza_pesto_lovers', 'Pesto Lovers Delight', CASSIDYS_SPECIALTY, {
        description:
          'Pesto sauce, three cheeses, chopped garlic, mushrooms, olives, tomato, onions, zucchini',
        recipe: [
          'pesto_sauce',
          'garlic',
          'mushroom',
          'black_olives',
          'tomatoes',
          'white_onion',
          'zucchini',
        ],
        sortOrder: 7,
      }),
      pizza('pizza_bacon_supreme', 'Bacon Supreme', CASSIDYS_SPECIALTY, {
        description: 'Ham, sausage, bacon, tomatoes, creamy sauce',
        recipe: ['ham', 'sausage', 'bacon', 'tomatoes', 'creamy_sauce'],
        sortOrder: 8,
      }),
      pizza('pizza_mexican_combo', 'Mexican Combo', CASSIDYS_SPECIALTY, {
        description: 'Bell peppers, onions, black olives, jalapeño, chorizo',
        recipe: ['bell_pepper', 'white_onion', 'black_olives', 'jalapeno', 'chorizo'],
        sortOrder: 9,
      }),
      pizza('pizza_bbq', 'BBQ', CASSIDYS_SPECIALTY, {
        // Owner, 2026-11-11: reformulated, bacon in place of black beans (his recipe file).
        description: 'BBQ sauce, chicken, bacon, red onions, tomatoes, cheese',
        recipe: ['bbq_sauce', 'chicken', 'bacon', 'red_onion', 'tomatoes'],
        sortOrder: 10,
      }),
      pizza('pizza_hawaiian', 'Hawaiian', CASSIDYS_HAWAIIAN, {
        description: 'Ham, pineapple (priced as a two-topping pizza)',
        recipe: ['ham', 'pineapple'],
        sortOrder: 11,
      }),
      pizza('pizza_strawberry', 'Strawberry Pizza', CASSIDYS_SPECIALTY, {
        description: 'Strawberries, cream cheese (Large only)',
        recipe: ['strawberries', 'cream_cheese'],
        sizes: ['large'],
        sortOrder: 12,
      }),
      // Owner, 2026-11-09 (SP-1 photo): Medium Pesto Chicken rings 16.79 + 10.00 = 26.79,
      // the specialty row; every size is the specialty row (owner, 2026-11-09). Bacon or no bacon
      // is a forced choice.
      {
        ...pizza('pizza_pesto_chicken', 'Pesto Chicken', CASSIDYS_SPECIALTY, {
          description: 'Pesto sauce, chicken, tomatoes, red onions, garlic; with or without bacon',
          recipe: ['pesto_sauce', 'chicken', 'tomatoes', 'red_onion', 'garlic'],
          sortOrder: 13,
        }),
        modifierGroupIds: [...PIZZA_GROUPS, 'pesto_chicken_bacon'],
      },

      // §4 appetizers
      single('wings_5', 'appetizers', 'Buffalo Wings, 5 pc', 899, {
        modifierGroupIds: ['wing_style'],
        sortOrder: 1,
      }),
      single('wings_10', 'appetizers', 'Buffalo Wings, 10 pc', 1699, {
        modifierGroupIds: ['wing_style'],
        sortOrder: 2,
      }),
      single('garlic_bread', 'appetizers', 'Garlic Bread', 399, {
        modifierGroupIds: ['bread_cheese'],
        sortOrder: 3,
      }),
      {
        id: 'garlic_twists',
        categoryId: 'appetizers',
        name: 'Garlic Twists',
        kind: 'STANDARD',
        taxCategoryId: 'prepared_food',
        variants: [
          { id: 'small', sizeKey: 'small', name: 'Small', priceCents: 499, sortOrder: 1 },
          { id: 'large', sizeKey: 'large', name: 'Large', priceCents: 899, sortOrder: 2 },
        ],
        sortOrder: 4,
      },
      single('breadsticks', 'appetizers', 'Bread Sticks', 849, { sortOrder: 5 }),

      // §6 salads
      single('salad', 'salads', 'Salad', 979, {
        modifierGroupIds: ['salad_dressing'],
        sortOrder: 1,
      }),

      // §7 sandwiches, all 9.89
      sandwich(
        'sandwich_pastrami',
        'Pastrami Sandwich',
        'Pastrami, lettuce, tomato, mayo, mustard',
        1,
      ),
      sandwich('sandwich_salami', 'Salami Sandwich', 'Salami, lettuce, tomato, mayo, mustard', 2),
      sandwich('sandwich_ham', 'Ham Sandwich', 'Ham, lettuce, tomato, mayo, mustard', 3),
      sandwich('sandwich_turkey', 'Turkey Sandwich', 'Turkey, lettuce, tomato, mayo, mustard', 4),
      sandwich(
        'sandwich_combo',
        'Combo Sandwich',
        'Ham, salami, turkey, lettuce, tomato, mayo, mustard',
        5,
      ),
      // Owner, 2026-11-09 (Q-28 in part): up to three pizza toppings; chips or a salad as on
      // every sandwich. The toppings are included in the 9.89 until the owner says otherwise.
      single('sandwich_pizza', 'sandwiches', 'Pizza Sandwich', 989, {
        description:
          'Sauce and cheese with up to three pizza toppings. Oven baked on a French roll, with chips or a side green salad.',
        // Asked in this order (owner, 2026-11-13): cheese, chips or salad, the salad's
        // dressing, then up to three toppings.
        modifierGroupIds: [
          'pizza_sandwich_cheese',
          'sandwich_side',
          'sandwich_salad_dressing',
          'pizza_sandwich_toppings',
        ],
        sortOrder: 6,
      }),

      // §8 beverages
      single('soda_16oz', 'drinks', '16 oz Bottled Soda', 269, {
        taxCategoryId: 'beverage',
        modifierGroupIds: ['bottle_flavor'],
        sortOrder: 1,
      }),
      single('soda_2l', 'drinks', '2 Liter Soda', 499, {
        taxCategoryId: 'beverage',
        modifierGroupIds: ['two_liter_flavor'],
        sortOrder: 2,
      }),
      single('fountain_soda', 'drinks', 'All-You-Can-Drink Fountain Soda', 269, {
        taxCategoryId: 'beverage',
        description: 'Dine in',
        sortOrder: 3,
      }),

      // Owner, 2026-11-14: five sides at a flat price, one size each. Last in the list, where
      // the menu update appends them on a running hub, so both menus come out the same.
      single('sd_ranch', 'sides', 'Ranch', 75, { sortOrder: 1 }),
      single('sd_chips', 'sides', 'Chips', 100, { sortOrder: 2 }),
      single('sd_jalapenos', 'sides', 'Jalapeños', 75, { sortOrder: 3 }),
      single('sd_bbq_sauce', 'sides', 'BBQ Sauce', 75, { sortOrder: 4 }),
      single('sd_anchovies', 'sides', 'Anchovies', 75, { sortOrder: 5 }),
    ],

    modifierGroups: [
      {
        id: 'crust',
        name: 'Crust',
        minSelect: 1,
        maxSelect: 1,
        defaultModifierIds: ['crust_regular'],
        modifierIds: ['crust_regular', 'crust_pan'],
        sortOrder: 1,
        // Q-43 (owner, 2026-11-09): regular unless they choose Pan; only Pan prints.
        printDefault: false,
      },
      {
        id: 'sauce',
        name: 'Sauce',
        minSelect: 0,
        maxSelect: 1,
        modifierIds: [
          'light_sauce',
          'extra_sauce',
          'no_sauce',
          'pesto_sauce',
          'creamy_sauce',
          'bbq_sauce',
        ],
        sortOrder: 2,
      },
      {
        id: 'cheese',
        name: 'Cheese',
        minSelect: 0,
        maxSelect: 1,
        modifierIds: ['extra_cheese', 'light_cheese', 'no_cheese'],
        sortOrder: 3,
      },
      {
        id: 'toppings',
        name: 'Toppings',
        minSelect: 0,
        maxSelect: null,
        modifierIds: toppings.map((t) => t.id),
        portionable: true,
        sortOrder: 4,
      },
      {
        id: 'wing_style',
        name: 'Wing style',
        minSelect: 1,
        maxSelect: 1,
        defaultModifierIds: ['wings_regular'],
        modifierIds: ['wings_regular', 'wings_no_sauce', 'wings_sauce_on_side'],
        sortOrder: 1,
      },
      {
        id: 'bread_cheese',
        name: 'Cheese',
        minSelect: 0,
        maxSelect: 1,
        modifierIds: ['bread_add_cheese'],
        sortOrder: 1,
      },
      {
        // Owner, 2026-11-11 (Q-67): a salad always asks which dressing. A forced choice, so
        // no default, and No dressing is one of the answers.
        id: 'salad_dressing',
        name: 'Dressing',
        minSelect: 1,
        maxSelect: 1,
        modifierIds: [
          'ranch_dressing',
          'thousand_island',
          'italian_dressing',
          'blue_cheese',
          'no_dressing',
        ],
        sortOrder: 1,
      },
      // The sandwiches, in the order asked (owner, 2026-11-13): cheese, chips or salad, the
      // salad's dressing, then extras (the Pizza Sandwich: its toppings).
      {
        // Owner, 2026-11-09: a forced choice, American, Swiss or no cheese (extra cheese is
        // one of the extras).
        id: 'sandwich_cheese',
        name: 'Cheese',
        minSelect: 1,
        maxSelect: 1,
        modifierIds: ['sw_american', 'sw_swiss', 'sw_no_cheese'],
        sortOrder: 1,
      },
      {
        // Owner, 2026-11-09: a forced choice, so no default: the cashier asks chips or salad.
        id: 'sandwich_side',
        name: 'Side',
        minSelect: 1,
        maxSelect: 1,
        modifierIds: ['side_chips', 'side_salad'],
        sortOrder: 2,
      },
      {
        // Owner, 2026-11-13: "The salad option for the sandwich should have a forced modifier
        // choice for dressing." Asked only with the side salad; No dressing is an answer.
        id: 'sandwich_salad_dressing',
        name: 'Dressing',
        minSelect: 1,
        maxSelect: 1,
        modifierIds: [
          'ranch_dressing',
          'thousand_island',
          'italian_dressing',
          'blue_cheese',
          'no_dressing',
        ],
        requiresModifierIds: ['side_salad'],
        sortOrder: 3,
      },
      {
        // Owner, 2026-11-14: "The sandwich meats: pastrami, salami, ham, turkey. Also put a
        // button for pepperoni." The meats come after the first four extras.
        id: 'sandwich_extras',
        name: 'Extras',
        minSelect: 0,
        maxSelect: null,
        modifierIds: [
          'sw_extra_cheese',
          'sw_onion',
          'sw_red_onion',
          'sw_jalapeno',
          ...SANDWICH_ADD_ON_IDS,
        ],
        sortOrder: 4,
      },
      {
        // Owner, 2026-11-14: what a meat sandwich comes with, after the extras. All four are
        // defaults; a cashier only takes one off. The kitchen prints only what was taken off
        // ("NO MAYO"), never the defaults themselves.
        id: 'sandwich_comes_with',
        name: 'Comes with',
        minSelect: 0,
        maxSelect: null,
        defaultModifierIds: [...SANDWICH_COMES_WITH_IDS],
        modifierIds: [...SANDWICH_COMES_WITH_IDS],
        sortOrder: 5,
        printDefault: false,
      },
      {
        // Owner, 2026-11-09: SP-1's forced modifier group on the Pesto Chicken.
        id: 'pesto_chicken_bacon',
        name: 'Bacon',
        minSelect: 1,
        maxSelect: 1,
        modifierIds: ['pc_bacon', 'pc_no_bacon'],
        sortOrder: 5,
      },
      {
        id: 'pizza_sandwich_cheese',
        name: 'Cheese',
        minSelect: 0,
        maxSelect: 1,
        modifierIds: ['sw_extra_cheese', 'sw_no_cheese'],
        sortOrder: 1,
      },
      {
        // Owner, 2026-11-09: up to three toppings per pizza sandwich; 2026-11-13: the
        // poster's nineteen (no chicken or seasoning; pesto is a sauce).
        id: 'pizza_sandwich_toppings',
        name: 'Toppings',
        minSelect: 0,
        maxSelect: 3,
        modifierIds: posterToppings.map((t) => t.id),
        sortOrder: 4,
      },
      {
        id: 'bottle_flavor',
        name: 'Flavor',
        minSelect: 1,
        maxSelect: 1,
        modifierIds: ['coke', 'diet_coke', 'sprite'],
        sortOrder: 1,
      },
      {
        id: 'two_liter_flavor',
        name: 'Flavor',
        minSelect: 1,
        maxSelect: 1,
        modifierIds: ['coke', 'diet_coke', 'sprite', 'root_beer', 'orange'],
        sortOrder: 1,
      },
    ],

    modifiers: [
      choice('crust_regular', 'Regular crust'),
      // §3.3: pan crust is priced as one add-on.
      pricedChoice('crust_pan', 'Pan crust', { printLabel: 'PAN' }),
      choice('light_sauce', 'Light sauce'),
      choice('extra_sauce', 'Extra sauce'),
      choice('no_sauce', 'No sauce'),
      // Q-04: the document says the alternative sauces and extra cheese are "likely" priced as a topping.
      pricedChoice('pesto_sauce', 'Pesto sauce'),
      pricedChoice('creamy_sauce', 'Creamy sauce'),
      pricedChoice('bbq_sauce', 'BBQ sauce'),
      pricedChoice('extra_cheese', 'Extra cheese', { printLabel: 'XTRA CHZ' }),
      choice('light_cheese', 'Light cheese'),
      choice('no_cheese', 'No cheese'),
      ...toppings,
      choice('wings_regular', 'Regular (sauced)'),
      choice('wings_no_sauce', 'No sauce'),
      choice('wings_sauce_on_side', 'Sauce on the side'),
      choice('bread_add_cheese', 'Add cheese', { defaultPriceCents: 100 }),
      choice('ranch_dressing', 'Ranch'),
      choice('thousand_island', 'Thousand Island'),
      choice('italian_dressing', 'Italian'),
      choice('blue_cheese', 'Blue Cheese'),
      choice('no_dressing', 'No dressing', { printLabel: 'NO DRESSING' }),
      choice('pc_bacon', 'Bacon', { printLabel: 'BACON' }),
      choice('pc_no_bacon', 'No bacon', { printLabel: 'NO BACON' }),
      choice('side_chips', 'Chips'),
      choice('side_salad', 'Side green salad'),
      // Q-28: sandwich cheese and extras are free until the owner names upcharges.
      choice('sw_american', 'American cheese'),
      choice('sw_swiss', 'Swiss cheese'),
      choice('sw_extra_cheese', 'Extra cheese'),
      choice('sw_no_cheese', 'No cheese'),
      choice('sw_onion', 'Onion'),
      choice('sw_red_onion', 'Red onion'),
      choice('sw_jalapeno', 'Jalapeño'),
      // Wave 18: no price named, so free like the other extras (Q-28) until the owner names
      // one. The kitchen reads ADD …, so "Ham" on a Ham Sandwich is not read as nothing.
      choice('sw_add_pastrami', 'Pastrami', { printLabel: 'ADD PASTRAMI' }),
      choice('sw_add_salami', 'Salami', { printLabel: 'ADD SALAMI' }),
      choice('sw_add_ham', 'Ham', { printLabel: 'ADD HAM' }),
      choice('sw_add_turkey', 'Turkey', { printLabel: 'ADD TURKEY' }),
      choice('sw_add_pepperoni', 'Pepperoni', { printLabel: 'ADD PEPPERONI' }),
      choice('coke', 'Coke'),
      choice('diet_coke', 'Diet Coke'),
      choice('sprite', 'Sprite'),
      choice('root_beer', 'Root Beer'),
      choice('orange', 'Orange'),
      // Wave 19: what a meat sandwich comes with, free (part of the 9.89), never extra. Last,
      // where the menu update appends them on a running hub, so both menus come out the same.
      choice('sw_lettuce', 'Lettuce'),
      choice('sw_tomato', 'Tomato'),
      choice('sw_mayo', 'Mayo'),
      choice('sw_mustard', 'Mustard'),
    ],

    combos: LUNCH_SPECIALS.map((c) => structuredClone(c)),

    // §12 discounts in use. Owner, 2026-11-14 (Q-73): "coupons do not get stacked, so if they
    // have a $3 off XL, it only applies once per pizza": every one is exclusive (one discount
    // per order, no staff discount beside it) and a $ off comes off one pizza, once. The four
    // percent discounts are given by staff (counter or phone), never typed in online; above
    // 10% they need a manager (the Q-07 limit, checked by the hub).
    coupons: [
      {
        id: 'xl3off',
        code: 'XL3OFF',
        description: '$3.00 off an Extra Large pizza',
        type: 'FIXED',
        amountCents: 300,
        amountOff: 'ONE_UNIT',
        exclusive: true,
        appliesTo: { categoryIds: ['pizza', 'specialty_pizza'], sizeKeys: ['xlarge'] },
      },
      {
        id: 'lg2off',
        code: 'LG2OFF',
        description: '$2.00 off a Large pizza',
        type: 'FIXED',
        amountCents: 200,
        amountOff: 'ONE_UNIT',
        exclusive: true,
        appliesTo: { categoryIds: ['pizza', 'specialty_pizza'], sizeKeys: ['large'] },
      },
      {
        id: 'med1off',
        code: 'MED1OFF',
        description: '$1.00 off a Medium pizza',
        type: 'FIXED',
        amountCents: 100,
        amountOff: 'ONE_UNIT',
        exclusive: true,
        appliesTo: { categoryIds: ['pizza', 'specialty_pizza'], sizeKeys: ['medium'] },
      },
      {
        id: 'business15',
        code: 'BUSINESS15',
        description: '15% business discount',
        type: 'PERCENT',
        percentBps: 1500,
        exclusive: true,
        channels: ['COUNTER', 'PHONE'],
      },
      {
        id: 'employee20',
        code: 'EMPLOYEE20',
        description: '20% employee discount',
        type: 'PERCENT',
        percentBps: 2000,
        exclusive: true,
        channels: ['COUNTER', 'PHONE'],
      },
      {
        id: 'school15',
        code: 'SCHOOL15',
        description: '15% school discount',
        type: 'PERCENT',
        percentBps: 1500,
        exclusive: true,
        channels: ['COUNTER', 'PHONE'],
      },
      {
        id: 'other10',
        code: 'OTHER10',
        description: '10% discount (other)',
        type: 'PERCENT',
        percentBps: 1000,
        exclusive: true,
        channels: ['COUNTER', 'PHONE'],
      },
    ],

    // §5 free ranch (Q-30 to confirm the counts; extra ranch unpriced).
    // Owner, 2026-11-23: "no free ranch with pizza on a delivery". The pizza's one is given on
    // every order type but delivery (the counter hands it over); wings and garlic twists have
    // no list, so they earn theirs on every order, deliveries too.
    complimentary: [
      {
        id: 'ranch',
        label: 'Ranch',
        grants: [
          {
            kind: 'PER_ORDER',
            selector: { categoryIds: ['pizza', 'specialty_pizza'] },
            quantity: 1,
            fulfillmentTypes: ['PICKUP', 'DINE_IN', 'CATERING'],
          },
          { kind: 'PER_UNIT', selector: { itemIds: ['wings_10'] }, quantity: 2 },
          { kind: 'PER_UNIT', selector: { itemIds: ['wings_5'] }, quantity: 1 },
          {
            kind: 'PER_UNIT',
            selector: { itemIds: ['garlic_twists'], sizeKeys: ['large'] },
            quantity: 2,
          },
          {
            kind: 'PER_UNIT',
            selector: { itemIds: ['garlic_twists'], sizeKeys: ['small'] },
            quantity: 1,
          },
        ],
      },
    ],

    priceRules: [],
    // Q-27 (owner, 2026-11-23): "Opening hours are 11 am-10 pm Sunday-Thurs, then 11-11
    // Fri-Sat." Outside them the website and the phone agent are refused; the counter is
    // never blocked (the order screen warns).
    hours: {
      SUN: [{ open: '11:00', close: '22:00' }],
      MON: [{ open: '11:00', close: '22:00' }],
      TUE: [{ open: '11:00', close: '22:00' }],
      WED: [{ open: '11:00', close: '22:00' }],
      THU: [{ open: '11:00', close: '22:00' }],
      FRI: [{ open: '11:00', close: '23:00' }],
      SAT: [{ open: '11:00', close: '23:00' }],
    },
    // Owner, 2026-11-14: weekdays stop delivery at 9:00 pm and everything at 9:50 pm; Friday and
    // Saturday nights 10:00 pm and 10:50 pm ("weekends": his hours of 2026-11-23 close an hour
    // later on the same two nights). Online and the phone agent only; the counter is never
    // blocked. Ten minutes before each night's closing time in `hours`.
    lastOrder: {
      SUN: { allOrders: '21:50', delivery: '21:00' },
      MON: { allOrders: '21:50', delivery: '21:00' },
      TUE: { allOrders: '21:50', delivery: '21:00' },
      WED: { allOrders: '21:50', delivery: '21:00' },
      THU: { allOrders: '21:50', delivery: '21:00' },
      FRI: { allOrders: '22:50', delivery: '22:00' },
      SAT: { allOrders: '22:50', delivery: '22:00' },
    },
    // Q-06 (owner, 2026-11-23): "Minimum delivery is $25. Fee is taxed." The fee is $7.00
    // (2026-11-14). Q-69 (owner, 2026-11-12 and again 2026-11-23: "for now use a 2 mile radius
    // we will adjust later"): one circle of 2 miles around the shop, 1400 Freedom Blvd,
    // Watsonville (the address he confirmed), straight-line distance. Its id is the back
    // office's radius tool's, so he changes or replaces it there.
    delivery: {
      zones: [
        {
          id: 'delivery_radius',
          name: 'Within 2 miles of the shop',
          feeCents: 700,
          minimumSubtotalCents: 2500,
          shape: {
            kind: 'RADIUS_MILES',
            miles: 2,
            center: { latitude: 36.925226, longitude: -121.763197 },
          },
          active: true,
        },
      ],
      feeTaxable: true,
    },

    policies: {
      // §3.6 (ADR-0011): sections priced as whole pizzas, the dearest wins; section toppings at half.
      splitPricing: 'MAX_SECTION',
      partialToppingPricing: 'FLAT_HALF',
      halfPortionFactor: { numerator: 1, denominator: 2 },
      portionModes: ['WHOLE', 'LEFT', 'RIGHT', 'T1', 'T2', 'T3', 'Q1', 'Q2', 'Q3', 'Q4'],
      sectionStyles: ['HALVES', 'THIRDS', 'QUARTERS'],
      // §3.5: leaving a topping off a specialty does not lower the price.
      removalCreditCents: 0,
      extraCountsAsToppings: 1,
      doubleCountsAsToppings: 2,
    },
  };
}

export function cassidysMenu(locationId?: string): MenuDocument {
  return MenuDocumentSchema.parse(cassidysMenuInput(locationId));
}
