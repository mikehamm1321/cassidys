import type { Cart, CartModifier, MenuDocument, Portion, QuoteOk } from '@cassidys/contracts';

/**
 * M9-T06 (Q-13: inventory and recipes stay in ProfitPlus): what sold, in the shape a
 * recipe-based inventory system needs to work out usage. Default layout until a sample of
 * ProfitPlus's import arrives (docs/specifications/PROFITPLUS_EXPORT.md).
 *
 * - **Item rows:** each menu item and size sold, per business date. A split pizza counts
 *   as its sections: "½ Combination / ½ Hawaiian" is half a Combination and half a
 *   Hawaiian of that size, so ProfitPlus's recipes for each apply. Net sales (after
 *   discounts, before tax) go with the item; a split pizza's net is shared equally.
 * - **Modifier rows:** every topping and choice beyond the item's own recipe, by size and
 *   what was done (Add, Extra, No, Substitute…), portion-weighted: a half topping is 0.5.
 *   Group defaults (Regular crust) are "Default". A substitution also gives a "Replaced"
 *   row for the recipe topping it took off. No money here: it is in the item's net.
 *
 * Quantities are counted in twelfths (a third and a quarter are exact), so a day's three
 * thirds add up to exactly 1.
 */

export interface ProfitPlusOrder {
  businessDate: string;
  cart: Cart;
  quote: Pick<QuoteOk, 'lines'>;
  /** The menu version the order was priced on, for names. */
  menu: Pick<MenuDocument, 'items' | 'modifiers'>;
  /**
   * Cancelled after the kitchen got it (R-06): the food was made but not sold. Its rows say
   * Waste and carry no sales, so ProfitPlus still counts what was used.
   */
  waste?: boolean;
}

export type ProfitPlusAction =
  'Default' | 'Add' | 'No' | 'Light' | 'Extra' | 'Double' | 'Substitute' | 'Replaced' | 'On side';

export interface ProfitPlusRow {
  date: string;
  /** Sold, or Waste: made, then cancelled (R-06). */
  outcome: 'Sold' | 'Waste';
  type: 'Item' | 'Modifier';
  code: string;
  name: string;
  sizeCode: string;
  size: string;
  /** Blank for items. */
  action: ProfitPlusAction | '';
  /** Quantity × 12 (exact for halves, thirds and quarters). */
  twelfths: number;
  /** Items only: net sales in cents. */
  netCents: number | null;
}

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

const ACTION: Record<CartModifier['action'], ProfitPlusAction> = {
  ADD: 'Add',
  REMOVE: 'No',
  LIGHT: 'Light',
  EXTRA: 'Extra',
  DOUBLE: 'Double',
  SUBSTITUTE: 'Substitute',
  ON_SIDE: 'On side',
};

const ACTION_ORDER: readonly (ProfitPlusAction | '')[] = [
  '',
  'Default',
  'Add',
  'Extra',
  'Double',
  'Light',
  'On side',
  'Substitute',
  'Replaced',
  'No',
];

/** Rows for a set of orders, added up per date, code, size and action. */
export function profitPlusRows(orders: Iterable<ProfitPlusOrder>): ProfitPlusRow[] {
  const rows = new Map<string, ProfitPlusRow>();
  const add = (row: ProfitPlusRow) => {
    const key = [row.date, row.outcome, row.type, row.code, row.sizeCode, row.action].join(
      '\u0000',
    );
    const seen = rows.get(key);
    if (seen === undefined) rows.set(key, { ...row });
    else {
      seen.twelfths += row.twelfths;
      if (seen.netCents !== null && row.netCents !== null) seen.netCents += row.netCents;
    }
  };

  for (const order of orders) {
    const items = new Map(order.menu.items.map((i) => [i.id, i]));
    const modifierName = (id: string) => order.menu.modifiers.find((m) => m.id === id)?.name ?? id;
    const cartLines = new Map(order.cart.lines.map((l, i) => [l.lineId ?? `#${String(i)}`, l]));

    order.quote.lines.forEach((line, index) => {
      const cartLine = cartLines.get(line.lineId) ?? order.cart.lines[index];
      const outcome: ProfitPlusRow['outcome'] = order.waste === true ? 'Waste' : 'Sold';
      const base = {
        date: order.businessDate,
        outcome,
        sizeCode: line.sizeKey,
        size: line.variantName,
      };
      const net = order.waste === true ? 0 : line.extendedCents - line.discountCents;
      const sections = cartLine?.sections;

      if (sections === undefined) {
        add({
          ...base,
          type: 'Item',
          code: line.itemId,
          name: items.get(line.itemId)?.name ?? line.itemName,
          action: '',
          twelfths: 12 * line.quantity,
          netCents: net,
        });
      } else {
        // Equal shares of the net, the odd cents to the first sections.
        const n = sections.parts.length;
        const share = Math.trunc(net / n);
        let rest = net - share * n;
        for (const part of sections.parts) {
          const extra = rest === 0 ? 0 : Math.sign(rest);
          rest -= extra;
          add({
            ...base,
            type: 'Item',
            code: part.itemId,
            name: items.get(part.itemId)?.name ?? part.itemId,
            action: '',
            twelfths: TWELFTHS[part.portion] * line.quantity,
            netCents: share + extra,
          });
        }
      }

      for (const c of line.components) {
        if (c.modifierId === undefined) continue;
        const portion = c.portion ?? 'WHOLE';
        const twelfths = TWELFTHS[portion] * line.quantity;
        const action: ProfitPlusAction =
          c.kind === 'INCLUDED' ? 'Default' : ACTION[c.action ?? 'ADD'];
        add({
          ...base,
          type: 'Modifier',
          code: c.modifierId,
          name: modifierName(c.modifierId),
          action,
          twelfths,
          netCents: null,
        });
        if (c.action === 'SUBSTITUTE' && cartLine !== undefined) {
          const replaced = replacedBy(cartLine, c.modifierId, portion);
          if (replaced !== undefined) {
            add({
              ...base,
              type: 'Modifier',
              code: replaced,
              name: modifierName(replaced),
              action: 'Replaced',
              twelfths,
              netCents: null,
            });
          }
        }
      }
    });
  }

  return [...rows.values()].sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      (a.outcome === b.outcome ? 0 : a.outcome === 'Sold' ? -1 : 1) ||
      (a.type === b.type ? 0 : a.type === 'Item' ? -1 : 1) ||
      a.name.localeCompare(b.name) ||
      a.sizeCode.localeCompare(b.sizeCode) ||
      ACTION_ORDER.indexOf(a.action) - ACTION_ORDER.indexOf(b.action),
  );
}

/** The recipe topping a substitution took off, from the cart (whole or that section). */
function replacedBy(
  line: Cart['lines'][number],
  modifierId: string,
  portion: Portion,
): string | undefined {
  // A section's own swap first; then a whole-pizza swap (which a split pizza may price
  // section by section).
  const section = line.sections?.parts.find((p) => p.portion === portion);
  const swap = (m: CartModifier) => m.action === 'SUBSTITUTE' && m.modifierId === modifierId;
  return (section?.modifiers.find(swap) ?? line.modifiers.find(swap))?.replacesModifierId;
}

/** Twelfths (never negative) as a quantity: "1", "0.5", "0.333", "2.25". */
export function quantityText(twelfths: number): string {
  const thousandths = Math.round((twelfths * 1000) / 12);
  const whole = Math.floor(thousandths / 1000);
  const frac = thousandths % 1000;
  return frac === 0
    ? String(whole)
    : `${String(whole)}.${String(frac).padStart(3, '0').replace(/0+$/, '')}`;
}
