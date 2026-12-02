import { z } from 'zod';
import type { CartLine, CartModifier } from './cart';
import type { Portion } from './menu';

/**
 * Wave 11 (w46, Q-67 item 4): how many ounces of each ingredient go on each pizza, loaded from
 * the owner's recipe file and printed on the kitchen ticket. Amounts are integer thousandths
 * of an ounce (no floats). The file's cost columns are never read into this system.
 */

/** The recipe file's size columns, in file order, and the menu size key each one means. */
export const RECIPE_SIZE_COLUMNS = [
  { column: 'XL', sizeKey: 'xlarge' },
  { column: 'L', sizeKey: 'large' },
  { column: 'M', sizeKey: 'medium' },
  { column: 'S', sizeKey: 'small' },
  { column: 'P', sizeKey: 'personal' },
] as const;

/** The recipe key for a build-your-own pizza: per-topping amounts plus the base. */
export const BYO_RECIPE_KEY = 'byo';
/**
 * Owner, 2026-11-28 ("pan gets its own weight"): a topping added to a pan pizza takes its amount
 * from this recipe when it has one for the size, else the build-your-own amount. Toppings only:
 * a pan pizza's base (dough, sauce, cheese) still comes from `byo`, and a specialty pizza's own
 * recipe amounts stay as they are.
 */
export const BYO_PAN_RECIPE_KEY = 'byo_pan';
/** The two build-your-own recipe keys, which are not menu items. */
export const BYO_RECIPE_KEYS: readonly string[] = [BYO_RECIPE_KEY, BYO_PAN_RECIPE_KEY];
/** The menu's pan crust (Q-43): on a line, it makes the pizza a pan pizza. */
export const PAN_CRUST_MODIFIER_ID = 'crust_pan';
/** Under BYO these three are the base of every build-your-own pizza, not per-topping amounts. */
export const BYO_BASE_INGREDIENTS: readonly string[] = ['Dough', 'Pizza Sauce', 'Cheese'];

/**
 * Extra and light are multiples of the amount. THE OWNER HAS YET TO CONFIRM THESE (Q-67: "Extra
 * prints 1.5 times and Light half"). Change them here and nowhere else. Percent, integers.
 */
export const EXTRA_PERCENT = 150;
export const LIGHT_PERCENT = 50;
/** Not asked for by the owner; a double is two portions. */
export const DOUBLE_PERCENT = 200;

export const RecipePortionRowSchema = z
  .object({
    recipeKey: z.string().min(1),
    ingredientKey: z.string().min(1),
    sizeKey: z.string().min(1),
    /** Order of the ingredient within its recipe, as in the file. */
    position: z.number().int().min(0),
    milliOunces: z.number().int().min(1),
  })
  .strict();
export type RecipePortionRow = z.infer<typeof RecipePortionRowSchema>;

// ---- The CSV --------------------------------------------------------------------------

export interface RecipeCsvRow {
  /** 1-based line number in the file, for messages. */
  line: number;
  pizza: string;
  ingredient: string;
  /** Thousandths of an ounce by menu size key; a blank cell means the size does not exist. */
  milli: Partial<Record<(typeof RECIPE_SIZE_COLUMNS)[number]['sizeKey'], number>>;
}
export interface RecipeCsvResult {
  rows: RecipeCsvRow[];
  /** Lines with a pizza and an ingredient that could not be read, with the reason. */
  bad: { line: number; reason: string }[];
}

/** Splits one CSV line (quotes, doubled quotes). */
export function splitCsvLine(text: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charAt(i);
    if (quoted) {
      if (c === '"' && text.charAt(i + 1) === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      cells.push(cell);
      cell = '';
    } else cell += c;
  }
  cells.push(cell);
  return cells;
}

/** "1.575" to 1575. Decimal text only, at most three decimals: anything else is not a number. */
export function ouncesToMilli(text: string): number | undefined {
  const m = /^(\d{1,4})(?:\.(\d{1,3}))?$/.exec(text.trim());
  if (m === null) return undefined;
  return Number(m[1]) * 1000 + Number((m[2] ?? '').padEnd(3, '0'));
}

/**
 * Reads the recipe file. Only the first seven columns are used (pizza, ingredient, five sizes):
 * the cost columns after them are dropped unread. The title row, the header row and blank rows
 * are skipped. A blank size cell means that size does not exist for the item.
 */
export function parseRecipeCsv(text: string): RecipeCsvResult {
  const rows: RecipeCsvRow[] = [];
  const bad: RecipeCsvResult['bad'] = [];
  const lines = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).split(/\r\n|\n|\r/);
  lines.forEach((raw, index) => {
    const line = index + 1;
    const cells = splitCsvLine(raw);
    const pizza = (cells[0] ?? '').trim();
    const ingredient = (cells[1] ?? '').trim();
    if (pizza === '' || ingredient === '') return; // blank row or the title row
    if (pizza.toLowerCase() === 'pizza' && ingredient.toLowerCase() === 'ingredient') return;
    const milli: RecipeCsvRow['milli'] = {};
    for (const [i, { sizeKey }] of RECIPE_SIZE_COLUMNS.entries()) {
      const cell = (cells[2 + i] ?? '').trim();
      if (cell === '') continue;
      const value = ouncesToMilli(cell);
      if (value === undefined) {
        bad.push({ line, reason: `"${cell}" is not an amount in ounces` });
        return;
      }
      if (value > 0) milli[sizeKey] = value;
    }
    rows.push({ line, pizza, ingredient, milli });
  });
  return { rows, bad };
}

// ---- Looking amounts up -----------------------------------------------------------------

/** What the printed ticket needs from a menu: only these fields are read. */
export interface RecipeMenu {
  items: readonly {
    id: string;
    kind: string;
    /** The item's name: a split pizza's ticket names each part by it. */
    name?: string | undefined;
    recipe?: { includedModifierIds: readonly string[] } | undefined;
    modifierGroupIds?: readonly string[] | undefined;
  }[];
  modifiers: readonly { id: string; name: string; printLabel?: string | undefined }[];
  /** Read to tell a forced choice (bacon or no bacon on a Pesto Chicken) from a topping. */
  modifierGroups?:
    | readonly {
        id: string;
        modifierIds: readonly string[];
        portionable?: boolean | undefined;
      }[]
    | undefined;
}

export interface RecipeTable {
  amount(recipeKey: string, ingredientKey: string, sizeKey: string): number | undefined;
  /** The recipe's ingredients for one size, in file order. */
  ingredients(recipeKey: string, sizeKey: string): { ingredientKey: string; milliOunces: number }[];
  readonly size: number;
}

export function buildRecipeTable(rows: readonly RecipePortionRow[]): RecipeTable {
  const byAmount = new Map<string, number>();
  const byRecipe = new Map<string, RecipePortionRow[]>();
  for (const r of rows) {
    byAmount.set(`${r.recipeKey}|${r.ingredientKey}|${r.sizeKey}`, r.milliOunces);
    const key = `${r.recipeKey}|${r.sizeKey}`;
    byRecipe.set(key, [...(byRecipe.get(key) ?? []), r]);
  }
  for (const list of byRecipe.values()) list.sort((a, b) => a.position - b.position);
  return {
    size: rows.length,
    amount: (recipe, ingredient, size) => byAmount.get(`${recipe}|${ingredient}|${size}`),
    ingredients: (recipe, size) =>
      (byRecipe.get(`${recipe}|${size}`) ?? []).map((r) => ({
        ingredientKey: r.ingredientKey,
        milliOunces: r.milliOunces,
      })),
  };
}

// ---- What the kitchen ticket carries --------------------------------------------------------

/** One recipe line to print: an ingredient of the pizza (or of one section), with its amount. */
export interface KitchenRecipeLine {
  portion: Portion;
  label: string;
  /** Null: on the menu's recipe but with no amount in the file. It still prints, without one. */
  milliOunces: number | null;
}
/**
 * Optional data on a kitchen line. `modifiers` runs parallel to `kitchen.modifiers`: the amount
 * for each, or null for none (removals, defaults, anything the recipe does not cover).
 */
export interface KitchenLineAmounts {
  recipe: KitchenRecipeLine[];
  modifiers: (number | null)[];
  /**
   * Wave 20, owner note 10 (D-10): indexes into `modifiers` of an added topping that should
   * have a weight and has none in the recipe file for its size. The ticket prints "?" there,
   * never a blank. Absent when there is none. Never a removal, a default or a pick.
   */
  unweighed?: number[];
  /**
   * Only on a split pizza: each part in order with its pizza's name, so the ticket can head each
   * group ("1st Half:" then the name). Recipe lines and modifiers say which part by `portion`.
   */
  sections?: { portion: Portion; name: string }[];
}

const PORTION_PARTS: Record<Portion, number> = {
  WHOLE: 1,
  LEFT: 2,
  RIGHT: 2,
  T1: 3,
  T2: 3,
  T3: 3,
  Q1: 4,
  Q2: 4,
  Q3: 4,
  Q4: 4,
};
const PORTION_ORDER: Portion[] = Object.keys(PORTION_PARTS) as Portion[];

const ACTION_PERCENT: Record<string, number> = {
  ADD: 100,
  ON_SIDE: 100,
  SUBSTITUTE: 100,
  EXTRA: EXTRA_PERCENT,
  LIGHT: LIGHT_PERCENT,
  DOUBLE: DOUBLE_PERCENT,
};
/** These change the amount of an ingredient the recipe already has, so they replace its line. */
const SCALES_RECIPE = new Set(['EXTRA', 'LIGHT', 'DOUBLE']);

const shareOf = (milli: number, portion: Portion): number =>
  Math.round(milli / PORTION_PARTS[portion]);
const percentOf = (milli: number, percent: number): number => Math.round((milli * percent) / 100);

interface Scope {
  itemId: string;
  /** Where this scope's recipe sits on the pizza. */
  portion: Portion;
  /** The portion its own modifiers take when they do not say (a section forces its own). */
  forced: Portion | undefined;
  modifiers: readonly CartModifier[];
}

export interface KitchenAmountsInput {
  menu: RecipeMenu;
  table: RecipeTable;
  line: Pick<CartLine, 'itemId' | 'modifiers' | 'sections'>;
  sizeKey: string;
  kitchenModifiers: readonly { label: string; portion: Portion; action: string }[];
}

/**
 * The amounts for one pizza line, from the cart line (which knows each modifier's id and each
 * section's pizza), the menu and the loaded recipes. Pure. Undefined when the item is not a
 * pizza or nothing has an amount, so the ticket prints exactly as before.
 */
export function kitchenAmounts(input: KitchenAmountsInput): KitchenLineAmounts | undefined {
  const { menu, table, line, sizeKey } = input;
  if (table.size === 0) return undefined;
  const items = new Map(menu.items.map((i) => [i.id, i]));
  const modifiers = new Map(menu.modifiers.map((m) => [m.id, m]));
  const nameOf = (ingredientKey: string): string => {
    const m = modifiers.get(ingredientKey);
    return m === undefined ? ingredientKey : (m.printLabel ?? m.name);
  };
  const lineItem = items.get(line.itemId);
  if (lineItem?.kind !== 'PIZZA') return undefined;
  // The crust is on the whole pizza; a section is read too in case a crust ever lands there.
  const pan = [...line.modifiers, ...(line.sections?.parts.flatMap((p) => p.modifiers) ?? [])].some(
    (m) => m.modifierId === PAN_CRUST_MODIFIER_ID && m.action !== 'REMOVE',
  );
  /** A topping's build-your-own amount: the pan one on a pan pizza when there is one. */
  const byoAmount = (ingredientKey: string): number | undefined =>
    (pan ? table.amount(BYO_PAN_RECIPE_KEY, ingredientKey, sizeKey) : undefined) ??
    table.amount(BYO_RECIPE_KEY, ingredientKey, sizeKey);

  const scopes: Scope[] =
    line.sections === undefined
      ? [{ itemId: line.itemId, portion: 'WHOLE', forced: undefined, modifiers: line.modifiers }]
      : line.sections.parts.map((p) => ({
          itemId: p.itemId,
          portion: p.portion,
          forced: p.portion,
          modifiers: p.modifiers,
        }));
  // On a split pizza the line's own modifiers cover the whole pizza.
  const wholeScope: Scope | undefined =
    line.sections === undefined
      ? undefined
      : { itemId: line.itemId, portion: 'WHOLE', forced: undefined, modifiers: line.modifiers };

  const recipe: KitchenRecipeLine[] = [];
  // Whole-pizza amounts (before the portion share) for each modifier that prints an amount.
  const adds: {
    portion: Portion;
    action: string;
    name: string;
    whole: number | null;
    topping: boolean;
  }[] = [];
  // A topping is a modifier of a portionable group (the pizza's toppings). Only a topping with
  // no amount is marked as a missing weight: never a crust, a sauce, a forced choice.
  const toppingIds = new Set(
    (menu.modifierGroups ?? []).filter((g) => g.portionable === true).flatMap((g) => g.modifierIds),
  );

  /** The recipe key for a pizza: its own rows, else the build-your-own rows. */
  const keyFor = (itemId: string): { key: string; base: boolean } | undefined => {
    if (table.ingredients(itemId, sizeKey).length > 0) return { key: itemId, base: false };
    if (table.ingredients(BYO_RECIPE_KEY, sizeKey).length > 0)
      return { key: BYO_RECIPE_KEY, base: true };
    return undefined;
  };

  for (const scope of scopes) {
    const found = keyFor(scope.itemId);
    const scopeItem = items.get(scope.itemId);
    const own = scopeItem?.recipe?.includedModifierIds ?? [];
    // A recipe row for a forced choice (Pesto Chicken: bacon or no bacon) is not always on the
    // pizza: it prints with the choice when the cashier picks it, never in the recipe list.
    const choices = new Set(
      (menu.modifierGroups ?? [])
        .filter((g) => g.portionable !== true && scopeItem?.modifierGroupIds?.includes(g.id))
        .flatMap((g) => g.modifierIds)
        .filter((id) => !own.includes(id)),
    );
    // Modifiers that reach this scope: its own, and the whole pizza's.
    const reaching = [...scope.modifiers, ...(wholeScope?.modifiers ?? [])];
    const portionOf = (m: CartModifier): Portion => scope.forced ?? m.portion;

    // What leaves or changes in this scope's recipe, by ingredient key.
    const dropped = new Set<string>();
    const droppedParts = new Map<string, Set<Portion>>();
    const noteDrop = (id: string, portion: Portion) => {
      if (portion === 'WHOLE' || scope.forced !== undefined) dropped.add(id);
      else droppedParts.set(id, new Set([...(droppedParts.get(id) ?? []), portion]));
    };
    for (const m of reaching) {
      if (m.action === 'REMOVE') noteDrop(m.modifierId, portionOf(m));
      else if (m.action === 'SUBSTITUTE' && m.replacesModifierId !== undefined)
        noteDrop(m.replacesModifierId, portionOf(m));
      else if (SCALES_RECIPE.has(m.action) && own.includes(m.modifierId))
        noteDrop(m.modifierId, portionOf(m));
    }

    if (found !== undefined) {
      for (const row of table.ingredients(found.key, sizeKey)) {
        if (found.base && !BYO_BASE_INGREDIENTS.includes(row.ingredientKey)) continue;
        if (dropped.has(row.ingredientKey) || choices.has(row.ingredientKey)) continue;
        const parts = droppedParts.get(row.ingredientKey);
        if (parts !== undefined) {
          // Part of the pizza lost it: the rest of a halved pizza keeps it, thirds do not.
          const remaining = parts.has('LEFT') ? 'RIGHT' : parts.has('RIGHT') ? 'LEFT' : undefined;
          if (remaining !== undefined && parts.size === 1)
            recipe.push({
              portion: remaining,
              label: nameOf(row.ingredientKey),
              milliOunces: shareOf(row.milliOunces, remaining),
            });
          continue;
        }
        recipe.push({
          portion: scope.portion,
          label: nameOf(row.ingredientKey),
          milliOunces: shareOf(row.milliOunces, scope.portion),
        });
      }
      // On the menu's recipe but not in the file (the owner's file has no garlic row for the
      // Pesto Chicken): the maker must still see it, so it prints with no amount.
      if (!found.base) {
        const inFile = new Set(table.ingredients(found.key, sizeKey).map((r) => r.ingredientKey));
        for (const id of own) {
          if (inFile.has(id) || dropped.has(id) || droppedParts.has(id)) continue;
          recipe.push({ portion: scope.portion, label: nameOf(id), milliOunces: null });
        }
      }
    }

    for (const m of reaching) {
      if (m.action === 'REMOVE') continue;
      const modifier = modifiers.get(m.modifierId);
      if (modifier === undefined) continue;
      // A recipe ingredient takes the pizza's own amount; anything else the build-your-own one.
      const specific =
        (own.includes(m.modifierId) || choices.has(m.modifierId)) &&
        found !== undefined &&
        !found.base
          ? table.amount(found.key, m.modifierId, sizeKey)
          : undefined;
      const byo = specific ?? byoAmount(m.modifierId);
      const percent = ACTION_PERCENT[m.action];
      adds.push({
        portion: portionOf(m),
        action: m.action,
        name: modifier.printLabel ?? modifier.name,
        whole: byo === undefined || percent === undefined ? null : percentOf(byo, percent),
        topping: percent !== undefined && toppingIds.has(m.modifierId),
      });
    }
  }

  // Pair each kitchen modifier with the add it came from: same action, label ends with the name.
  const used = new Set<number>();
  const unweighed: number[] = [];
  const amounts = input.kitchenModifiers.map((km, index): number | null => {
    let best = -1;
    adds.forEach((a, i) => {
      if (used.has(i) || a.action !== km.action || !km.label.endsWith(a.name)) return;
      const better =
        best === -1 ||
        (adds[best]?.portion !== km.portion && a.portion === km.portion) ||
        (adds[best]?.portion === a.portion && a.name.length > (adds[best]?.name.length ?? 0));
      if (better) best = i;
    });
    const hit = adds[best];
    if (hit === undefined) return null;
    used.add(best);
    if (hit.whole === null && hit.topping) unweighed.push(index);
    return hit.whole === null ? null : shareOf(hit.whole, km.portion);
  });

  if (recipe.length === 0 && amounts.every((a) => a === null) && unweighed.length === 0)
    return undefined;
  recipe.sort((a, b) => PORTION_ORDER.indexOf(a.portion) - PORTION_ORDER.indexOf(b.portion));
  const marked = unweighed.length === 0 ? {} : { unweighed };
  if (line.sections === undefined) return { recipe, modifiers: amounts, ...marked };
  const sections = line.sections.parts.map((p) => ({
    portion: p.portion,
    name: items.get(p.itemId)?.name ?? '',
  }));
  return { recipe, modifiers: amounts, ...marked, sections };
}
