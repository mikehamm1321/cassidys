import { sql, type Kysely, type Transaction } from 'kysely';
import {
  MILLI_OUNCES_PER_POUND,
  MenuDocumentSchema,
  OrderSnapshotSchema,
  USAGE_EXACT_PARTS,
  UsageReportSchema,
  kitchenAmounts,
  type Cart,
  type CartLine,
  type MenuDocument,
  type Portion,
  type PricedLine,
  type RecipeTable,
  type SaveUsageActualsRequest,
  type UsageActualRow,
  type UsageActuals,
  type UsageIngredientRow,
  type UsageMissingWeightRow,
  type UsageNoWeightRow,
  type UsageReport,
  type UsageVarianceRow,
  type UsageVarianceTotals,
} from '@cassidys/contracts';
import type { Clock, IdGen } from '@cassidys/domain';
import type { Db } from '../db';
import type { Database } from '../schema';
import { itemKitchenAmounts, loadRecipeTable } from '../production/recipe-portions';
import {
  RECIPE_CHOICE_INGREDIENTS,
  RECIPE_MODIFIER_INGREDIENTS,
  SANDWICH_EXTRA_MEAT,
} from '../production/recipe-names';
import { businessDates } from './dates';

/**
 * ADR-0020 (Q-127): theoretical ingredient usage from the recipe weights, the actual usage a
 * manager brings in from ProfitPlus, and the variance between them. Spec:
 * docs/specifications/USAGE_VARIANCE.md.
 *
 * The ounces of each line are the kitchen ticket's own: `kitchenAmounts` for a pizza and
 * `itemKitchenAmounts` for anything else, exactly as `routing.ts` calls them, on the menu
 * version the order was priced on and the line's own kitchen modifiers. Two things are
 * changed in what they are given, never in what they decide:
 * - the recipe table is read 24 times larger, so every share (½, ⅓, ¼) and every multiple
 *   (extra 1.5, light 0.5, double 2) comes out a whole number: the ticket rounds each one to
 *   print it, this report keeps it exact, in 24ths of a milli-ounce;
 * - each modifier's name is replaced by a marker holding its id, so each amount the ticket
 *   prints can be put to its ingredient key and not just its printed name.
 */

type Executor = Kysely<Database>;
type Trx = Transaction<Database>;
type UsageMenu = Pick<MenuDocument, 'items' | 'modifiers' | 'modifierGroups'>;
interface Range {
  from: string;
  to: string;
}

const PARTS = USAGE_EXACT_PARTS;
const OPEN = '\u0001';
const CLOSE = '\u0002';
const marker = (id: string): string => `${OPEN}${id}${CLOSE}`;
/** The ingredient key behind a printed label: a marked modifier id, or a plain base name. */
const keyOfLabel = (label: string): string =>
  label.startsWith(OPEN) && label.endsWith(CLOSE) ? label.slice(1, -1) : label;

/** What the item path (`itemKitchenAmounts`) gives an amount for: anything but a removal. */
const ITEM_AMOUNT_ACTIONS = new Set(['ADD', 'ON_SIDE', 'SUBSTITUTE', 'EXTRA', 'LIGHT', 'DOUBLE']);

/** One menu version, prepared once for every line priced on it. */
export interface UsageContext {
  menu: UsageMenu;
  /** The same menu with each modifier's name and print label replaced by a marker. */
  marked: UsageMenu;
  table: RecipeTable;
  /** `table`, read 24 times larger. */
  scaled: RecipeTable;
}

export function usageContext(menu: UsageMenu, table: RecipeTable): UsageContext {
  return {
    menu,
    marked: {
      items: menu.items,
      modifierGroups: menu.modifierGroups,
      modifiers: menu.modifiers.map((m) => ({
        ...m,
        name: marker(m.id),
        printLabel: marker(m.id),
      })),
    },
    table,
    scaled: {
      size: table.size,
      amount: (recipe, ingredient, size) => {
        const a = table.amount(recipe, ingredient, size);
        return a === undefined ? undefined : a * PARTS;
      },
      ingredients: (recipe, size) =>
        table.ingredients(recipe, size).map((r) => ({ ...r, milliOunces: r.milliOunces * PARTS })),
    },
  };
}

type KitchenModifier = PricedLine['kitchen']['modifiers'][number];

/**
 * The line's kitchen modifiers with each label replaced by the marker of the cart modifier it
 * came from, chosen as the ticket pairs them: same action, the label ends with the modifier's
 * printed name, the same portion first, then the longest name. One the cart has no modifier
 * for (a group default the engine printed) keeps its label and gets no amount, as on the ticket.
 */
function markKitchenModifiers(
  menu: UsageMenu,
  line: Pick<CartLine, 'modifiers' | 'sections'>,
  kitchen: readonly KitchenModifier[],
): { marked: KitchenModifier[]; ids: (string | undefined)[] } {
  const byId = new Map(menu.modifiers.map((m) => [m.id, m]));
  const candidates: { id: string; action: string; portions: Portion[] }[] = [];
  if (line.sections === undefined) {
    for (const m of line.modifiers)
      candidates.push({ id: m.modifierId, action: m.action, portions: [m.portion] });
  } else {
    const parts = line.sections.parts;
    for (const p of parts)
      for (const m of p.modifiers)
        candidates.push({ id: m.modifierId, action: m.action, portions: [p.portion] });
    // A whole-pizza modifier reaches every section, at that section's portion.
    for (const m of line.modifiers)
      candidates.push({
        id: m.modifierId,
        action: m.action,
        portions: parts.map((p) => p.portion),
      });
  }
  const marked: KitchenModifier[] = [];
  const ids: (string | undefined)[] = [];
  for (const km of kitchen) {
    let best: { id: string; same: boolean; length: number } | undefined;
    for (const c of candidates) {
      if (c.action === 'REMOVE' || c.action !== km.action) continue;
      const modifier = byId.get(c.id);
      if (modifier === undefined) continue;
      const name = modifier.printLabel ?? modifier.name;
      if (!km.label.endsWith(name)) continue;
      const same = c.portions.includes(km.portion);
      if (
        best === undefined ||
        (same && !best.same) ||
        (same === best.same && name.length > best.length)
      )
        best = { id: c.id, same, length: name.length };
    }
    marked.push(best === undefined ? km : { ...km, label: marker(best.id) });
    ids.push(best?.id);
  }
  return { marked, ids };
}

/**
 * On an item that is not a pizza, the recipe row a modifier stands for (as
 * `itemKitchenAmounts` finds it): a row stored under its own id, a pick-one choice
 * (`RECIPE_CHOICE_INGREDIENTS`), or a listed name (`RECIPE_MODIFIER_INGREDIENTS`). With none,
 * the modifier's own id (a meat added to a sandwich that has no row for it).
 */
function itemIngredientKey(
  ctx: UsageContext,
  itemId: string,
  sizeKey: string,
  modifierId: string,
): string {
  const ids = new Set(ctx.menu.modifiers.map((m) => m.id));
  const choiceFor = RECIPE_CHOICE_INGREDIENTS[itemId] ?? {};
  const listed = RECIPE_MODIFIER_INGREDIENTS[modifierId] ?? [];
  for (const row of ctx.table.ingredients(itemId, sizeKey)) {
    const lower = row.ingredientKey.toLowerCase();
    if (ids.has(row.ingredientKey) && row.ingredientKey === modifierId) return row.ingredientKey;
    if (choiceFor[lower] === modifierId) return row.ingredientKey;
    if (listed.includes(lower)) return row.ingredientKey;
  }
  return modifierId;
}

/** One unit of a line: 24ths of a milli-ounce by ingredient key, and what had no weight. */
export interface LineUsage {
  amounts: Map<string, number>;
  /** Ingredient keys on the line with no weight for its size (once each). */
  missing: string[];
}

/**
 * The ounces one unit of a line uses, in 24ths of a milli-ounce, by the ticket's rules.
 * Undefined when the ticket would print no amounts at all (no recipe rows for the item or its
 * size, a salad, an item in parts, anything that cannot be read).
 */
export function lineUsage(
  ctx: UsageContext,
  line: CartLine,
  priced: Pick<PricedLine, 'sizeKey' | 'kitchen'>,
): LineUsage | undefined {
  const item = ctx.menu.items.find((i) => i.id === line.itemId);
  if (item === undefined || ctx.table.size === 0) return undefined;
  const pizza = item.kind === 'PIZZA';
  const { marked, ids } = markKitchenModifiers(ctx.menu, line, priced.kitchen.modifiers);
  const input = {
    menu: ctx.marked,
    table: ctx.scaled,
    line,
    sizeKey: priced.sizeKey,
    kitchenModifiers: marked,
  };
  let result: ReturnType<typeof kitchenAmounts>;
  try {
    result = pizza ? kitchenAmounts(input) : itemKitchenAmounts(input);
  } catch {
    return undefined;
  }
  if (result === undefined) return undefined;
  const amounts = new Map<string, number>();
  const missing = new Set<string>();
  const add = (key: string, parts: number) => {
    amounts.set(key, (amounts.get(key) ?? 0) + parts);
  };
  for (const row of result.recipe) {
    const key = keyOfLabel(row.label);
    if (row.milliOunces === null) missing.add(key);
    else add(key, row.milliOunces);
  }
  result.modifiers.forEach((value, index) => {
    const id = ids[index];
    if (id === undefined) return;
    const action = marked[index]?.action ?? '';
    if (pizza) {
      if (value !== null) add(id, value);
      else if (result.unweighed?.includes(index) === true) missing.add(id);
      return;
    }
    const key = itemIngredientKey(ctx, line.itemId, priced.sizeKey, id);
    if (value === null) {
      if (ITEM_AMOUNT_ACTIONS.has(action)) missing.add(key);
      return;
    }
    // The sandwich meat add-on is a fixed weight, not read from the (scaled) table.
    add(key, SANDWICH_EXTRA_MEAT.modifierIds.includes(id) ? value * PARTS : value);
  });
  return { amounts, missing: [...missing] };
}

/** Adds up the usage of counted orders. */
export class UsageTally {
  private readonly totals = new Map<string, number>();
  private readonly names = new Map<string, { name: string; version: number }>();
  private readonly noWeight = new Map<string, UsageNoWeightRow>();
  private readonly missing = new Map<string, Omit<UsageMissingWeightRow, 'name'>>();
  private weighed = 0;
  private readonly named = new WeakSet<UsageContext>();

  addOrder(cart: Cart, lines: readonly PricedLine[], ctx: UsageContext, version = 0): void {
    if (!this.named.has(ctx)) {
      for (const m of ctx.menu.modifiers) this.name(m.id, m.name, version);
      this.named.add(ctx);
    }
    for (const priced of lines) {
      const cartLine = cart.lines.find(
        (c, i) => (c.lineId ?? `line-${String(i + 1)}`) === priced.lineId,
      );
      const usage = cartLine === undefined ? undefined : lineUsage(ctx, cartLine, priced);
      const total =
        usage === undefined ? 0 : [...usage.amounts.values()].reduce((s, v) => s + v, 0);
      const q = priced.quantity;
      if (usage === undefined || total === 0) {
        const key = `${priced.itemId}|${priced.sizeKey}`;
        const seen = this.noWeight.get(key);
        this.noWeight.set(key, {
          itemId: priced.itemId,
          itemName: priced.itemName,
          sizeKey: priced.sizeKey,
          sizeName: priced.variantName,
          quantity: (seen?.quantity ?? 0) + q,
        });
        continue;
      }
      this.weighed += q;
      for (const [key, parts] of usage.amounts)
        this.totals.set(key, (this.totals.get(key) ?? 0) + parts * q);
      for (const ingredientKey of usage.missing) {
        const key = `${ingredientKey}|${priced.itemId}|${priced.sizeKey}`;
        const seen = this.missing.get(key);
        this.missing.set(key, {
          ingredientKey,
          itemId: priced.itemId,
          itemName: priced.itemName,
          sizeKey: priced.sizeKey,
          sizeName: priced.variantName,
          quantity: (seen?.quantity ?? 0) + q,
        });
      }
    }
  }

  /** A display name from a menu: the newest version that names it wins. */
  name(key: string, name: string, version: number): void {
    const seen = this.names.get(key);
    if (seen === undefined || version >= seen.version) this.names.set(key, { name, version });
  }

  nameOf(key: string): string {
    return this.names.get(key)?.name ?? key;
  }

  /** Exact theoretical usage by ingredient key, in 24ths of a milli-ounce. */
  exact(): ReadonlyMap<string, number> {
    return this.totals;
  }

  usage(): UsageIngredientRow[] {
    return [...this.totals.entries()]
      .filter(([, parts]) => parts > 0)
      .map(([ingredientKey, parts]) => ({
        ingredientKey,
        name: this.nameOf(ingredientKey),
        theoreticalMilliOunces: Number(divideHalfUp(BigInt(parts), BigInt(PARTS))),
        theoretical24ths: parts,
      }))
      .sort(
        (a, b) =>
          b.theoretical24ths - a.theoretical24ths ||
          byText(a.name, b.name) ||
          byText(a.ingredientKey, b.ingredientKey),
      );
  }

  coverage(): UsageReport['coverage'] {
    return {
      weighedQuantity: this.weighed,
      noWeight: [...this.noWeight.values()].sort(
        (a, b) =>
          b.quantity - a.quantity ||
          byText(a.itemName, b.itemName) ||
          byText(a.sizeName, b.sizeName),
      ),
      missingWeights: [...this.missing.values()]
        .map((m) => ({ ...m, name: this.nameOf(m.ingredientKey) }))
        .sort(
          (a, b) =>
            b.quantity - a.quantity ||
            byText(a.name, b.name) ||
            byText(a.itemName, b.itemName) ||
            byText(a.sizeName, b.sizeName),
        ),
    };
  }
}

/** a / b rounded half away from zero (b > 0), in integers: the reports' rounding. */
export function divideHalfUp(a: bigint, b: bigint): bigint {
  const negative = a < 0n;
  const abs = negative ? -a : a;
  const q = abs / b;
  const rounded = (abs - q * b) * 2n >= b ? q + 1n : q;
  return negative ? -rounded : rounded;
}

const byText = (a: string, b: string): number => a.localeCompare(b, 'en');

/**
 * The variance of each ingredient in the theoretical usage or the imported rows. Pure.
 * - theoretical (shown) = the exact 24ths rounded half up to the milli-ounce;
 * - variance (shown) = actual − theoretical shown, so the row adds up;
 * - percent = exact variance ÷ exact theoretical, in basis points, half away from zero; null
 *   when the theoretical is 0;
 * - dollars = exact variance × cost per pound ÷ 16,000 milli-ounces, half away from zero; null
 *   without a cost. When the theoretical is a whole number of milli-ounces this is exactly
 *   variance milli-ounces × cents per pound ÷ 16,000.
 * An ingredient used in theory that the import does not list has no actual and no variance:
 * it is listed after the imported rows, never counted as zero.
 */
export function usageVariance(
  exact: ReadonlyMap<string, number>,
  actuals: readonly UsageActualRow[],
  nameOf: (key: string) => string | undefined,
): { rows: UsageVarianceRow[]; totals: UsageVarianceTotals } {
  const P = BigInt(PARTS);
  const imported: (UsageVarianceRow & { exact: bigint })[] = actuals.map((actual) => {
    const key = actual.ingredientKey;
    const t = BigInt(exact.get(key) ?? 0);
    const a = BigInt(actual.actualMilliOunces);
    const v = a * P - t;
    const theoretical = Number(divideHalfUp(t, P));
    const cost = actual.costCentsPerLb;
    return {
      ingredientKey: key,
      name: nameOf(key) ?? actual.ingredientName,
      theoreticalMilliOunces: theoretical,
      actualMilliOunces: actual.actualMilliOunces,
      varianceMilliOunces: actual.actualMilliOunces - theoretical,
      varianceBps: t === 0n ? null : Number(divideHalfUp(v * 10_000n, t)),
      costCentsPerLb: cost,
      varianceCents:
        cost === null
          ? null
          : Number(divideHalfUp(v * BigInt(cost), BigInt(MILLI_OUNCES_PER_POUND) * P)),
      exact: v,
    };
  });
  imported.sort(
    (x, y) =>
      (y.varianceCents ?? 0) - (x.varianceCents ?? 0) ||
      (y.exact > x.exact ? 1 : y.exact < x.exact ? -1 : 0) ||
      byText(x.name, y.name) ||
      byText(x.ingredientKey, y.ingredientKey),
  );
  const listed = new Set(actuals.map((a) => a.ingredientKey));
  const notImported: (UsageVarianceRow & { parts: number })[] = [...exact.entries()]
    .filter(([key, parts]) => parts > 0 && !listed.has(key))
    .map(([key, parts]) => ({
      ingredientKey: key,
      name: nameOf(key) ?? key,
      theoreticalMilliOunces: Number(divideHalfUp(BigInt(parts), P)),
      actualMilliOunces: null,
      varianceMilliOunces: null,
      varianceBps: null,
      costCentsPerLb: null,
      varianceCents: null,
      parts,
    }))
    .sort(
      (x, y) =>
        y.parts - x.parts || byText(x.name, y.name) || byText(x.ingredientKey, y.ingredientKey),
    );
  const totals: UsageVarianceTotals = {
    theoreticalMilliOunces: 0,
    actualMilliOunces: 0,
    varianceMilliOunces: 0,
    varianceCents: 0,
    unfavourableCents: 0,
    favourableCents: 0,
    costed: 0,
    notCosted: 0,
    notImported: notImported.length,
  };
  for (const r of imported) {
    totals.theoreticalMilliOunces += r.theoreticalMilliOunces;
    totals.actualMilliOunces += r.actualMilliOunces ?? 0;
    totals.varianceMilliOunces += r.varianceMilliOunces ?? 0;
    if (r.varianceCents === null) {
      totals.notCosted++;
      continue;
    }
    totals.costed++;
    totals.varianceCents += r.varianceCents;
    if (r.varianceCents > 0) totals.unfavourableCents += r.varianceCents;
    else totals.favourableCents += r.varianceCents;
  }
  return {
    rows: [
      ...imported.map(({ exact: _exact, ...row }) => row),
      ...notImported.map(({ parts: _parts, ...row }) => row),
    ],
    totals,
  };
}

// ---- The store ---------------------------------------------------------------------------

export class UsageActualsError extends Error {
  override readonly name = 'UsageActualsError';
  constructor(
    readonly kind: 'UNKNOWN_INGREDIENT',
    message: string,
    readonly issues: readonly { path: string; message: string }[] = [],
  ) {
    super(message);
  }
}

export interface UsageActor {
  employeeId: string;
  deviceId?: string | undefined;
  requestId?: string | undefined;
}

const lockKey = (locationId: string, range: Range) =>
  `usage-actuals:${locationId}:${range.from}:${range.to}`;

export class UsageReportStore {
  constructor(private readonly db: Db) {}

  /** The usage report for these dates, in one read-only, repeatable-read snapshot. */
  async report(locationId: string, range: Range, generatedAt: Date): Promise<UsageReport> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute((trx) => this.read(trx, locationId, range, generatedAt));
  }

  private async read(
    trx: Trx,
    locationId: string,
    range: Range,
    generatedAt: Date,
  ): Promise<UsageReport> {
    const location = await trx
      .selectFrom('locations')
      .select(['timezone'])
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const table = await loadRecipeTable(trx, locationId);
    const tally = new UsageTally();
    const menus = new Map<string, { ctx: UsageContext; version: number }>();
    const menuOf = async (id: string) => {
      const hit = menus.get(id);
      if (hit !== undefined) return hit;
      const row = await trx
        .selectFrom('menu_versions')
        .select(['document', 'version'])
        .where('id', '=', id)
        .executeTakeFirstOrThrow();
      const doc = MenuDocumentSchema.parse(row.document);
      const menu = {
        ctx: usageContext(
          { items: doc.items, modifiers: doc.modifiers, modifierGroups: doc.modifierGroups },
          table,
        ),
        version: row.version,
      };
      menus.set(id, menu);
      return menu;
    };

    // Counted as the sales reports count: business date in range, not a draft, not cancelled;
    // each order as last saved (its newest revision), on the menu version it was priced on.
    // One business day at a time, so a year never holds every order at once.
    for (const date of businessDates(range.from, range.to)) {
      const found = (
        await sql<{ menuVersionId: string; snapshot: unknown }>`
          SELECT o.menu_version_id AS "menuVersionId", r.snapshot
          FROM orders o
          CROSS JOIN LATERAL (
            SELECT snapshot FROM order_revisions
            WHERE order_id = o.id ORDER BY revision DESC LIMIT 1
          ) r
          WHERE o.location_id = ${locationId}
            AND o.business_date = ${date}::date
            AND o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED')
          ORDER BY o.id`.execute(trx)
      ).rows;
      for (const row of found) {
        const snapshot = OrderSnapshotSchema.parse(row.snapshot);
        if (!snapshot.quote.ok) continue; // A sent order is always priced; defensive.
        const menu = await menuOf(row.menuVersionId);
        tally.addOrder(snapshot.cart, snapshot.quote.lines, menu.ctx, menu.version);
      }
    }

    // Names from the newest published menu too, so a renamed topping reads as it does today.
    const latest = await trx
      .selectFrom('menu_versions')
      .select(['document', 'version'])
      .where('location_id', '=', locationId)
      .orderBy('version', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (latest !== undefined) {
      const doc = MenuDocumentSchema.parse(latest.document);
      for (const m of doc.modifiers) tally.name(m.id, m.name, latest.version);
    }

    const keys = await trx
      .selectFrom('recipe_portions')
      .select('ingredient_key')
      .distinct()
      .where('location_id', '=', locationId)
      .execute();
    const known = keys
      .map((k) => ({ ingredientKey: k.ingredient_key, name: tally.nameOf(k.ingredient_key) }))
      .sort((a, b) => byText(a.name, b.name) || byText(a.ingredientKey, b.ingredientKey));

    const saved = await trx
      .selectFrom('audit_logs')
      .select((eb) => eb.fn.max<Date | null>('occurred_at').as('at'))
      .where('location_id', '=', locationId)
      .where('action', '=', 'RECIPE_AMOUNTS_SAVED')
      .executeTakeFirst();
    const at = saved?.at ?? null;
    const lastSavedAt = at === null ? null : new Date(at);

    const actuals = await readActuals(trx, locationId, range);
    const knownNames = new Map(known.map((k) => [k.ingredientKey, k.name]));
    const variance =
      actuals === null
        ? null
        : {
            batchId: actuals.batchId,
            source: actuals.source,
            importedAt: actuals.importedAt,
            importedBy: actuals.importedBy,
            ...usageVariance(
              tally.exact(),
              actuals.rows,
              (key) =>
                knownNames.get(key) ?? (tally.exact().has(key) ? tally.nameOf(key) : undefined),
            ),
          };

    return UsageReportSchema.parse({
      from: range.from,
      to: range.to,
      timeZone: location.timezone,
      generatedAt: generatedAt.toISOString(),
      weights: { basis: 'CURRENT', lastSavedAt: lastSavedAt?.toISOString() ?? null },
      usage: tally.usage(),
      known,
      coverage: tally.coverage(),
      variance,
    });
  }

  /** The rows brought in for exactly this period, or null. */
  actuals(locationId: string, range: Range): Promise<UsageActuals | null> {
    return readActuals(this.db, locationId, range);
  }

  /**
   * Replaces the period's rows with these, in one transaction under a per-period lock, with
   * one audit entry. Every key must be an ingredient in the shop's recipes.
   */
  saveActuals(
    locationId: string,
    range: Range,
    body: SaveUsageActualsRequest,
    actor: UsageActor,
    deps: { clock: Clock; idGen: IdGen },
  ): Promise<UsageActuals> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(locationId, range)}, 0))`.execute(
        trx,
      );
      const stored = new Set(
        (
          await trx
            .selectFrom('recipe_portions')
            .select('ingredient_key')
            .distinct()
            .where('location_id', '=', locationId)
            .execute()
        ).map((r) => r.ingredient_key),
      );
      const issues = body.rows.flatMap((row, index) =>
        stored.has(row.ingredientKey)
          ? []
          : [
              {
                path: `rows.${String(index)}.ingredientKey`,
                message: `Row ${String(index + 1)}: "${row.ingredientName}" is not an ingredient in the shop's recipes.`,
              },
            ],
      );
      if (issues.length > 0)
        throw new UsageActualsError(
          'UNKNOWN_INGREDIENT',
          'Some rows are not ingredients in the shop’s recipes',
          issues,
        );
      const before = await trx
        .deleteFrom('usage_actuals')
        .where('location_id', '=', locationId)
        .where('period_from', '=', range.from)
        .where('period_to', '=', range.to)
        .returning(['batch_id'])
        .execute();
      const batchId = deps.idGen.next();
      const now = deps.clock.now();
      await trx
        .insertInto('usage_actuals')
        .values(
          body.rows.map((r) => ({
            location_id: locationId,
            period_from: range.from,
            period_to: range.to,
            ingredient_key: r.ingredientKey,
            ingredient_name: r.ingredientName,
            actual_milli_ounces: r.actualMilliOunces,
            cost_cents_per_lb: r.costCentsPerLb,
            source: body.source,
            imported_by_employee_id: actor.employeeId,
            imported_at: now,
            batch_id: batchId,
          })),
        )
        .execute();
      await trx
        .insertInto('audit_logs')
        .values({
          id: deps.idGen.next(),
          location_id: locationId,
          occurred_at: now,
          actor_employee_id: actor.employeeId,
          device_id: actor.deviceId ?? null,
          action: 'USAGE_ACTUALS_SAVED',
          target_type: 'usage_actuals',
          target_id: `${range.from}..${range.to}`,
          reason: null,
          details: JSON.stringify({
            from: range.from,
            to: range.to,
            source: body.source,
            batchId,
            rowsBefore: before.length,
            batchBefore: before[0]?.batch_id ?? null,
            rowsAfter: body.rows.length,
            costed: body.rows.filter((r) => r.costCentsPerLb !== null).length,
          }),
          request_id: actor.requestId ?? null,
        })
        .execute();
      const saved = await readActuals(trx, locationId, range);
      if (saved === null) throw new Error('Usage actuals vanished inside their own transaction');
      return saved;
    });
  }

  /** Removes the period's rows, with an audit entry when there were any. */
  deleteActuals(
    locationId: string,
    range: Range,
    actor: UsageActor,
    deps: { clock: Clock; idGen: IdGen },
  ): Promise<{ deleted: number }> {
    return this.db.transaction().execute(async (trx) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(locationId, range)}, 0))`.execute(
        trx,
      );
      const gone = await trx
        .deleteFrom('usage_actuals')
        .where('location_id', '=', locationId)
        .where('period_from', '=', range.from)
        .where('period_to', '=', range.to)
        .returning(['batch_id'])
        .execute();
      if (gone.length > 0)
        await trx
          .insertInto('audit_logs')
          .values({
            id: deps.idGen.next(),
            location_id: locationId,
            occurred_at: deps.clock.now(),
            actor_employee_id: actor.employeeId,
            device_id: actor.deviceId ?? null,
            action: 'USAGE_ACTUALS_DELETED',
            target_type: 'usage_actuals',
            target_id: `${range.from}..${range.to}`,
            reason: null,
            details: JSON.stringify({
              from: range.from,
              to: range.to,
              batchId: gone[0]?.batch_id ?? null,
              rows: gone.length,
            }),
            request_id: actor.requestId ?? null,
          })
          .execute();
      return { deleted: gone.length };
    });
  }
}

async function readActuals(
  db: Executor,
  locationId: string,
  range: Range,
): Promise<UsageActuals | null> {
  const rows = await db
    .selectFrom('usage_actuals as u')
    .leftJoin('employees as e', (j) =>
      j
        .onRef('e.id', '=', 'u.imported_by_employee_id')
        .onRef('e.location_id', '=', 'u.location_id'),
    )
    .select([
      'u.ingredient_key',
      'u.ingredient_name',
      'u.actual_milli_ounces',
      'u.cost_cents_per_lb',
      'u.source',
      'u.imported_by_employee_id',
      'u.imported_at',
      'u.batch_id',
      'e.display_name',
    ])
    .where('u.location_id', '=', locationId)
    .where('u.period_from', '=', range.from)
    .where('u.period_to', '=', range.to)
    .orderBy('u.ingredient_name')
    .orderBy('u.ingredient_key')
    .execute();
  const first = rows[0];
  if (first === undefined) return null;
  return {
    from: range.from,
    to: range.to,
    batchId: first.batch_id,
    source: first.source,
    importedAt: new Date(first.imported_at).toISOString(),
    importedBy: { employeeId: first.imported_by_employee_id, name: first.display_name ?? null },
    rows: rows.map((r) => ({
      ingredientKey: r.ingredient_key,
      ingredientName: r.ingredient_name,
      actualMilliOunces: r.actual_milli_ounces,
      costCentsPerLb: r.cost_cents_per_lb,
    })),
  };
}
