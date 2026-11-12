import {
  RECIPE_SIZE_COLUMNS,
  buildRecipeTable,
  parseRecipeCsv,
  type RecipePortionRow,
  type RecipeTable,
} from '@cassidys/contracts';
import type { Kysely } from 'kysely';
import type { Database } from '../schema';
import { resolveIngredient, resolveRecipeItem, type RecipeMenuWithNames } from './recipe-names';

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
