import { sql, type Transaction } from 'kysely';
import {
  MenuDocumentSchema,
  OrderSnapshotSchema,
  TrendReportSchema,
  type Cart,
  type CartModifier,
  type MenuDocument,
  type Portion,
  type PricedLine,
  type TrendCategory,
  type TrendDay,
  type TrendReport,
  type TrendSize,
  type TrendTopping,
  type TrendTotals,
} from '@cassidys/contracts';
import type { Db } from '../db';
import type { Database } from '../schema';
import { businessDates } from './dates';

type Trx = Transaction<Database>;
type MenuNames = Pick<MenuDocument, 'items' | 'modifiers' | 'modifierGroups' | 'categories'>;

/** How many toppings the report lists. */
const TOP_TOPPINGS = 20;
const DAY_MS = 86_400_000;

/**
 * Wave 10 trend report: day-by-day sales against the same number of days just before, sales
 * by menu category and pizza size, the most ordered pizza toppings, and orders by weekday
 * and hour. Strictly read-only, in one repeatable-read snapshot so its parts agree.
 *
 * Counted exactly as `SalesReportStore` counts (business date in range, not a draft, not
 * cancelled); a line's net is its total minus its share of discounts, as in the product
 * mix, so the categories add up to the net sales. An order line carries no category of its
 * own: it comes from the menu version the order was priced on (`orders.menu_version_id`).
 */
export class TrendReportStore {
  constructor(private readonly db: Db) {}

  async report(
    locationId: string,
    range: { from: string; to: string },
    generatedAt: Date,
  ): Promise<TrendReport> {
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute((trx) => this.read(trx, locationId, range, generatedAt));
  }

  private async read(
    trx: Trx,
    locationId: string,
    range: { from: string; to: string },
    generatedAt: Date,
  ): Promise<TrendReport> {
    const { timezone: timeZone } = await trx
      .selectFrom('locations')
      .select('timezone')
      .where('id', '=', locationId)
      .executeTakeFirstOrThrow();
    const length = businessDates(range.from, range.to).length;
    const previousRange = { from: addDays(range.from, -length), to: addDays(range.from, -1) };

    // Per business date over both ranges at once.
    const byDate = new Map(
      (
        await sql<{ date: string; orders: string; gross: string; discount: string }>`
          SELECT o.business_date::text AS date, count(*) AS orders,
                 sum(o.subtotal_cents) AS gross, sum(o.discount_cents) AS discount
          FROM orders o
          WHERE o.location_id = ${locationId}
            AND o.business_date BETWEEN ${previousRange.from}::date AND ${range.to}::date
            AND o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED')
          GROUP BY o.business_date`.execute(trx)
      ).rows.map((r) => [r.date, r]),
    );
    const rangeOf = (r: { from: string; to: string }) => {
      const totals: TrendTotals = { orders: 0, grossCents: 0, discountCents: 0, netCents: 0 };
      const days: TrendDay[] = businessDates(r.from, r.to).map((date) => {
        const row = byDate.get(date);
        const orders = n(row?.orders);
        const gross = n(row?.gross);
        const discount = n(row?.discount);
        totals.orders += orders;
        totals.grossCents += gross;
        totals.discountCents += discount;
        totals.netCents += gross - discount;
        return { date, orders, netCents: gross - discount };
      });
      return { from: r.from, to: r.to, totals, days };
    };
    const current = rangeOf(range);
    const previous = rangeOf(previousRange);

    const counted = sql`
      SELECT o.id, o.menu_version_id, o.subtotal_cents, o.discount_cents
      FROM orders o
      WHERE o.location_id = ${locationId}
        AND o.business_date BETWEEN ${range.from}::date AND ${range.to}::date
        AND o.fulfillment_status NOT IN ('DRAFT', 'CANCELLED')`;

    const menus = new MenuCache(trx);

    // Categories and sizes, from the same order lines as the product mix.
    const lineGroups = (
      await sql<{
        menuVersionId: string;
        itemId: string;
        variantName: string;
        quantity: string;
        net: string;
      }>`
        WITH c AS (${counted})
        SELECT c.menu_version_id AS "menuVersionId", l.menu_item_id AS "itemId",
               l.variant_name AS "variantName", sum(l.quantity) AS quantity,
               sum(l.extended_cents - l.discount_cents) AS net
        FROM c JOIN order_lines l ON l.order_id = c.id
        GROUP BY 1, 2, 3`.execute(trx)
    ).rows;
    const categoryAcc = new Map<
      string,
      { categoryId: string | null; name: string; version: number; quantity: number; net: number }
    >();
    const sizeAcc = new Map<string, { quantity: number; net: number }>();
    let pizzaNet = 0;
    for (const g of lineGroups) {
      const menu = await menus.get(g.menuVersionId);
      const item = menu.doc.items.find((i) => i.id === g.itemId);
      const category =
        item === undefined ? undefined : menu.doc.categories.find((c) => c.id === item.categoryId);
      const key = category?.id ?? '';
      const seen = categoryAcc.get(key);
      const quantity = n(g.quantity);
      const net = n(g.net);
      if (seen === undefined)
        categoryAcc.set(key, {
          categoryId: category?.id ?? null,
          name: category?.name ?? 'Other',
          version: menu.version,
          quantity,
          net,
        });
      else {
        seen.quantity += quantity;
        seen.net += net;
        // The name from the newest menu, so a renamed category shows its current name.
        if (category !== undefined && menu.version > seen.version) {
          seen.name = category.name;
          seen.version = menu.version;
        }
      }
      if (item?.kind === 'PIZZA') {
        const size = sizeAcc.get(g.variantName) ?? { quantity: 0, net: 0 };
        size.quantity += quantity;
        size.net += net;
        sizeAcc.set(g.variantName, size);
        pizzaNet += net;
      }
    }
    const share = (part: number, whole: number) =>
      whole === 0 ? 0 : roundHalfUp(part * 10_000, whole);
    const categories: TrendCategory[] = [...categoryAcc.values()]
      .map((c) => ({
        categoryId: c.categoryId,
        name: c.name,
        quantity: c.quantity,
        netCents: c.net,
        shareBps: share(c.net, current.totals.netCents),
      }))
      .sort((a, b) => b.netCents - a.netCents || a.name.localeCompare(b.name));
    const sizes: TrendSize[] = [...sizeAcc.entries()]
      .map(([name, s]) => ({
        name,
        quantity: s.quantity,
        netCents: s.net,
        shareBps: share(s.net, pizzaNet),
      }))
      .sort((a, b) => b.netCents - a.netCents || a.name.localeCompare(b.name));

    // Toppings need each order's cart (a split pizza's sections and what was taken off) and
    // its priced lines: the newest revision's snapshot, as the ProfitPlus export reads it.
    // One business day at a time, so a long range never holds every order at once.
    const tally = new ToppingTally();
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
        tally.addOrder(snapshot.cart, snapshot.quote.lines, menu.doc, menu.version);
      }
    }

    // Busy times: the hour found exactly as the sales report's hourly section finds it.
    const busy = (
      await sql<{ weekday: number; hour: number; orders: string; net: string }>`
        WITH c AS (${counted}),
        sent AS (
          SELECT e.order_id, min(e.occurred_at) AS at
          FROM order_events e JOIN c ON c.id = e.order_id
          WHERE e.type = 'OrderSubmitted'
          GROUP BY e.order_id
        )
        SELECT extract(dow FROM sent.at AT TIME ZONE ${timeZone})::int AS weekday,
               extract(hour FROM sent.at AT TIME ZONE ${timeZone})::int AS hour,
               count(*) AS orders,
               sum(c.subtotal_cents - c.discount_cents) AS net
        FROM c JOIN sent ON sent.order_id = c.id
        GROUP BY 1, 2
        ORDER BY 1, 2`.execute(trx)
    ).rows.map((r) => ({
      weekday: r.weekday,
      hour: r.hour,
      orders: n(r.orders),
      netCents: n(r.net),
    }));

    return TrendReportSchema.parse({
      from: range.from,
      to: range.to,
      timeZone,
      generatedAt: generatedAt.toISOString(),
      totals: current.totals,
      days: current.days,
      previous,
      categories,
      sizes,
      toppings: tally.top(TOP_TOPPINGS),
      busy,
    });
  }
}

/** Portion weights in twelfths, as the ProfitPlus export counts them (thirds are exact). */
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
 * Adds up the toppings on pizza lines, portion-weighted in twelfths. A topping is a
 * modifier in a topping group, one the menu marks `portionable` (the groups the POS pizza
 * builder lists as toppings), in the menu version the order was priced on; crust, sauce,
 * cheese amount and other single-choice groups, their defaults included, are left out, as
 * is a modifier whose group cannot be found. Counted:
 * - every priced component that names a topping (added, extra, light, swapped in), at its
 *   portion, times the quantity, with what it charged; a removal ("No onions") is not;
 * - a specialty's recipe toppings, at the pizza's or the section's share, less any part
 *   taken off or swapped out, and less any part already counted as a component (extra
 *   pepperoni on a Combination is one pepperoni, not two).
 */
export class ToppingTally {
  private readonly rows = new Map<
    string,
    { name: string; version: number; twelfths: number; recipe: number; charged: number }
  >();

  addOrder(
    cart: Cart,
    lines: readonly PricedLine[],
    menu: Pick<MenuDocument, 'items' | 'modifiers' | 'modifierGroups'>,
    version = 0,
  ): void {
    const items = new Map(menu.items.map((i) => [i.id, i]));
    const toppingIds = new Set(
      menu.modifierGroups.filter((g) => g.portionable).flatMap((g) => g.modifierIds),
    );
    const cartLines = new Map(cart.lines.map((l, i) => [l.lineId ?? `#${String(i)}`, l]));
    lines.forEach((line, index) => {
      if (items.get(line.itemId)?.kind !== 'PIZZA') return;
      const cartLine = cartLines.get(line.lineId) ?? cart.lines[index];
      const name = (id: string, fallback: string) =>
        menu.modifiers.find((m) => m.id === id)?.name ?? fallback;
      const counted = line.components.filter(
        (c): c is typeof c & { modifierId: string } =>
          c.modifierId !== undefined && c.action !== 'REMOVE' && toppingIds.has(c.modifierId),
      );
      for (const c of counted) {
        this.add(
          c.modifierId,
          name(c.modifierId, c.label),
          version,
          TWELFTHS[c.portion ?? 'WHOLE'] * line.quantity,
          0,
          c.cents * line.quantity,
        );
      }
      if (cartLine === undefined) return;
      // The recipe's scopes: the whole pizza, or each section with its own pizza.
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
          if (!toppingIds.has(id)) continue; // A recipe's sauce (creamy, pesto) is not a topping.
          const off = (m: CartModifier) =>
            (m.action === 'REMOVE' && m.modifierId === id) ||
            (m.action === 'SUBSTITUTE' && m.replacesModifierId === id);
          let left = share;
          if (scope.portion === 'WHOLE') {
            for (const m of scope.own) if (off(m)) left -= TWELFTHS[m.portion];
            for (const c of counted)
              if (c.modifierId === id) left -= TWELFTHS[c.portion ?? 'WHOLE'];
          } else {
            // Inside a section every choice is that section's; a whole-pizza removal, or
            // one on this section's portion, takes it off this section too.
            const whole = cartLine.modifiers.some(
              (m) => off(m) && (m.portion === 'WHOLE' || m.portion === scope.portion),
            );
            if (whole || scope.own.some(off)) left = 0;
            for (const c of counted)
              if (c.modifierId === id && c.portion === scope.portion)
                left -= TWELFTHS[scope.portion];
          }
          if (left > 0) {
            const twelfths = left * line.quantity;
            this.add(id, name(id, id), version, twelfths, twelfths, 0);
          }
        }
      }
    });
  }

  /** The `limit` most ordered, most first, in hundredths (rounded half up). */
  top(limit: number): TrendTopping[] {
    return [...this.rows.entries()]
      .sort(
        ([, a], [, b]) =>
          b.twelfths - a.twelfths || b.charged - a.charged || a.name.localeCompare(b.name),
      )
      .slice(0, limit)
      .map(([modifierId, r]) => ({
        modifierId,
        name: r.name,
        timesHundredths: roundHalfUp(r.twelfths * 100, 12),
        includedHundredths: roundHalfUp(r.recipe * 100, 12),
        chargedCents: r.charged,
      }));
  }

  private add(
    id: string,
    name: string,
    version: number,
    twelfths: number,
    recipe: number,
    charged: number,
  ): void {
    const seen = this.rows.get(id);
    if (seen === undefined) {
      this.rows.set(id, { name, version, twelfths, recipe, charged });
      return;
    }
    seen.twelfths += twelfths;
    seen.recipe += recipe;
    seen.charged += charged;
    if (version > seen.version) {
      seen.name = name;
      seen.version = version;
    }
  }
}

/** Menu versions by id, parsed once per report. */
class MenuCache {
  private readonly seen = new Map<string, { doc: MenuNames; version: number }>();
  constructor(private readonly trx: Trx) {}

  async get(id: string): Promise<{ doc: MenuNames; version: number }> {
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
