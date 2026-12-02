import type {
  Cart,
  CartModifier,
  MenuDocument,
  Portion,
  PricedLine,
  SummaryChoiceRow,
  SummaryIngredientRow,
  TrendTopping,
} from '@cassidys/contracts';
import { GroupSizeBreakdown, groupOf, groupSizeOf, hasPanCrust } from './group-sizes';

/** The menu a tally reads: categories only for the group and size breakdown (RPT-S2). */
type TallyMenu = Pick<MenuDocument, 'items' | 'modifiers' | 'modifierGroups'> &
  Partial<Pick<MenuDocument, 'categories'>>;

/** Portion weights in twelfths, as the ProfitPlus export counts them (thirds are exact). */
export const TWELFTHS: Record<Portion, number> = {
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

interface Row {
  name: string;
  version: number;
  recipe: number;
  added: number;
  extra: number;
  light: number;
  removed: number;
  charged: number;
  /** RPT-S2: the times and charge by menu group and size. */
  breakdown: GroupSizeBreakdown;
}

/**
 * The one topping count both the trend report and the business summary use (wave 16, w53:
 * the two had their own copies). On pizza lines, portion-weighted in twelfths. A topping is a
 * modifier in a topping group, one the menu marks `portionable` (the groups the POS pizza
 * builder lists as toppings), in the menu version the order was priced on; crust, sauce,
 * cheese amount and other single-choice groups, their defaults included, are left out, as is
 * a modifier whose group cannot be found. Counted:
 * - every priced component that names a topping (added, swapped in, extra, light, double), at
 *   its portion, times the quantity, with what it charged: "added", the customer's; extra or
 *   double and light are noted as parts of it;
 * - a specialty's recipe toppings, at the pizza's or the section's share, less any part taken
 *   off or swapped out, and less any part already counted as a component (extra pepperoni on
 *   a Combination is one pepperoni, the customer's, not two): "recipe";
 * - a removal component ("No onion"), at its portion: "removed", and nothing else.
 *
 * On a split pizza a component on the WHOLE pizza covers every section, so a section whose
 * recipe has that topping does not count it again (half Combination, half Cheese, extra
 * pepperoni on the whole is one pizza of pepperoni, all the customer's; owner question in
 * REPORTS.md). The same rule as a whole-pizza removal, which takes it off every section.
 */
export class ToppingTally {
  private readonly acc = new Map<string, Row>();

  addOrder(cart: Cart, lines: readonly PricedLine[], menu: TallyMenu, version = 0): void {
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
      // RPT-S2: where the line is listed (its item's menu group, its size).
      const group = groupOf({ items: menu.items, categories: menu.categories ?? [] }, line.itemId);
      const size = groupSizeOf(menu.items, line, hasPanCrust(line.components));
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
        row.charged += c.cents * line.quantity;
        row.breakdown.add(group, size, version, twelfths, c.cents * line.quantity);
        if (c.action === 'EXTRA' || c.action === 'DOUBLE') row.extra += twelfths;
        if (c.action === 'LIGHT') row.light += twelfths;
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
            // Inside a section every choice is that section's; a whole-pizza removal, or one
            // on this section's portion, takes it off this section too.
            const whole = cartLine.modifiers.some(
              (m) => off(m) && (m.portion === 'WHOLE' || m.portion === scope.portion),
            );
            if (whole || scope.own.some(off)) left = 0;
            // A component on this section, or on the whole pizza (which covers it), is
            // already the customer's.
            for (const c of counted)
              if (
                c.modifierId === id &&
                ((c.portion ?? 'WHOLE') === 'WHOLE' || c.portion === scope.portion)
              )
                left -= TWELFTHS[scope.portion];
          }
          if (left > 0) {
            const row = this.row(id, name(id, id), version);
            row.recipe += left * line.quantity;
            row.breakdown.add(group, size, version, left * line.quantity, 0);
          }
        }
      }
    });
  }

  /** The trend report's view: the `limit` most ordered, most first, in hundredths. */
  top(limit: number): TrendTopping[] {
    return [...this.acc.entries()]
      .filter(([, r]) => r.recipe + r.added > 0)
      .sort(
        ([, a], [, b]) =>
          b.recipe + b.added - (a.recipe + a.added) ||
          b.charged - a.charged ||
          a.name.localeCompare(b.name),
      )
      .slice(0, limit)
      .map(([modifierId, r]) => ({
        modifierId,
        name: r.name,
        timesHundredths: roundHalfUp((r.recipe + r.added) * 100, 12),
        includedHundredths: roundHalfUp(r.recipe * 100, 12),
        chargedCents: r.charged,
      }));
  }

  /** The business summary's view: every topping ordered or taken off, in twelfths. */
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
        chargedCents: r.charged,
        groups: r.breakdown.rows(),
      }))
      .sort((a, b) => b.timesTwelfths - a.timesTwelfths || a.name.localeCompare(b.name));
  }

  private row(id: string, name: string, version: number): Row {
    let seen = this.acc.get(id);
    if (seen === undefined) {
      seen = {
        name,
        version,
        recipe: 0,
        added: 0,
        extra: 0,
        light: 0,
        removed: 0,
        charged: 0,
        breakdown: new GroupSizeBreakdown(),
      };
      this.acc.set(id, seen);
    } else if (version > seen.version) {
      seen.name = name;
      seen.version = version;
    }
    return seen;
  }
}

/**
 * RPT-S2: every other modifier a priced line names (`SummaryChoiceRow` says what counts): on
 * any line, a modifier that is not a pizza topping (a pizza line's toppings are the
 * `ToppingTally`'s). At its portion in twelfths (a whole is 12) times the line's quantity,
 * with its charge times the quantity; a group default the engine put on the line (an
 * INCLUDED component) is also counted as "default"; a removal only as removed.
 */
export class ChoiceTally {
  private readonly acc = new Map<
    string,
    {
      name: string;
      version: number;
      times: number;
      defaults: number;
      removed: number;
      charged: number;
      breakdown: GroupSizeBreakdown;
    }
  >();

  addOrder(lines: readonly PricedLine[], menu: TallyMenu, version = 0): void {
    const toppingIds = new Set(
      menu.modifierGroups.filter((g) => g.portionable).flatMap((g) => g.modifierIds),
    );
    for (const line of lines) {
      const pizza = menu.items.find((i) => i.id === line.itemId)?.kind === 'PIZZA';
      const group = groupOf({ items: menu.items, categories: menu.categories ?? [] }, line.itemId);
      const size = groupSizeOf(menu.items, line, hasPanCrust(line.components));
      for (const c of line.components) {
        const id = c.modifierId;
        if (id === undefined || (pizza && toppingIds.has(id))) continue;
        const twelfths = TWELFTHS[c.portion ?? 'WHOLE'] * line.quantity;
        const name = menu.modifiers.find((m) => m.id === id)?.name ?? c.label;
        let row = this.acc.get(id);
        if (row === undefined) {
          row = {
            name,
            version,
            times: 0,
            defaults: 0,
            removed: 0,
            charged: 0,
            breakdown: new GroupSizeBreakdown(),
          };
          this.acc.set(id, row);
        } else if (version > row.version) {
          row.name = name;
          row.version = version;
        }
        if (c.action === 'REMOVE') {
          row.removed += twelfths;
          continue;
        }
        const charged = c.cents * line.quantity;
        row.times += twelfths;
        if (c.kind === 'INCLUDED') row.defaults += twelfths;
        row.charged += charged;
        row.breakdown.add(group, size, version, twelfths, charged);
      }
    }
  }

  /** Most times first, then most taken off, then by name. */
  rows(): SummaryChoiceRow[] {
    return [...this.acc.entries()]
      .map(([modifierId, r]) => ({
        modifierId,
        name: r.name,
        timesTwelfths: r.times,
        defaultTwelfths: r.defaults,
        removedTwelfths: r.removed,
        chargedCents: r.charged,
        groups: r.breakdown.rows(),
      }))
      .sort(
        (a, b) =>
          b.timesTwelfths - a.timesTwelfths ||
          b.removedTwelfths - a.removedTwelfths ||
          a.name.localeCompare(b.name),
      );
  }
}

/** a / b rounded half away from zero, in integers (b > 0), as the sales report rounds. */
function roundHalfUp(a: number, b: number): number {
  const q = Math.floor(Math.abs(a) / b);
  const r = Math.abs(a) - q * b;
  const rounded = 2 * r >= b ? q + 1 : q;
  return a < 0 ? -rounded : rounded;
}
