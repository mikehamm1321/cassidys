import {
  BYO_PAN_RECIPE_KEY,
  BYO_RECIPE_KEY,
  MenuDocumentSchema,
  parseIngredientListCsv,
  type IngredientListResult,
  type RecipeAdminRecipe,
  type RecipeIngredientEdit,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Kysely } from 'kysely';
import type { Database } from '../schema';
import { resolveIngredient } from './recipe-names';
import { RecipeAdminError, listRecipes, recipeVersion, replaceRecipe } from './recipe-portions';

/**
 * Q-115, owner 2026-11-28: the SP-1 ingredient list (docs/discovery/ingredient-list-2026-11-28.csv)
 * sets the build-your-own weight of each topping it lists, regular crust into `byo` and pan
 * crust into `byo_pan`. Only those amounts change: every other row of the two recipes (the base,
 * toppings the file does not list, sizes it does not give) stays as it is. Nothing is guessed: a
 * row that cannot be read or matched to a topping and a size on the published menu stops the
 * whole load.
 */

export interface IngredientListChange {
  recipeKey: string;
  ingredientKey: string;
  /** The topping's menu name, for the summary. */
  name: string;
  sizeKey: string;
  /** Thousandths of an ounce; null when there was no amount. */
  beforeMilli: number | null;
  afterMilli: number;
}

export interface IngredientListOutcome {
  /** Amounts that differ from what is stored, in file order. */
  changes: IngredientListChange[];
  /** File amounts already stored as they are. */
  unchanged: number;
  /** Readable rows whose topping or size is not on the published menu. */
  unmatched: { line: number; ingredient: string; reason: string }[];
  skipped: IngredientListResult['skipped'];
  bad: IngredientListResult['bad'];
  /** True only when asked to, every row was read and matched, and something changed. */
  applied: boolean;
  /** The recipes as stored after the load (only those written). */
  saved: RecipeAdminRecipe[];
}

/**
 * Plans the ingredient list against the location's stored recipes and, with `apply`, writes it
 * through `replaceRecipe` (one audit entry and one version check per recipe written).
 */
export async function applyIngredientList(
  db: Kysely<Database>,
  locationId: string,
  input: { csv: string; apply: boolean; actorId: string | null; requestId?: string },
  deps: { clock: Clock; idGen: IdGen },
): Promise<IngredientListOutcome> {
  const latest = await db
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
  const parsed = parseIngredientListCsv(input.csv);
  const pizzaSizes = new Set(
    menu.items.filter((i) => i.kind === 'PIZZA').flatMap((i) => i.variants.map((v) => v.sizeKey)),
  );
  const names = new Map(menu.modifiers.map((m) => [m.id, m.name]));

  const recipes = await listRecipes(db, locationId);
  // Each recipe as editable rows in its stored order: ingredient key to amounts by size.
  const work = new Map<
    string,
    { version: string | undefined; rows: Map<string, Record<string, number>> }
  >();
  for (const key of [BYO_RECIPE_KEY, BYO_PAN_RECIPE_KEY]) {
    const stored = recipes.find((r) => r.recipeKey === key);
    const rows = new Map<string, Record<string, number>>();
    for (const r of [...(stored?.rows ?? [])].sort((a, b) => a.position - b.position))
      rows.set(r.ingredientKey, {
        ...(rows.get(r.ingredientKey) ?? {}),
        [r.sizeKey]: r.milliOunces,
      });
    work.set(key, { version: stored?.version, rows });
  }

  const changes: IngredientListChange[] = [];
  const unmatched: IngredientListOutcome['unmatched'] = [];
  let unchanged = 0;
  for (const row of parsed.rows) {
    const ingredientKey = resolveIngredient(row.ingredient, menu);
    if (!names.has(ingredientKey)) {
      unmatched.push({
        line: row.line,
        ingredient: row.ingredient,
        reason: 'no topping on the published menu has this name',
      });
      continue;
    }
    if (!pizzaSizes.has(row.sizeKey)) {
      unmatched.push({
        line: row.line,
        ingredient: row.ingredient,
        reason: `no pizza on the published menu has the size "${row.sizeKey}"`,
      });
      continue;
    }
    const recipeKey = row.pan ? BYO_PAN_RECIPE_KEY : BYO_RECIPE_KEY;
    const rows = work.get(recipeKey)?.rows;
    if (rows === undefined) continue;
    const amounts = rows.get(ingredientKey) ?? {};
    const before = amounts[row.sizeKey];
    if (before === row.milliOunces) {
      unchanged++;
      continue;
    }
    rows.set(ingredientKey, { ...amounts, [row.sizeKey]: row.milliOunces });
    changes.push({
      recipeKey,
      ingredientKey,
      name: names.get(ingredientKey) ?? ingredientKey,
      sizeKey: row.sizeKey,
      beforeMilli: before ?? null,
      afterMilli: row.milliOunces,
    });
  }

  const outcome: IngredientListOutcome = {
    changes,
    unchanged,
    unmatched,
    skipped: parsed.skipped,
    bad: parsed.bad,
    applied: false,
    saved: [],
  };
  if (!input.apply || changes.length === 0 || unmatched.length > 0 || parsed.bad.length > 0)
    return outcome;

  for (const recipeKey of [BYO_RECIPE_KEY, BYO_PAN_RECIPE_KEY]) {
    if (!changes.some((c) => c.recipeKey === recipeKey)) continue;
    const entry = work.get(recipeKey);
    if (entry === undefined) continue;
    const ingredients: RecipeIngredientEdit[] = [...entry.rows].map(([ingredientKey, amounts]) => ({
      ingredientKey,
      amounts,
    }));
    outcome.saved.push(
      await replaceRecipe(
        db,
        locationId,
        {
          recipeKey,
          expectedVersion: entry.version ?? recipeVersion(recipeKey, []),
          ingredients,
          actorId: input.actorId,
          ...(input.requestId === undefined ? {} : { requestId: input.requestId }),
        },
        deps,
      ),
    );
  }
  outcome.applied = true;
  return outcome;
}
