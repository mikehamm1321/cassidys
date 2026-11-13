import type {
  Cart,
  CartModifier,
  MenuDocument,
  Portion,
  PricedLine,
  SummaryIngredientRow,
  TrendTopping,
} from '@cassidys/contracts';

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
        row.charged += c.cents * line.quantity;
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
          if (left > 0) this.row(id, name(id, id), version).recipe += left * line.quantity;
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
      }))
      .sort((a, b) => b.timesTwelfths - a.timesTwelfths || a.name.localeCompare(b.name));
  }

  private row(id: string, name: string, version: number): Row {
    let seen = this.acc.get(id);
    if (seen === undefined) {
      seen = { name, version, recipe: 0, added: 0, extra: 0, light: 0, removed: 0, charged: 0 };
      this.acc.set(id, seen);
    } else if (version > seen.version) {
      seen.name = name;
      seen.version = version;
    }
    return seen;
  }
}

/** a / b rounded half away from zero, in integers (b > 0), as the sales report rounds. */
function roundHalfUp(a: number, b: number): number {
  const q = Math.floor(Math.abs(a) / b);
  const r = Math.abs(a) - q * b;
  const rounded = 2 * r >= b ? q + 1 : q;
  return a < 0 ? -rounded : rounded;
}
