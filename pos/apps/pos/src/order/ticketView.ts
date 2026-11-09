import type { CartLine, CartModifier, PricedLine } from '@cassidys/contracts';
import type { LocalOrder } from '../outbox/types';
import { isConfirmed } from '../sync/localOrder';
import type { MenuView } from './menuView';

/** One ticket row: what the cashier sees, priced by the hub when it has this exact line. */
export interface TicketLineView {
  lineId: string;
  quantity: number;
  name: string;
  /** "no onions, extra cheese (left)" or empty. */
  modifiers: string;
  /** The hub's pricing of this line; undefined while a change to it is still queued. */
  priced: PricedLine | undefined;
}

const PORTION_LABEL: Readonly<Record<string, string>> = {
  WHOLE: '',
  LEFT: 'left',
  RIGHT: 'right',
  T1: 'first third',
  T2: 'second third',
  T3: 'last third',
  Q1: 'first quarter',
  Q2: 'second quarter',
  Q3: 'third quarter',
  Q4: 'last quarter',
};

const actionWord = (action: string): string =>
  action === 'REMOVE'
    ? 'no '
    : action === 'EXTRA'
      ? 'extra '
      : action === 'DOUBLE'
        ? 'double '
        : '';

const portionSuffix = (portion: string): string => {
  const label = PORTION_LABEL[portion] ?? portion.toLowerCase();
  return label === '' ? '' : ` (${label})`;
};

/**
 * The kitchen line of a priced line, as the hub labelled it. The label already carries
 * the action ("NO BLACK OLIVES", "XTRA Pepperoni"), so it is shown as printed.
 */
export function kitchenText(priced: PricedLine): string {
  return priced.kitchen.modifiers.map((m) => `${m.label}${portionSuffix(m.portion)}`).join(', ');
}

function modifierText(view: MenuView, modifiers: readonly CartModifier[]): string {
  return modifiers
    .map(
      (m) =>
        `${actionWord(m.action)}${view.modifier(m.modifierId)?.name ?? m.modifierId}${portionSuffix(m.portion)}`,
    )
    .join(', ');
}

/** A line named from the menu, for the moments the hub has not priced it yet. */
function fromMenu(view: MenuView, line: CartLine): Omit<TicketLineView, 'priced' | 'lineId'> {
  const item = view.item(line.itemId);
  const variant = item?.variants.find((v) => v.id === line.variantId);
  const sizeless = item?.variants.length === 1 && variant?.sizeKey === 'regular';
  const sections =
    line.sections === undefined
      ? ''
      : ` · ${line.sections.style.toLowerCase()}: ${line.sections.parts
          .map((p) => view.item(p.itemId)?.name ?? p.itemId)
          .join(' / ')}`;
  const sectionModifiers =
    line.sections?.parts.flatMap((p) => p.modifiers.map((m) => ({ ...m, portion: p.portion }))) ??
    [];
  return {
    quantity: line.quantity,
    // As the hub names it for the kitchen: no size word on a one-size item.
    name: `${sizeless ? '' : `${variant?.name ?? line.variantId} `}${item?.name ?? line.itemId}${sections}`,
    modifiers: modifierText(view, [...line.modifiers, ...sectionModifiers]),
  };
}

/** Field-by-field equality of two cart lines (key order and object identity aside). */
export function sameCartLine(a: CartLine, b: CartLine): boolean {
  return JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));
}

function canonical(line: CartLine): unknown {
  const modifier = (m: CartModifier) => ({
    modifierId: m.modifierId,
    action: m.action,
    portion: m.portion,
    quantity: m.quantity,
    replacesModifierId: m.replacesModifierId ?? null,
  });
  return {
    itemId: line.itemId,
    variantId: line.variantId,
    quantity: line.quantity,
    note: line.note ?? null,
    combo: line.combo ?? null,
    modifiers: line.modifiers.map(modifier),
    sections:
      line.sections === undefined
        ? null
        : {
            style: line.sections.style,
            parts: line.sections.parts.map((p) => ({
              portion: p.portion,
              itemId: p.itemId,
              modifiers: p.modifiers.map(modifier),
            })),
          },
  };
}

/**
 * The ticket rows for an order. A line is priced when the hub's snapshot
 * holds that same line (so its quote covers it); any line the cashier changed
 * since shows without a price until the hub answers.
 */
export function ticketLines(order: LocalOrder, view: MenuView): TicketLineView[] {
  const snapshot = order.snapshot;
  const confirmed = isConfirmed(order);
  return order.cart.lines.map((line) => {
    const lineId = line.lineId ?? '';
    const pricedLine = snapshot?.quote.ok
      ? snapshot.quote.lines.find((p) => p.lineId === lineId)
      : undefined;
    const hubLine = snapshot?.cart.lines.find((l) => l.lineId === lineId);
    const priced =
      pricedLine !== undefined &&
      (confirmed || (hubLine !== undefined && sameCartLine(hubLine, line)))
        ? pricedLine
        : undefined;
    if (priced !== undefined) {
      return {
        lineId,
        quantity: priced.quantity,
        name: priced.kitchen.name,
        modifiers: kitchenText(priced),
        priced,
      };
    }
    return { lineId, ...fromMenu(view, line), priced: undefined };
  });
}

/**
 * The line being built (the pizza on the work area, POS_LAYOUT.md), named exactly as it
 * will be once added: from the hub's pricing of it when that has arrived, else the menu.
 */
export function draftLineView(
  view: MenuView,
  line: CartLine,
  priced: PricedLine | undefined,
): TicketLineView {
  // An edited line keeps its id, so the ticket shows the change in that line's place.
  const lineId = line.lineId ?? 'draft';
  if (priced !== undefined)
    return {
      lineId,
      quantity: priced.quantity,
      name: priced.kitchen.name,
      modifiers: kitchenText(priced),
      priced,
    };
  return { lineId, ...fromMenu(view, line), priced: undefined };
}
