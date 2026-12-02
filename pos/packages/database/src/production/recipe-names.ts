import { BYO_RECIPE_KEY, type RecipeMenu } from '@cassidys/contracts';

/**
 * Names in the owner's recipe file (docs/discovery/recipe-database-2026-11-11.csv) that differ
 * from the menu's (packages/testing/src/menu/cassidys-menu.ts). Explicit and reviewed by hand:
 * a name not here must match a menu name exactly or its rows are skipped and listed. Never
 * guessed. Keys are lower case.
 */
export const RECIPE_PIZZA_ITEMS: Readonly<Record<string, string>> = {
  byo: BYO_RECIPE_KEY,
  italian: 'pizza_italian_delight',
  'all meat': 'pizza_all_meat',
  vegetarian: 'pizza_vegetarian_combo',
  'pesto delight': 'pizza_pesto_lovers',
  twists: 'garlic_twists',
  breadsticks: 'breadsticks',
  'pastrami sandwich': 'sandwich_pastrami',
  'salami sandwich': 'sandwich_salami',
  'ham sandwich': 'sandwich_ham',
  'turkey sandwich': 'sandwich_turkey',
  'combo sandwich': 'sandwich_combo',
};

/** Ingredient names in the file that are a menu modifier under another name. */
export const RECIPE_INGREDIENT_MODIFIERS: Readonly<Record<string, string>> = {
  'pork roll': 'ham',
  olives: 'black_olives',
  tomato: 'tomatoes',
  artichoke: 'artichoke_hearts',
  'italian seasoning': 'seasoning',
  'ranch sauce': 'creamy_sauce',
  'bbq sauce': 'bbq_sauce',
  pesto: 'pesto_sauce',
  garlic: 'garlic',
  jalapeno: 'jalapeno',
  jalapeño: 'jalapeno',
  'bell pepper': 'bell_pepper',
  'white onion': 'white_onion',
  'red onion': 'red_onion',
};

/**
 * An ingredient that, on one pizza, is a forced choice with its own menu id. Owner,
 * 2026-11-11: bacon is a forced choice on the Pesto Chicken (same ounces as the Bacon Supreme).
 */
export const RECIPE_CHOICE_INGREDIENTS: Readonly<Record<string, Readonly<Record<string, string>>>> =
  {
    pizza_pesto_chicken: { bacon: 'pc_bacon' },
    // V-4 (owner, 2026-11-23): a sandwich's file lists American (the cheese the cashier picks)
    // and Chips (or a side salad). Each prints with the cashier's pick, never on its own.
    ...Object.fromEntries(
      [
        'sandwich_combo',
        'sandwich_ham',
        'sandwich_pastrami',
        'sandwich_salami',
        'sandwich_turkey',
      ].map((key) => [key, { american: 'sw_american', chips: 'side_chips' }]),
    ),
  };

/**
 * V-4: on an item that is not a pizza, the recipe ingredients a menu modifier stands for when
 * their keys differ (lower case). "No lettuce" takes the file's Iceberg Lettuce off a sandwich;
 * an added Ham is the file's Pork Roll (stored as `ham`). Explicit, reviewed by hand: a modifier
 * not here matches only a recipe row stored under its own id.
 */
export const RECIPE_MODIFIER_INGREDIENTS: Readonly<Record<string, readonly string[]>> = {
  sw_lettuce: ['iceberg lettuce'],
  sw_tomato: ['tomatoes', 'tomato'],
  sw_add_ham: ['ham'],
  sw_add_salami: ['salami'],
};

/**
 * Wave 20, owner note 10 (2026-11-25): "extra meat on the sandwich should be 1.5 oz not another
 * 4 oz". The five sandwich meat add-ons (the menu's `SANDWICH_ADD_ON_IDS`) print this weight,
 * whatever the sandwich's own recipe row for that meat says. Explicit, reviewed by hand.
 */
export const SANDWICH_EXTRA_MEAT = {
  modifierIds: [
    'sw_add_pastrami',
    'sw_add_salami',
    'sw_add_ham',
    'sw_add_turkey',
    'sw_add_pepperoni',
  ] as readonly string[],
  /** 1.5 oz, in thousandths of an ounce. */
  milliOunces: 1500,
};

/**
 * V-4, owner 2026-11-23: "only the items and their recipes (excluding salads)". Items that never
 * print recipe amounts, by item id or by category, even when the file has rows for them.
 */
export const NO_RECIPE_AMOUNTS = {
  itemIds: ['salad'] as readonly string[],
  categoryIds: ['salads'] as readonly string[],
};

export interface ResolvedItem {
  /** Menu item id, or `byo`. */
  key: string;
  /** Set when the file's name is not the menu's (for the load summary). */
  asMenuName?: string;
}

/** The recipe key for a pizza name in the file, or undefined when it cannot be matched. */
export function resolveRecipeItem(
  name: string,
  menu: RecipeMenuWithNames,
): ResolvedItem | undefined {
  const lower = name.trim().toLowerCase();
  const mapped = RECIPE_PIZZA_ITEMS[lower];
  if (mapped === BYO_RECIPE_KEY) return { key: BYO_RECIPE_KEY };
  const items = menu.items;
  if (mapped !== undefined) {
    const item = items.find((i) => i.id === mapped);
    return item === undefined ? undefined : { key: item.id, asMenuName: item.name };
  }
  const exact = items.find((i) => i.name.trim().toLowerCase() === lower);
  return exact === undefined ? undefined : { key: exact.id };
}

/** The ingredient key: a menu modifier id where one matches, else the plain name from the file. */
export function resolveIngredient(
  name: string,
  menu: RecipeMenuWithNames,
  recipeKey?: string,
): string {
  const lower = name.trim().toLowerCase();
  const choice =
    recipeKey === undefined ? undefined : RECIPE_CHOICE_INGREDIENTS[recipeKey]?.[lower];
  if (choice !== undefined && menu.modifiers.some((m) => m.id === choice)) return choice;
  const mapped = RECIPE_INGREDIENT_MODIFIERS[lower];
  if (mapped !== undefined && menu.modifiers.some((m) => m.id === mapped)) return mapped;
  const exact = menu.modifiers.find((m) => m.name.trim().toLowerCase() === lower);
  return exact === undefined ? name.trim() : exact.id;
}

export interface RecipeMenuWithNames {
  items: (RecipeMenu['items'][number] & {
    name: string;
    variants: readonly { sizeKey: string }[];
  })[];
  modifiers: RecipeMenu['modifiers'][number][];
}
