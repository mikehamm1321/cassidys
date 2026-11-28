import { createHash } from 'node:crypto';
import {
  BYO_RECIPE_KEYS,
  DOUBLE_PERCENT,
  EMPTY_RECIPE_VERSION,
  EXTRA_PERCENT,
  LIGHT_PERCENT,
  MenuDocumentSchema,
  RECIPE_BASE_NAME_MAX,
  RECIPE_BASE_NAME_PATTERN,
  RECIPE_SIZE_COLUMNS,
  buildRecipeTable,
  parseRecipeCsv,
  type CartLine,
  type KitchenLineAmounts,
  type KitchenRecipeLine,
  type MenuDocument,
  type Portion,
  type RecipeAdminRecipe,
  type RecipeIngredientEdit,
  type RecipePortionRow,
  type RecipeTable,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import { sql, type Kysely } from 'kysely';
import type { Database } from '../schema';
import {
  NO_RECIPE_AMOUNTS,
  RECIPE_CHOICE_INGREDIENTS,
  RECIPE_MODIFIER_INGREDIENTS,
  SANDWICH_EXTRA_MEAT,
  resolveIngredient,
  resolveRecipeItem,
  type RecipeMenuWithNames,
} from './recipe-names';

type Executor = Kysely<Database>;

export interface RecipeLoadResult {
  /** File rows that became stored amounts. */
  rowsLoaded: number;
  /** Stored amounts (one per row and size). */
  amountsStored: number;
  /** Rows skipped, by the names in the file. Never guessed. */
  unmatched: { line: number; pizza: string; ingredient: string; reason: string }[];
  /** File names that were matched to a menu item with a different name. */
  renamed: { pizza: string; menuName: string }[];
}

/**
 * Replaces the location's recipe amounts with the file's, in one transaction. Rows whose pizza
 * is not on the published menu, whose amount cannot be read, or that repeat an ingredient are
 * skipped and listed. Only the ounce columns are read.
 */
export async function loadRecipePortions(
  db: Executor,
  input: { locationId: string; csv: string; menu: RecipeMenuWithNames },
): Promise<RecipeLoadResult> {
  const parsed = parseRecipeCsv(input.csv);
  const unmatched: RecipeLoadResult['unmatched'] = parsed.bad.map((b) => ({
    line: b.line,
    pizza: '',
    ingredient: '',
    reason: `line ${String(b.line)}: ${b.reason}`,
  }));
  const renamed = new Map<string, string>();
  const stored: RecipePortionRow[] = [];
  const seen = new Set<string>();
  let rowsLoaded = 0;
  const position = new Map<string, number>();
  for (const row of parsed.rows) {
    const item = resolveRecipeItem(row.pizza, input.menu);
    const skip = (reason: string) =>
      unmatched.push({ line: row.line, pizza: row.pizza, ingredient: row.ingredient, reason });
    if (item === undefined) {
      skip('no menu item with this name');
      continue;
    }
    const ingredientKey = resolveIngredient(row.ingredient, input.menu, item.key);
    const dup = `${item.key}|${ingredientKey}`;
    if (seen.has(dup)) {
      skip('this ingredient is listed twice for the pizza');
      continue;
    }
    // A single-size item (sandwich, breadsticks) has its one amount in the first filled column.
    const menuItem = input.menu.items.find((i) => i.id === item.key);
    const sizes = new Set(menuItem?.variants.map((v) => v.sizeKey));
    const single = menuItem !== undefined && sizes.size === 1 && sizes.has('regular');
    const entries = RECIPE_SIZE_COLUMNS.flatMap(
      ({ sizeKey }): { sizeKey: string; milli: number }[] => {
        const milli = row.milli[sizeKey];
        if (milli === undefined) return [];
        if (single) return [];
        // Sizes the menu item does not sell are not stored.
        if (menuItem !== undefined && !sizes.has(sizeKey)) return [];
        return [{ sizeKey, milli }];
      },
    );
    if (single) {
      const first = RECIPE_SIZE_COLUMNS.map((c) => row.milli[c.sizeKey]).find(
        (m) => m !== undefined,
      );
      if (first !== undefined) entries.push({ sizeKey: 'regular', milli: first });
    }
    if (entries.length === 0) {
      skip('no amount for a size this item has');
      continue;
    }
    seen.add(dup);
    if (item.asMenuName !== undefined) renamed.set(row.pizza, item.asMenuName);
    const at = position.get(item.key) ?? 0;
    position.set(item.key, at + 1);
    for (const e of entries)
      stored.push({
        recipeKey: item.key,
        ingredientKey,
        sizeKey: e.sizeKey,
        position: at,
        milliOunces: e.milli,
      });
    rowsLoaded++;
  }
  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom('recipe_portions').where('location_id', '=', input.locationId).execute();
    for (let i = 0; i < stored.length; i += 500)
      await trx
        .insertInto('recipe_portions')
        .values(
          stored.slice(i, i + 500).map((r) => ({
            location_id: input.locationId,
            recipe_key: r.recipeKey,
            ingredient_key: r.ingredientKey,
            size_key: r.sizeKey,
            position: r.position,
            milli_ounces: r.milliOunces,
          })),
        )
        .execute();
  });
  return {
    rowsLoaded,
    amountsStored: stored.length,
    unmatched,
    renamed: [...renamed].map(([pizza, menuName]) => ({ pizza, menuName })),
  };
}

/** The location's recipe amounts as a lookup table (empty when none are loaded). */
export async function loadRecipeTable(db: Executor, locationId: string): Promise<RecipeTable> {
  const rows = await db
    .selectFrom('recipe_portions')
    .selectAll()
    .where('location_id', '=', locationId)
    .execute();
  return buildRecipeTable(
    rows.map((r) => ({
      recipeKey: r.recipe_key,
      ingredientKey: r.ingredient_key,
      sizeKey: r.size_key,
      position: r.position,
      milliOunces: r.milli_ounces,
    })),
  );
}

// ---- Recipe amounts for an item that is not a pizza (V-4) -------------------------------------

/** As on a pizza (`packages/contracts/src/recipe-portions.ts`): the multiple of the amount. */
const ITEM_ACTION_PERCENT: Readonly<Record<string, number>> = {
  ADD: 100,
  ON_SIDE: 100,
  SUBSTITUTE: 100,
  EXTRA: EXTRA_PERCENT,
  LIGHT: LIGHT_PERCENT,
  DOUBLE: DOUBLE_PERCENT,
};
/** These change the amount of an ingredient the item already has, so they replace its line. */
const ITEM_SCALES_RECIPE = new Set(['EXTRA', 'LIGHT', 'DOUBLE']);

export interface ItemKitchenAmountsInput {
  menu: Pick<MenuDocument, 'items' | 'modifiers' | 'modifierGroups'>;
  table: RecipeTable;
  line: Pick<CartLine, 'itemId' | 'modifiers' | 'sections'>;
  sizeKey: string;
  kitchenModifiers: readonly { label: string; portion: Portion; action: string }[];
}

/**
 * V-4 (owner, 2026-11-23: "the kitchen ticket needs to print the ingredients with their recipe
 * weights"): the amounts for one line that is not a pizza (a sandwich, garlic twists, bread
 * sticks, garlic bread), in the shape the pizza's use, so the ticket prints them the same way.
 * Pizzas stay with `kitchenAmounts` (contracts). Pure, and never throws: undefined (the line
 * prints as before) when the item is a pizza or a salad, has no recipe rows for its size, or
 * anything about it cannot be read.
 *
 * - Every row of the item's recipe prints, in file order, except a removed ingredient (its NO
 *   line prints instead), an ingredient whose amount the cashier changed (extra, light) and a
 *   pick-one choice (cheese, chips or salad): a choice prints its amount on the cashier's pick.
 * - A pick or an add takes the amount of its row in this item's recipe; with no row it prints
 *   with no amount. Never the build-your-own amounts: those are pizza toppings. A sandwich
 *   meat add-on is 1.5 oz (`SANDWICH_EXTRA_MEAT`, owner note 10), not the sandwich's own row.
 * - A line's amounts are for one item, as a pizza's are (2x prints the recipe for one).
 */
export function itemKitchenAmounts(input: ItemKitchenAmountsInput): KitchenLineAmounts | undefined {
  try {
    return itemAmounts(input);
  } catch {
    // A recipe that cannot be read never stops or delays the ticket.
    return undefined;
  }
}

function itemAmounts(input: ItemKitchenAmountsInput): KitchenLineAmounts | undefined {
  const { menu, table, line, sizeKey } = input;
  if (table.size === 0 || line.sections !== undefined) return undefined;
  const item = menu.items.find((i) => i.id === line.itemId);
  if (item === undefined || item.kind === 'PIZZA') return undefined;
  if (
    NO_RECIPE_AMOUNTS.itemIds.includes(item.id) ||
    NO_RECIPE_AMOUNTS.categoryIds.includes(item.categoryId)
  )
    return undefined;
  // Only a whole item has one recipe to print; anything in parts prints as before.
  if (
    line.modifiers.some((m) => m.portion !== 'WHOLE') ||
    input.kitchenModifiers.some((m) => m.portion !== 'WHOLE')
  )
    return undefined;
  const rows = table.ingredients(item.id, sizeKey);
  if (rows.length === 0) return undefined;

  const modifiers = new Map(menu.modifiers.map((m) => [m.id, m]));
  const groupIds = new Set(item.modifierGroupIds);
  // A pick-one group (Cheese: American, Swiss or none; Side: chips or salad).
  const pickOne = new Set(
    menu.modifierGroups
      .filter((g) => groupIds.has(g.id) && g.maxSelect === 1)
      .flatMap((g) => g.modifierIds),
  );
  const choiceFor = RECIPE_CHOICE_INGREDIENTS[item.id] ?? {};
  /** The menu modifiers a recipe row stands for: its own id, a choice, a listed name. */
  const standsFor = (ingredientKey: string): string[] => {
    const lower = ingredientKey.toLowerCase();
    const ids = modifiers.has(ingredientKey) ? [ingredientKey] : [];
    const choice = choiceFor[lower];
    if (choice !== undefined) ids.push(choice);
    for (const [id, keys] of Object.entries(RECIPE_MODIFIER_INGREDIENTS))
      if (keys.includes(lower)) ids.push(id);
    return ids;
  };
  const rowsFor = rows.map((r) => ({ ...r, ids: standsFor(r.ingredientKey) }));
  const rowOf = (modifierId: string) => rowsFor.find((r) => r.ids.includes(modifierId));
  /** The ingredient's name; "Turkey", not its add-on button "ADD TURKEY". */
  const labelOf = (ingredientKey: string): string => {
    const m = modifiers.get(ingredientKey);
    if (m === undefined) return ingredientKey;
    const asAdd = m.printLabel?.trim().toUpperCase() === `ADD ${m.name.trim().toUpperCase()}`;
    return m.printLabel === undefined || asAdd ? m.name : m.printLabel;
  };

  const leaves = new Set<string>();
  for (const m of line.modifiers) {
    if (m.action === 'REMOVE' || ITEM_SCALES_RECIPE.has(m.action)) leaves.add(m.modifierId);
    else if (m.action === 'SUBSTITUTE' && m.replacesModifierId !== undefined)
      leaves.add(m.replacesModifierId);
  }
  const recipe: KitchenRecipeLine[] = rowsFor
    .filter((r) => !r.ids.some((id) => leaves.has(id) || pickOne.has(id)))
    .map((r) => ({
      portion: 'WHOLE',
      label: labelOf(r.ingredientKey),
      milliOunces: r.milliOunces,
    }));

  // What the cashier picked or added, each with its row's amount (or none).
  const adds = line.modifiers.flatMap((m) => {
    if (m.action === 'REMOVE') return [];
    const modifier = modifiers.get(m.modifierId);
    if (modifier === undefined) return [];
    // D-10: a meat add-on is extra meat, 1.5 oz, never the sandwich's own (4 oz) row.
    const base = SANDWICH_EXTRA_MEAT.modifierIds.includes(m.modifierId)
      ? SANDWICH_EXTRA_MEAT.milliOunces
      : rowOf(m.modifierId)?.milliOunces;
    const percent = ITEM_ACTION_PERCENT[m.action];
    return [
      {
        action: m.action,
        name: modifier.printLabel ?? modifier.name,
        milli:
          base === undefined || percent === undefined ? null : Math.round((base * percent) / 100),
      },
    ];
  });
  // Pair each kitchen modifier with the pick it came from: same action, label ends with the name.
  const used = new Set<number>();
  const amounts = input.kitchenModifiers.map((km): number | null => {
    let best = -1;
    adds.forEach((a, i) => {
      if (used.has(i) || a.action !== km.action || !km.label.endsWith(a.name)) return;
      if (best === -1 || a.name.length > (adds[best]?.name.length ?? 0)) best = i;
    });
    const hit = adds[best];
    if (hit === undefined) return null;
    used.add(best);
    return hit.milli;
  });
  if (recipe.length === 0 && amounts.every((a) => a === null)) return undefined;
  return { recipe, modifiers: amounts };
}

// ---- Editing one recipe from the back office (wave 15) ---------------------------------------

/** Plain-code order, never locale order, so the same rows always hash the same. */
const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function sortRows(rows: readonly RecipePortionRow[]): RecipePortionRow[] {
  return [...rows].sort(
    (a, b) =>
      a.position - b.position ||
      byCode(a.ingredientKey, b.ingredientKey) ||
      byCode(a.sizeKey, b.sizeKey),
  );
}

/**
 * The version of one recipe: a SHA-256 of its stored rows. It needs no column and no
 * migration, and it changes exactly when the rows do; saving the same rows again gives the
 * same version, which is harmless (nothing anyone typed is lost). The recipe key is part of
 * it, so one recipe's version is never accepted for another. A recipe with no rows has the
 * fixed EMPTY_RECIPE_VERSION, so the screen can start a new one without asking.
 */
export function recipeVersion(recipeKey: string, rows: readonly RecipePortionRow[]): string {
  if (rows.length === 0) return EMPTY_RECIPE_VERSION;
  const hash = createHash('sha256').update(`recipe\u0000${recipeKey}\n`);
  for (const r of sortRows(rows))
    hash.update(
      `${r.ingredientKey}\u0000${r.sizeKey}\u0000${String(r.position)}\u0000${String(r.milliOunces)}\n`,
    );
  return hash.digest('hex');
}

function toRow(r: Database['recipe_portions']): RecipePortionRow {
  return {
    recipeKey: r.recipe_key,
    ingredientKey: r.ingredient_key,
    sizeKey: r.size_key,
    position: r.position,
    milliOunces: r.milli_ounces,
  };
}

function recipeOf(recipeKey: string, rows: readonly RecipePortionRow[]): RecipeAdminRecipe {
  return { recipeKey, version: recipeVersion(recipeKey, rows), rows: sortRows(rows) };
}

/** Every recipe of the location with its version, by recipe key. */
export async function listRecipes(db: Executor, locationId: string): Promise<RecipeAdminRecipe[]> {
  const rows = await db
    .selectFrom('recipe_portions')
    .selectAll()
    .where('location_id', '=', locationId)
    .execute();
  const byRecipe = new Map<string, RecipePortionRow[]>();
  for (const r of rows.map(toRow))
    byRecipe.set(r.recipeKey, [...(byRecipe.get(r.recipeKey) ?? []), r]);
  return [...byRecipe.keys()].sort(byCode).map((key) => recipeOf(key, byRecipe.get(key) ?? []));
}

export interface RecipeEditIssue {
  /** Where in the request: `recipeKey`, `ingredients.2.ingredientKey`, `ingredients.0.amounts.large`. */
  path: string;
  /** Plain words, naming the row. */
  message: string;
}

/**
 * Checks one recipe edit against the published menu. Pure. The recipe key is `byo`, `byo_pan` or
 * an item on the menu; each size is one of that item's sizes (any pizza size for the two
 * build-your-own recipes); each
 * ingredient is a topping on the menu or a plain base name; no ingredient twice.
 */
export function validateRecipeEdit(
  menu: Pick<MenuDocument, 'items' | 'modifiers'>,
  recipeKey: string,
  ingredients: readonly RecipeIngredientEdit[],
): RecipeEditIssue[] {
  const issues: RecipeEditIssue[] = [];
  const item = menu.items.find((i) => i.id === recipeKey);
  const byo = BYO_RECIPE_KEYS.includes(recipeKey);
  if (!byo && item === undefined) {
    return [
      {
        path: 'recipeKey',
        message: `"${recipeKey}" is not an item on the published menu. If it is new, publish the menu first.`,
      },
    ];
  }
  const sizes = new Set(
    (byo ? menu.items.filter((i) => i.kind === 'PIZZA') : item ? [item] : []).flatMap((i) =>
      i.variants.map((v) => v.sizeKey),
    ),
  );
  const modifiers = new Map(menu.modifiers.map((m) => [m.id, m]));
  const seen = new Map<string, number>();
  ingredients.forEach((ing, index) => {
    const modifier = modifiers.get(ing.ingredientKey);
    const name = modifier?.name ?? ing.ingredientKey;
    const row = `Row ${String(index + 1)} (${name})`;
    const at = `ingredients.${String(index)}`;
    const base =
      ing.ingredientKey.length <= RECIPE_BASE_NAME_MAX &&
      RECIPE_BASE_NAME_PATTERN.test(ing.ingredientKey);
    if (modifier === undefined && !base) {
      issues.push({
        path: `${at}.ingredientKey`,
        message: `${row}: not a topping on the published menu, and a base ingredient name may only have letters, digits and spaces (at most ${String(RECIPE_BASE_NAME_MAX)} characters).`,
      });
    }
    // "Cheese" and "cheese" are the same ingredient to the person making the pizza.
    const same = ing.ingredientKey.toLowerCase();
    const first = seen.get(same);
    if (first !== undefined) {
      issues.push({
        path: `${at}.ingredientKey`,
        message: `${row}: already in row ${String(first + 1)}. List each ingredient once.`,
      });
    } else seen.set(same, index);
    for (const sizeKey of Object.keys(ing.amounts)) {
      if (sizes.has(sizeKey)) continue;
      issues.push({
        path: `${at}.amounts.${sizeKey}`,
        message: byo
          ? `${row}: no pizza on the published menu has the size "${sizeKey}".`
          : `${row}: ${item?.name ?? recipeKey} has no size "${sizeKey}" on the published menu.`,
      });
    }
  });
  return issues;
}

export class RecipeAdminError extends Error {
  override readonly name = 'RecipeAdminError';
  constructor(
    readonly kind: 'MENU_NOT_PUBLISHED' | 'INVALID' | 'VERSION_CONFLICT',
    message: string,
    readonly issues: readonly RecipeEditIssue[] = [],
    readonly actualVersion?: string,
  ) {
    super(message);
  }
}

export interface ReplaceRecipeInput {
  recipeKey: string;
  expectedVersion: string;
  ingredients: readonly RecipeIngredientEdit[];
  /** Null when no staff member is signed in: `hub:setup ingredients` on the hub itself. */
  actorId: string | null;
  deviceId?: string;
  requestId?: string;
}

/**
 * Replaces one recipe's rows, in one transaction, under a per-recipe lock: of two saves from
 * the same version exactly one wins and the other gets VERSION_CONFLICT. Other recipes are
 * not touched. Writes one audit entry. Answers the recipe as stored.
 */
export function replaceRecipe(
  db: Executor,
  locationId: string,
  input: ReplaceRecipeInput,
  deps: { clock: Clock; idGen: IdGen },
): Promise<RecipeAdminRecipe> {
  return db.transaction().execute(async (trx) => {
    // Held to the end of the transaction. Read COMMITTED: what the previous holder wrote is
    // visible to every statement after this one.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`recipe:${locationId}:${input.recipeKey}`}, 0))`.execute(
      trx,
    );
    const latest = await trx
      .selectFrom('menu_versions')
      .select('document')
      .where('location_id', '=', locationId)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (latest === undefined) {
      throw new RecipeAdminError('MENU_NOT_PUBLISHED', 'The shop has no published menu yet');
    }
    const menu = MenuDocumentSchema.parse(latest.document);

    const current = (
      await trx
        .selectFrom('recipe_portions')
        .selectAll()
        .where('location_id', '=', locationId)
        .where('recipe_key', '=', input.recipeKey)
        .execute()
    ).map(toRow);
    const actualVersion = recipeVersion(input.recipeKey, current);
    if (actualVersion !== input.expectedVersion) {
      throw new RecipeAdminError(
        'VERSION_CONFLICT',
        'Someone else changed this recipe. Reload to see their changes.',
        [],
        actualVersion,
      );
    }

    const issues = validateRecipeEdit(menu, input.recipeKey, input.ingredients);
    if (issues.length > 0) {
      throw new RecipeAdminError('INVALID', 'The recipe has problems', issues);
    }

    const next: RecipePortionRow[] = input.ingredients.flatMap((ing, position) =>
      Object.entries(ing.amounts).map(([sizeKey, milliOunces]) => ({
        recipeKey: input.recipeKey,
        ingredientKey: ing.ingredientKey,
        sizeKey,
        position,
        milliOunces,
      })),
    );
    await trx
      .deleteFrom('recipe_portions')
      .where('location_id', '=', locationId)
      .where('recipe_key', '=', input.recipeKey)
      .execute();
    if (next.length > 0)
      await trx
        .insertInto('recipe_portions')
        .values(
          next.map((r) => ({
            location_id: locationId,
            recipe_key: r.recipeKey,
            ingredient_key: r.ingredientKey,
            size_key: r.sizeKey,
            position: r.position,
            milli_ounces: r.milliOunces,
          })),
        )
        .execute();

    const stored = recipeOf(input.recipeKey, next);
    await trx
      .insertInto('audit_logs')
      .values({
        id: deps.idGen.next(),
        location_id: locationId,
        occurred_at: deps.clock.now(),
        actor_employee_id: input.actorId,
        device_id: input.deviceId ?? null,
        action: 'RECIPE_AMOUNTS_SAVED',
        target_type: 'recipe',
        target_id: input.recipeKey,
        reason: null,
        details: JSON.stringify({
          recipeKey: input.recipeKey,
          ingredientsBefore: new Set(current.map((r) => r.ingredientKey)).size,
          ingredientsAfter: input.ingredients.length,
          versionBefore: actualVersion,
          versionAfter: stored.version,
        }),
        request_id: input.requestId ?? null,
      })
      .execute();
    return stored;
  });
}
