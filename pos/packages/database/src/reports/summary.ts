import { sql, type Transaction } from 'kysely';
import {
  MenuDocumentSchema,
  OrderSnapshotSchema,
  SummaryReportSchema,
  type Cart,
  type CartModifier,
  type Channel,
  type FulfillmentType,
  type MenuDocument,
  type Portion,
  type PricedLine,
  type SalesTotals,
  type SummaryChange,
  type SummaryChannelRow,
  type SummaryFigures,
  type SummaryGroupRow,
  type SummaryIngredientRow,
  type SummaryItemRow,
  type SummaryOrderTypeRow,
  type SummaryReport,
  type SummarySpecialtyRow,
} from '@cassidys/contracts';
import type { Db } from '../db';
import type { Database } from '../schema';
import { businessDates } from './dates';
import { SalesReportStore } from './sales';

type Trx = Transaction<Database>;
type MenuParts = Pick<MenuDocument, 'items' | 'modifiers' | 'modifierGroups' | 'categories'>;
interface Range {
  from: string;
  to: string;
}

const DAY_MS = 86_400_000;
/** Always listed, in this order when their sales are equal (the owner's four channels). */
const CHANNELS: readonly Channel[] = ['COUNTER', 'PHONE', 'AI_PHONE', 'WEB'];
/** Always listed (the shop's three order types). */
const ORDER_TYPES: readonly FulfillmentType[] = ['PICKUP', 'DELIVERY', 'DINE_IN'];

/** Portion weights in twelfths, as the trend report and the ProfitPlus export count them. */
const TWELFTHS: Record<Portion, number> = {
  WHOLE: 12,
  LEFT: 6,
  RIGHT: 6,
  Q1: 3,
  Q2: 3,
  Q3: 3,
  Q4: 3,
  T1: 4,
  T2: 4,
  T3: 4,
};

/**
 * Wave 16 business summary: the day's sales against the same number of days before, by
 * channel and order type, by menu group, by pizza, by topping and by item. Strictly read
 * only, in one repeatable-read snapshot so its parts agree.
 *
 * It does not count anything a second way: the totals, the product mix and the channel
 * rows are the sales report's own (`SalesReportStore`, run inside the same snapshot), and
 * the menu groups and toppings follow the trend report (the menu version each order was
 * priced on, a specialty's recipe expanded and weighted in twelfths). Only the pizza and
 * topping detail reads each order's newest snapshot, one business day at a time.
 */
export class SummaryReportStore {
  constructor(private readonly db: Db) {}

  async report(locationId: string, range: Range, generatedAt: Date): Promise<SummaryReport> {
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
  ): Promise<SummaryReport> {
    const length = businessDates(range.from, range.to).length;
    const previousRange = { from: addDays(range.from, -length), to: addDays(range.from, -1) };
    const salesStore = new SalesReportStore(trx);
    const sales = await salesStore.report(locationId, range, generatedAt);
    const before = (await salesStore.report(locationId, previousRange, generatedAt)).totals;
    const extras = await this.extras(trx, locationId, range);
    const extrasBefore = await this.extras(trx, locationId, previousRange);

    const totals = sales.totals;
    const figures = summaryFigures(totals, extras, before, extrasBefore);

    // Channels and order types from the sales report's channel × order type rows.
    const channelAcc = new Map<string, { orders: number; net: number }>(
      CHANNELS.map((c) => [c, { orders: 0, net: 0 }]),
    );
    const typeAcc = new Map<string, { orders: number; net: number }>(
      ORDER_TYPES.map((t) => [t, { orders: 0, net: 0 }]),
    );
    for (const row of sales.channels) {
      for (const [acc, key] of [
        [channelAcc, row.channel],
        [typeAcc, row.fulfillmentType],
      ] as const) {
        const seen = acc.get(key) ?? { orders: 0, net: 0 };
        seen.orders += row.orders;
        seen.net += row.netCents;
        acc.set(key, seen);
      }
    }
    const rank = (order: readonly string[]) => (a: [string, unknown], b: [string, unknown]) => {
      const ia = order.indexOf(a[0]);
      const ib = order.indexOf(b[0]);
      return (ia === -1 ? order.length : ia) - (ib === -1 ? order.length : ib);
    };
    const ordersRow = (v: { orders: number; net: number }) => ({
      orders: v.orders,
      netCents: v.net,
      shareBps: share(v.net, totals.netCents),
      averageCents: v.orders === 0 ? 0 : roundHalfUp(v.net, v.orders),
    });
    const channels: SummaryChannelRow[] = [...channelAcc.entries()]
      .sort(rank(CHANNELS))
      .map(([channel, v]) => ({ channel: channel as Channel, ...ordersRow(v) }))
      .sort((a, b) => b.netCents - a.netCents);
    const orderTypes: SummaryOrderTypeRow[] = [...typeAcc.entries()]
      .sort(rank(ORDER_TYPES))
      .map(([type, v]) => ({ fulfillmentType: type as FulfillmentType, ...ordersRow(v) }))
      .sort((a, b) => b.netCents - a.netCents);

    // Items: the product mix with the share of units it lacks.
    const allUnits = sales.productMix.reduce((s, p) => s + p.quantity, 0);
    const items: SummaryItemRow[] = sales.productMix.map((p) => ({
      ...p,
      unitShareBps: share(p.quantity, allUnits),
    }));

    const menus = new MenuCache(trx);
    const groups = await this.groups(trx, menus, locationId, range, totals.netCents, allUnits);

    // Pizzas and toppings need each order's cart (a split pizza's sections, what was taken
    // off): the newest revision's snapshot, as the trend report reads it.
    const pizzas = new PizzaTally();
    const toppings = new IngredientTally();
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
        const menu = await menus.get(row.menuVersionId);
        pizzas.addOrder(snapshot.cart, snapshot.quote.lines, menu.doc, menu.version);
        toppings.addOrder(snapshot.cart, snapshot.quote.lines, menu.doc, menu.version);
      }
    }

    return SummaryReportSchema.parse({
      from: range.from,
      to: range.to,
      timeZone: sales.timeZone,
      generatedAt: generatedAt.toISOString(),
      previous: previousRange,
      hadPreviousSales: before.orders > 0,
      totals,
      figures,
      channels,
      orderTypes,
      groups,
      specialties: pizzas.rows(),
      ingredients: toppings.rows(),
      items,
    });
  }

  /** Items sold (line quantities) and delivery fees charged, over the counted orders. */
  private async extras(
    trx: Trx,
    locationId: string,
    range: Range,
  ): Promise<{ items: number; deliveryFeeCents: number }> {
    const counted = sql`
      SELECT o.id FROM orders o
      WHERE o.location_id = ${locationId}
        AND o.business_date BETWEEN ${range.from}::date AND ${range.to}::date
        AND o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED')`;
    const [row] = (
      await sql<{ items: string | null; fees: string | null }>`
        WITH c AS (${counted})
        SELECT
          (SELECT sum(l.quantity) FROM c JOIN order_lines l ON l.order_id = c.id) AS items,
          (SELECT sum((f->>'cents')::bigint)
             FROM c
             CROSS JOIN LATERAL (
               SELECT snapshot FROM order_revisions
               WHERE order_id = c.id ORDER BY revision DESC LIMIT 1
             ) r
             CROSS JOIN LATERAL jsonb_array_elements(r.snapshot->'quote'->'fees') f
             WHERE f->>'kind' = 'DELIVERY') AS fees`.execute(trx)
    ).rows;
    return { items: n(row?.items), deliveryFeeCents: n(row?.fees) };
  }

  /** Units and net by menu category, found as the trend report finds them. */
  private async groups(
    trx: Trx,
    menus: MenuCache,
    locationId: string,
    range: Range,
    netCents: number,
    units: number,
  ): Promise<SummaryGroupRow[]> {
    const lineGroups = (
      await sql<{ menuVersionId: string; itemId: string; quantity: string; net: string }>`
        SELECT o.menu_version_id AS "menuVersionId", l.menu_item_id AS "itemId",
               sum(l.quantity) AS quantity, sum(l.extended_cents - l.discount_cents) AS net
        FROM orders o JOIN order_lines l ON l.order_id = o.id
        WHERE o.location_id = ${locationId}
          AND o.business_date BETWEEN ${range.from}::date AND ${range.to}::date
          AND o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED')
        GROUP BY 1, 2`.execute(trx)
    ).rows;
    const acc = new Map<
      string,
      { categoryId: string | null; name: string; version: number; units: number; net: number }
    >();
    for (const g of lineGroups) {
      const menu = await menus.get(g.menuVersionId);
      const item = menu.doc.items.find((i) => i.id === g.itemId);
      const category =
        item === undefined ? undefined : menu.doc.categories.find((c) => c.id === item.categoryId);
      const key = category?.id ?? '';
      const seen = acc.get(key);
      if (seen === undefined) {
        acc.set(key, {
          categoryId: category?.id ?? null,
          name: category?.name ?? 'Other',
          version: menu.version,
          units: n(g.quantity),
          net: n(g.net),
        });
        continue;
      }
      seen.units += n(g.quantity);
      seen.net += n(g.net);
      // The name from the newest menu, so a renamed group shows its current name.
      if (category !== undefined && menu.version > seen.version) {
        seen.name = category.name;
        seen.version = menu.version;
      }
    }
    return [...acc.values()]
      .map((g) => ({
        categoryId: g.categoryId,
        name: g.name,
        units: g.units,
        unitShareBps: share(g.units, units),
        netCents: g.net,
        shareBps: share(g.net, netCents),
      }))
      .sort((a, b) => b.netCents - a.netCents || b.units - a.units || a.name.localeCompare(b.name));
  }
}

/** The day's figures against the dates before. */
function summaryFigures(
  now: SalesTotals,
  nowExtras: { items: number; deliveryFeeCents: number },
  before: SalesTotals,
  beforeExtras: { items: number; deliveryFeeCents: number },
): SummaryFigures {
  const average = (t: SalesTotals) => (t.orders === 0 ? 0 : roundHalfUp(t.netCents, t.orders));
  const perOrder = (items: number, t: SalesTotals) =>
    t.orders === 0 ? 0 : roundHalfUp(items * 100, t.orders);
  return {
    netCents: compareFigure(now.netCents, before.netCents),
    grossCents: compareFigure(now.grossCents, before.grossCents),
    discountCents: compareFigure(now.discountCents, before.discountCents),
    taxCents: compareFigure(now.taxCents, before.taxCents),
    deliveryFeeCents: compareFigure(nowExtras.deliveryFeeCents, beforeExtras.deliveryFeeCents),
    orders: compareFigure(now.orders, before.orders),
    averageTicketCents: compareFigure(average(now), average(before)),
    itemsPerOrderHundredths: compareFigure(
      perOrder(nowExtras.items, now),
      perOrder(beforeExtras.items, before),
    ),
  };
}

/**
 * A figure against the one before: the change, and the change as a share of the figure
 * before in basis points (rounded half away from zero), or null when there was nothing
 * before to compare with. The one comparison every report section uses.
 */
export function compareFigure(now: number, before: number): SummaryChange {
  return {
    now,
    before,
    change: now - before,
    changeBps: before === 0 ? null : roundHalfUp((now - before) * 10_000, Math.abs(before)),
  };
}

/**
 * Shares `amount` (integer cents) out by `weights`, to the cent: each part's exact share
 * rounded down, then the leftover cents one each to the parts with the largest remainder
 * (the first of equal ones). A negative amount is shared as its size, then negated.
 */
export function splitByWeights(amount: number, weights: readonly number[]): number[] {
  const total = weights.reduce((s, w) => s + w, 0);
  if (total <= 0) return weights.map(() => 0);
  const size = Math.abs(amount);
  const parts = weights.map((w, index) => {
    const exact = size * w;
    return { index, floor: Math.floor(exact / total), remainder: exact % total };
  });
  let left = size - parts.reduce((s, p) => s + p.floor, 0);
  for (const p of [...parts].sort((a, b) => b.remainder - a.remainder || a.index - b.index)) {
    if (left === 0) break;
    p.floor += 1;
    left -= 1;
  }
  return parts.map((p) => (amount < 0 ? -p.floor : p.floor));
}

/**
 * Pizzas by the pizza each section is (a specialty or build your own): a whole pizza is 12
 * twelfths of its own item; a split pizza gives each section its portion of the line's
 * quantity and the same share of its net. Pizza lines are the menu's PIZZA items.
 */
class PizzaTally {
  private readonly acc = new Map<
    string,
    {
      name: string;
      version: number;
      specialty: boolean;
      twelfths: number;
      net: number;
      sizes: Map<string, { twelfths: number; net: number }>;
    }
  >();

  addOrder(
    cart: Cart,
    lines: readonly PricedLine[],
    menu: Pick<MenuDocument, 'items'>,
    version: number,
  ): void {
    const items = new Map(menu.items.map((i) => [i.id, i]));
    const cartLines = new Map(cart.lines.map((l, i) => [l.lineId ?? `#${String(i)}`, l]));
    lines.forEach((line, index) => {
      if (items.get(line.itemId)?.kind !== 'PIZZA') return;
      const cartLine = cartLines.get(line.lineId) ?? cart.lines[index];
      const scopes =
        cartLine?.sections === undefined
          ? [{ itemId: line.itemId, twelfths: TWELFTHS.WHOLE }]
          : cartLine.sections.parts.map((p) => ({
              itemId: p.itemId,
              twelfths: TWELFTHS[p.portion],
            }));
      const nets = splitByWeights(
        line.extendedCents - line.discountCents,
        scopes.map((s) => s.twelfths),
      );
      scopes.forEach((scope, i) => {
        const item = items.get(scope.itemId);
        const twelfths = scope.twelfths * line.quantity;
        const net = nets[i] ?? 0;
        let seen = this.acc.get(scope.itemId);
        if (seen === undefined) {
          seen = {
            name: item?.name ?? (scopes.length === 1 ? line.itemName : scope.itemId),
            version,
            specialty: (item?.recipe?.includedModifierIds.length ?? 0) > 0,
            twelfths: 0,
            net: 0,
            sizes: new Map(),
          };
          this.acc.set(scope.itemId, seen);
        } else if (item !== undefined && version > seen.version) {
          seen.name = item.name;
          seen.specialty = (item.recipe?.includedModifierIds.length ?? 0) > 0;
          seen.version = version;
        }
        seen.twelfths += twelfths;
        seen.net += net;
        const size = seen.sizes.get(line.variantName) ?? { twelfths: 0, net: 0 };
        size.twelfths += twelfths;
        size.net += net;
        seen.sizes.set(line.variantName, size);
      });
    });
  }

  rows(): SummarySpecialtyRow[] {
    const all = [...this.acc.values()];
    const twelfths = all.reduce((s, p) => s + p.twelfths, 0);
    const net = all.reduce((s, p) => s + p.net, 0);
    return [...this.acc.entries()]
      .map(([itemId, p]) => ({
        itemId,
        name: p.name,
        specialty: p.specialty,
        unitsTwelfths: p.twelfths,
        unitShareBps: share(p.twelfths, twelfths),
        netCents: p.net,
        shareBps: share(p.net, net),
        sizes: [...p.sizes.entries()]
          .map(([name, s]) => ({ name, unitsTwelfths: s.twelfths, netCents: s.net }))
          .sort(
            (a, b) =>
              b.unitsTwelfths - a.unitsTwelfths ||
              b.netCents - a.netCents ||
              a.name.localeCompare(b.name),
          ),
      }))
      .sort(
        (a, b) =>
          b.netCents - a.netCents ||
          b.unitsTwelfths - a.unitsTwelfths ||
          a.name.localeCompare(b.name),
      );
  }
}

/**
 * Every topping on pizza lines, in twelfths, counted exactly as the trend report's
 * `ToppingTally` counts them (a test holds the two together), with the parts it does not
 * keep apart: a topping is a modifier in a `portionable` group of the menu version the
 * order was priced on.
 * - a priced component that names a topping (added, swapped in, extra, light, double), at
 *   its portion, times the quantity, is "added"; extra or double and light are noted too;
 * - a specialty's recipe topping, at the pizza's or the section's share, less any part taken
 *   off or swapped out and any part already counted as a component, is "recipe";
 * - a removal component ("No onion") is "removed", at its portion, and nothing else.
 */
class IngredientTally {
  private readonly acc = new Map<
    string,
    {
      name: string;
      version: number;
      recipe: number;
      added: number;
      extra: number;
      light: number;
      removed: number;
    }
  >();

  addOrder(
    cart: Cart,
    lines: readonly PricedLine[],
    menu: Pick<MenuDocument, 'items' | 'modifiers' | 'modifierGroups'>,
    version: number,
  ): void {
    const items = new Map(menu.items.map((i) => [i.id, i]));
    const toppingIds = new Set(
      menu.modifierGroups.filter((g) => g.portionable).flatMap((g) => g.modifierIds),
    );
    const cartLines = new Map(cart.lines.map((l, i) => [l.lineId ?? `#${String(i)}`, l]));
    const name = (id: string, fallback: string) =>
      menu.modifiers.find((m) => m.id === id)?.name ?? fallback;
    lines.forEach((line, index) => {
      if (items.get(line.itemId)?.kind !== 'PIZZA') return;
      const cartLine = cartLines.get(line.lineId) ?? cart.lines[index];
      const named = line.components.filter(
        (c): c is typeof c & { modifierId: string } =>
          c.modifierId !== undefined && toppingIds.has(c.modifierId),
      );
      const counted = named.filter((c) => c.action !== 'REMOVE');
      for (const c of named) {
        const twelfths = TWELFTHS[c.portion ?? 'WHOLE'] * line.quantity;
        const row = this.row(c.modifierId, name(c.modifierId, c.label), version);
        if (c.action === 'REMOVE') {
          row.removed += twelfths;
          continue;
        }
        row.added += twelfths;
        if (c.action === 'EXTRA' || c.action === 'DOUBLE') row.extra += twelfths;
        if (c.action === 'LIGHT') row.light += twelfths;
      }
      if (cartLine === undefined) return;
      const scopes =
        cartLine.sections === undefined
          ? [{ itemId: line.itemId, portion: 'WHOLE' as Portion, own: cartLine.modifiers }]
          : cartLine.sections.parts.map((p) => ({
              itemId: p.itemId,
              portion: p.portion,
              own: p.modifiers,
            }));
      for (const scope of scopes) {
        const recipe = items.get(scope.itemId)?.recipe?.includedModifierIds ?? [];
        const share = TWELFTHS[scope.portion];
        for (const id of recipe) {
          if (!toppingIds.has(id)) continue; // A recipe's sauce is not a topping.
          const off = (m: CartModifier) =>
            (m.action === 'REMOVE' && m.modifierId === id) ||
            (m.action === 'SUBSTITUTE' && m.replacesModifierId === id);
          let left = share;
          if (scope.portion === 'WHOLE') {
            for (const m of scope.own) if (off(m)) left -= TWELFTHS[m.portion];
            for (const c of counted)
              if (c.modifierId === id) left -= TWELFTHS[c.portion ?? 'WHOLE'];
          } else {
            // Inside a section every choice is that section's; a whole-pizza removal, or one
            // on this section's portion, takes it off this section too.
            const whole = cartLine.modifiers.some(
              (m) => off(m) && (m.portion === 'WHOLE' || m.portion === scope.portion),
            );
            if (whole || scope.own.some(off)) left = 0;
            for (const c of counted)
              if (c.modifierId === id && c.portion === scope.portion)
                left -= TWELFTHS[scope.portion];
          }
          if (left > 0) this.row(id, name(id, id), version).recipe += left * line.quantity;
        }
      }
    });
  }

  rows(): SummaryIngredientRow[] {
    return [...this.acc.entries()]
      .map(([modifierId, r]) => ({
        modifierId,
        name: r.name,
        timesTwelfths: r.recipe + r.added,
        recipeTwelfths: r.recipe,
        addedTwelfths: r.added,
        extraTwelfths: r.extra,
        lightTwelfths: r.light,
        removedTwelfths: r.removed,
      }))
      .sort((a, b) => b.timesTwelfths - a.timesTwelfths || a.name.localeCompare(b.name));
  }

  private row(id: string, name: string, version: number) {
    let seen = this.acc.get(id);
    if (seen === undefined) {
      seen = { name, version, recipe: 0, added: 0, extra: 0, light: 0, removed: 0 };
      this.acc.set(id, seen);
    } else if (version > seen.version) {
      seen.name = name;
      seen.version = version;
    }
    return seen;
  }
}

/** Menu versions by id, parsed once per report. */
class MenuCache {
  private readonly seen = new Map<string, { doc: MenuParts; version: number }>();
  constructor(private readonly trx: Trx) {}

  async get(id: string): Promise<{ doc: MenuParts; version: number }> {
    const hit = this.seen.get(id);
    if (hit !== undefined) return hit;
    const row = await this.trx
      .selectFrom('menu_versions')
      .select(['document', 'version'])
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const doc = MenuDocumentSchema.parse(row.document);
    const menu = {
      doc: {
        items: doc.items,
        modifiers: doc.modifiers,
        modifierGroups: doc.modifierGroups,
        categories: doc.categories,
      },
      version: row.version,
    };
    this.seen.set(id, menu);
    return menu;
  }
}

function share(part: number, whole: number): number {
  return whole === 0 ? 0 : roundHalfUp(part * 10_000, whole);
}

function n(v: string | number | null | undefined): number {
  return Number(v ?? 0);
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** a / b rounded half away from zero, in integers (b > 0), as the sales report rounds. */
function roundHalfUp(a: number, b: number): number {
  const q = Math.floor(Math.abs(a) / b);
  const r = Math.abs(a) - q * b;
  const rounded = 2 * r >= b ? q + 1 : q;
  return a < 0 ? -rounded : rounded;
}
