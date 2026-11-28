import {
  BYO_RECIPE_KEYS,
  RECIPE_BASE_NAME_MAX,
  RECIPE_BASE_NAME_PATTERN,
  RECIPE_MAX_MILLI_OUNCES,
  type MenuDocument,
  type RecipeAdminRecipe,
  type RecipeIngredientEdit,
} from '@cassidys/contracts';

/**
 * Wave 15: the recipe screen's arithmetic, kept apart from the screen so it can be tested
 * alone. Ounces are typed as text and turned into thousandths of an ounce by reading the
 * digits, never through binary floating point.
 */

export interface RecipeSize {
  sizeKey: string;
  label: string;
}

/** One ingredient row as typed: the text in each size box. */
export interface WorkRow {
  ingredientKey: string;
  cells: Record<string, string>;
}

export type OuncesResult =
  { kind: 'blank' } | { kind: 'ok'; milli: number } | { kind: 'bad'; reason: string };

const OUNCES = /^(?:(\d{1,3})(?:\.(\d{0,3}))?|\.(\d{1,3}))$/;

/** "3" → 3000, ".75" → 750, "10.5" → 10500. Up to three decimals (the owner's file has some). */
export function parseOunces(text: string): OuncesResult {
  const t = text.trim();
  if (t === '') return { kind: 'blank' };
  const m = OUNCES.exec(t);
  if (m === null)
    return { kind: 'bad', reason: `"${t}" is not an amount in ounces (like 3, .75 or 10.5)` };
  const whole = m[1] ?? '0';
  const fraction = (m[2] ?? m[3] ?? '').padEnd(3, '0');
  const milli = Number(whole) * 1000 + Number(fraction);
  if (milli === 0)
    return { kind: 'bad', reason: 'must be more than 0 (leave the box empty for none)' };
  if (milli > RECIPE_MAX_MILLI_OUNCES)
    return {
      kind: 'bad',
      reason: `must be at most ${String(RECIPE_MAX_MILLI_OUNCES / 1000)} ounces`,
    };
  return { kind: 'ok', milli };
}

/** 3000 → "3", 750 → "0.75", 10500 → "10.5", 375 → "0.375" (never rounded: it must save back as it was). */
export function formatOunces(milli: number): string {
  const whole = Math.floor(milli / 1000);
  const fraction = String(milli % 1000)
    .padStart(3, '0')
    .replace(/0+$/, '');
  return fraction === '' ? String(whole) : `${String(whole)}.${fraction}`;
}

/** The size columns: the item's own sizes; for build-your-own every pizza size on the menu. */
export function sizesFor(doc: MenuDocument, recipeKey: string): RecipeSize[] {
  const items = BYO_RECIPE_KEYS.includes(recipeKey)
    ? doc.items.filter((i) => i.kind === 'PIZZA')
    : doc.items.filter((i) => i.id === recipeKey);
  const sizes: RecipeSize[] = [];
  for (const item of items)
    for (const v of [...item.variants].sort((a, b) => a.sortOrder - b.sortOrder))
      if (!sizes.some((s) => s.sizeKey === v.sizeKey))
        sizes.push({ sizeKey: v.sizeKey, label: v.name });
  return sizes;
}

/** The stored rows as editable rows, in recipe order. */
export function workFromRecipe(recipe: RecipeAdminRecipe | undefined): WorkRow[] {
  const rows: (WorkRow & { position: number })[] = [];
  for (const r of recipe?.rows ?? []) {
    let row = rows.find((w) => w.ingredientKey === r.ingredientKey);
    if (row === undefined) {
      row = { ingredientKey: r.ingredientKey, cells: {}, position: r.position };
      rows.push(row);
    }
    row.cells[r.sizeKey] = formatOunces(r.milliOunces);
  }
  return rows
    .sort((a, b) => a.position - b.position)
    .map(({ ingredientKey, cells }) => ({ ingredientKey, cells }));
}

/** Sizes with stored amounts that the item no longer has: they go when the recipe is saved. */
export function hiddenSizes(recipe: RecipeAdminRecipe | undefined, sizes: RecipeSize[]): string[] {
  const shown = new Set(sizes.map((s) => s.sizeKey));
  return [...new Set((recipe?.rows ?? []).map((r) => r.sizeKey))].filter((k) => !shown.has(k));
}

/** A topping's menu name, else the base name itself. */
export function ingredientName(doc: MenuDocument, ingredientKey: string): string {
  return doc.modifiers.find((m) => m.id === ingredientKey)?.name ?? ingredientKey;
}

/** What blocks Save, in plain words naming the row and the size. */
export function workProblems(doc: MenuDocument, work: WorkRow[], sizes: RecipeSize[]): string[] {
  const problems: string[] = [];
  for (const row of work) {
    const name = ingredientName(doc, row.ingredientKey);
    let any = false;
    for (const size of sizes) {
      const result = parseOunces(row.cells[size.sizeKey] ?? '');
      if (result.kind === 'bad') problems.push(`${name}, ${size.label}: ${result.reason}`);
      if (result.kind !== 'blank') any = true;
    }
    if (!any) problems.push(`${name}: enter an amount for at least one size, or remove the row`);
  }
  return problems;
}

/** The save request body's ingredients (only the sizes shown; blank boxes are left out). */
export function ingredientsFromWork(work: WorkRow[], sizes: RecipeSize[]): RecipeIngredientEdit[] {
  return work.map((row) => {
    const amounts: Record<string, number> = {};
    for (const size of sizes) {
      const result = parseOunces(row.cells[size.sizeKey] ?? '');
      if (result.kind === 'ok') amounts[size.sizeKey] = result.milli;
    }
    return { ingredientKey: row.ingredientKey, amounts };
  });
}

/** Whether two sets of rows mean the same recipe (".75" and "0.75" are the same amount). */
export function sameWork(a: WorkRow[], b: WorkRow[], sizes: RecipeSize[]): boolean {
  const key = (rows: WorkRow[]) =>
    JSON.stringify(
      rows.map((r) => [
        r.ingredientKey,
        sizes.map((s) => {
          const p = parseOunces(r.cells[s.sizeKey] ?? '');
          return p.kind === 'ok'
            ? p.milli
            : p.kind === 'bad'
              ? `bad:${r.cells[s.sizeKey] ?? ''}`
              : 0;
        }),
      ]),
    );
  return key(a) === key(b);
}

/** A typed base ingredient name, or why it cannot be added. */
export function checkBaseName(
  text: string,
  doc: MenuDocument,
  work: WorkRow[],
): { ok: true; name: string } | { ok: false; reason: string } {
  const name = text.trim().replace(/\s+/g, ' ');
  if (name === '') return { ok: false, reason: 'Type a name first (like Dough or Pizza Sauce)' };
  if (name.length > RECIPE_BASE_NAME_MAX || !RECIPE_BASE_NAME_PATTERN.test(name))
    return {
      ok: false,
      reason: `Use letters, digits and spaces only, at most ${String(RECIPE_BASE_NAME_MAX)} characters`,
    };
  const lower = name.toLowerCase();
  const topping = doc.modifiers.find((m) => m.name.toLowerCase() === lower);
  if (topping !== undefined)
    return { ok: false, reason: `${topping.name} is a topping: pick it from the list instead` };
  if (work.some((r) => r.ingredientKey.toLowerCase() === lower))
    return { ok: false, reason: `${name} is already in this recipe` };
  return { ok: true, name };
}

export interface RecipeWarnings {
  /** Toppings in the specialty recipe (from the draft) with no amounts here. */
  missing: string[];
  /** Toppings with amounts here that the specialty recipe does not include. */
  extra: string[];
}

/**
 * Gentle notes comparing the draft's specialty recipe (the chips) with the amounts. Base
 * names (Dough, Cheese) and the item's forced choices (Pesto Chicken: bacon or no bacon) are
 * not toppings of the recipe, so they never count as extra.
 */
export function recipeWarnings(
  doc: MenuDocument,
  recipeKey: string,
  work: WorkRow[],
): RecipeWarnings {
  const item = doc.items.find((i) => i.id === recipeKey);
  const included = item?.recipe?.includedModifierIds;
  if (item === undefined || included === undefined) return { missing: [], extra: [] };
  const choices = new Set(
    doc.modifierGroups
      .filter((g) => !g.portionable && item.modifierGroupIds.includes(g.id))
      .flatMap((g) => g.modifierIds),
  );
  const have = new Set(work.map((r) => r.ingredientKey));
  const toppings = new Set(doc.modifiers.map((m) => m.id));
  return {
    missing: included.filter((id) => !have.has(id)),
    extra: work
      .map((r) => r.ingredientKey)
      .filter((k) => toppings.has(k) && !included.includes(k) && !choices.has(k)),
  };
}
