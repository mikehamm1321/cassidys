import { ouncesToMilli, splitCsvLine } from './recipe-portions';

/**
 * The owner's ingredient list (Q-115, 2026-11-28): SP-1's ingredient setup exported as CSV, one
 * row per topping and size group, kept as docs/discovery/ingredient-list-2026-11-28.csv. It gives
 * the whole-pizza weight of each build-your-own topping, for regular and for pan crust.
 *
 * Owner, 2026-11-28: the weight is `standard_quantity` (Large pepperoni 4 oz, a half 2 oz);
 * `additional_quantity` is not used. "Unit is ounces too." "Pan gets its own weight." Only these
 * columns are read; prices, pictures and inventory are not.
 */

/** SP-1's size groups and the menu size each one is, with or without pan crust. */
export const INGREDIENT_LIST_SIZE_GROUPS: Readonly<
  Record<string, { sizeKey: string; pan: boolean }>
> = {
  'EXTRA LARGE': { sizeKey: 'xlarge', pan: false },
  'EXTRA LARGE PAN': { sizeKey: 'xlarge', pan: true },
  LARGE: { sizeKey: 'large', pan: false },
  'LARGE PAN': { sizeKey: 'large', pan: true },
  MEDIUM: { sizeKey: 'medium', pan: false },
  'MEDIUM PAN': { sizeKey: 'medium', pan: true },
  SMALL: { sizeKey: 'small', pan: false },
  'SMALL PAN': { sizeKey: 'small', pan: true },
  PERSONAL: { sizeKey: 'personal', pan: false },
  'PERSONAL PAN': { sizeKey: 'personal', pan: true },
};
/** Size groups SP-1 has and this menu does not sell: their rows are skipped, not refused. */
export const INGREDIENT_LIST_GROUPS_NOT_SOLD: readonly string[] = ['HEART SHAPED'];
/** `quantity_unit` values that are ounces (owner, 2026-11-28: "Unit is ounces too"). */
export const INGREDIENT_LIST_OUNCE_UNITS: readonly string[] = ['OZ', 'UNIT'];
/** The only menu group read: these are pizza toppings. */
export const INGREDIENT_LIST_MENU_GROUP = 'PIZZA';

const COLUMNS = [
  'ingredient',
  'menu_group',
  'inactive',
  'group_size',
  'standard_quantity',
  'quantity_unit',
] as const;

export interface IngredientListRow {
  /** 1-based line number in the file, for messages. */
  line: number;
  /** The name as in the file (upper case in SP-1). */
  ingredient: string;
  sizeKey: string;
  pan: boolean;
  /** Whole-pizza weight, thousandths of an ounce (how the POS stores it; 4 oz is 4000). */
  milliOunces: number;
}
export interface IngredientListResult {
  rows: IngredientListRow[];
  /** Rows deliberately left out (not sold, inactive, another group, no weight), with why. */
  skipped: { line: number; ingredient: string; groupSize: string; reason: string }[];
  /** Rows that could not be read. Nothing is guessed for them. */
  bad: { line: number; reason: string }[];
}

/** Reads the ingredient list. Pure; never throws. */
export function parseIngredientListCsv(text: string): IngredientListResult {
  const rows: IngredientListRow[] = [];
  const skipped: IngredientListResult['skipped'] = [];
  const bad: IngredientListResult['bad'] = [];
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r\n|\n|\r/);
  const head = splitCsvLine(lines[0] ?? '').map((c) => c.trim().toLowerCase());
  const at = Object.fromEntries(COLUMNS.map((c) => [c, head.indexOf(c)])) as Record<
    (typeof COLUMNS)[number],
    number
  >;
  const missing = COLUMNS.filter((c) => at[c] < 0);
  if (missing.length > 0) {
    return {
      rows,
      skipped,
      bad: [{ line: 1, reason: `the header has no ${missing.join(', ')} column` }],
    };
  }
  const seen = new Map<string, number>();
  lines.slice(1).forEach((raw, index) => {
    const line = index + 2;
    if (raw.trim() === '') return;
    const cells = splitCsvLine(raw);
    const cell = (c: (typeof COLUMNS)[number]) => (cells[at[c]] ?? '').trim();
    const ingredient = cell('ingredient');
    const groupSize = cell('group_size').toUpperCase();
    const skip = (reason: string) => skipped.push({ line, ingredient, groupSize, reason });
    if (ingredient === '') {
      bad.push({ line, reason: 'no ingredient name' });
      return;
    }
    if (cell('menu_group').toUpperCase() !== INGREDIENT_LIST_MENU_GROUP) {
      skip(`not a pizza topping (menu group "${cell('menu_group')}")`);
      return;
    }
    if (cell('inactive').toLowerCase() === 'true') {
      skip('marked inactive');
      return;
    }
    if (INGREDIENT_LIST_GROUPS_NOT_SOLD.includes(groupSize)) {
      skip('the menu sells no pizza of this size');
      return;
    }
    const size = INGREDIENT_LIST_SIZE_GROUPS[groupSize];
    if (size === undefined) {
      bad.push({ line, reason: `"${cell('group_size')}" is not a size this menu knows` });
      return;
    }
    const unit = cell('quantity_unit');
    if (!INGREDIENT_LIST_OUNCE_UNITS.includes(unit.toUpperCase())) {
      bad.push({ line, reason: `"${unit}" is not a unit read as ounces` });
      return;
    }
    const milliOunces = ouncesToMilli(cell('standard_quantity'));
    if (milliOunces === undefined) {
      bad.push({ line, reason: `"${cell('standard_quantity')}" is not an amount in ounces` });
      return;
    }
    if (milliOunces === 0) {
      skip('no weight given (0)');
      return;
    }
    const key = `${ingredient.toLowerCase()}|${size.sizeKey}|${String(size.pan)}`;
    const first = seen.get(key);
    if (first !== undefined) {
      bad.push({ line, reason: `repeats line ${String(first)} (${ingredient}, ${groupSize})` });
      return;
    }
    seen.set(key, line);
    rows.push({ line, ingredient, sizeKey: size.sizeKey, pan: size.pan, milliOunces });
  });
  return { rows, skipped, bad };
}
