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
  /** A pizza's recipe and changes, block by block; absent for every other line. */
  detail?: TicketBlock[] | undefined;
  /** The line's note for the kitchen (CartLine.note), trimmed; absent when there is none. */
  note?: string | undefined;
}

/** A note typed by staff, as the ticket shows it: trimmed, and nothing when blank. */
function noteOf(line: CartLine): { note?: string } {
  const note = line.note?.trim() ?? '';
  return note === '' ? {} : { note };
}

/** One change under a pizza: a minus, a plus, or plain words ("Light sauce"). */
export interface TicketChange {
  sign: '-' | '+' | '';
  text: string;
  /** Exactly what the hub sent for it; absent when the hub sent nothing or zero. */
  cents?: number;
}

/** The whole pizza, or one half of it: its ingredients and its changes. */
export interface TicketBlock {
  heading?: string;
  ingredients: string[];
  changes: TicketChange[];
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

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** "Left half", "Right half", "First third"... */
function partHeading(portion: string, style: string): string {
  const word = PORTION_LABEL[portion] ?? portion.toLowerCase();
  return style === 'HALVES' ? `${capital(word)} half` : capital(word);
}

/**
 * One part's share of an amount the hub charged once for the whole pizza: an even split in
 * whole cents, any odd cent on the first part, so the parts always add up to the hub's amount.
 */
export function shareOf(cents: number, part: number, of: number): number {
  const each = Math.trunc(cents / of);
  return part === 0 ? cents - each * (of - 1) : each;
}

interface RawChange {
  action: string;
  modifierId: string;
  replacesModifierId?: string | undefined;
  portion: string;
  /** Present only when it comes from the hub's components. */
  cents?: number | undefined;
}

/** The changes of a line: the hub's components when priced, else what the cashier picked. */
function rawChanges(line: CartLine, priced: PricedLine | undefined): RawChange[] {
  const picked: RawChange[] = [
    ...line.modifiers.map((m) => ({ ...m })),
    ...(line.sections?.parts.flatMap((p) =>
      p.modifiers.map((m) => ({ ...m, portion: p.portion })),
    ) ?? []),
  ];
  if (priced === undefined) return picked;
  const out: RawChange[] = [];
  for (const c of priced.components) {
    if (c.modifierId === undefined || c.action === undefined) continue;
    if (c.kind !== 'MODIFIER' && c.kind !== 'SUBSTITUTION' && c.kind !== 'INCLUDED') continue;
    // A group default at no charge is not a change the cashier made.
    if (c.kind === 'INCLUDED' && c.cents === 0) continue;
    const portion = c.portion ?? 'WHOLE';
    const replaces =
      c.action === 'SUBSTITUTE'
        ? picked.find(
            (m) =>
              m.modifierId === c.modifierId && m.action === 'SUBSTITUTE' && m.portion === portion,
          )?.replacesModifierId
        : undefined;
    out.push({
      action: c.action,
      modifierId: c.modifierId,
      portion,
      cents: c.cents,
      ...(replaces === undefined ? {} : { replacesModifierId: replaces }),
    });
  }
  return out;
}

/**
 * A pizza's recipe and each change under it (the owner's home test, Q-67 item 2). The recipe is
 * the menu's; every amount is one the hub sent (components[].cents), never worked out here.
 * Returns undefined for anything that is not a pizza.
 */
export function ticketDetail(
  view: MenuView,
  line: CartLine,
  priced: PricedLine | undefined,
): TicketBlock[] | undefined {
  const item = view.item(line.itemId);
  if (line.sections === undefined && item?.kind !== 'PIZZA') return undefined;
  const nameOf = (id: string): string => view.modifier(id)?.name ?? id;
  const changes = rawChanges(line, priced);

  /**
   * One block. `mine` picks the changes listed in it; `leaves` picks the removals that also
   * take an ingredient off its recipe (a whole-pizza removal leaves both halves' recipes).
   */
  const build = (
    heading: string | undefined,
    recipeItemId: string | undefined,
    mine: (portion: string) => boolean,
    leaves: (portion: string) => boolean,
    suffixPortions: boolean,
    /**
     * Split pizza: whole-pizza changes are listed here too, after this part's own. The hub
     * priced such a topping once, for the whole pizza; each part shows its share of that one
     * amount (owner, 2026-11-14: "+$1.55 on the left and right"), so the rows add up to
     * exactly what the hub charged. Display only: the line total is still the hub's.
     */
    wholeToo?: { part: number; of: number },
  ): TicketBlock => {
    const gone = new Set<string>();
    for (const c of changes.filter((x) => leaves(x.portion))) {
      if (c.action === 'REMOVE') gone.add(c.modifierId);
      if (c.action === 'SUBSTITUTE' && c.replacesModifierId !== undefined)
        gone.add(c.replacesModifierId);
    }
    const rows: TicketChange[] = [];
    const listed = [
      ...changes.filter((x) => mine(x.portion)),
      ...(wholeToo === undefined ? [] : changes.filter((x) => x.portion === 'WHOLE')),
    ];
    for (const c of listed) {
      const where = suffixPortions && c.portion !== 'WHOLE' ? portionSuffix(c.portion) : '';
      const shown =
        wholeToo !== undefined && c.portion === 'WHOLE' && c.cents !== undefined
          ? shareOf(c.cents, wholeToo.part, wholeToo.of)
          : c.cents;
      const price = shown !== undefined && shown !== 0 ? { cents: shown } : {};
      const name = `${nameOf(c.modifierId)}${where}`;
      switch (c.action) {
        case 'REMOVE':
          rows.push({ sign: '-', text: name, ...price });
          break;
        case 'SUBSTITUTE':
          if (c.replacesModifierId !== undefined)
            rows.push({ sign: '-', text: `${nameOf(c.replacesModifierId)}${where}` });
          rows.push({ sign: '+', text: name, ...price });
          break;
        case 'EXTRA':
          rows.push({ sign: '+', text: `Extra ${name}`, ...price });
          break;
        case 'DOUBLE':
          rows.push({ sign: '+', text: `Double ${name}`, ...price });
          break;
        case 'LIGHT':
          rows.push({ sign: '', text: `Light ${name}`, ...price });
          break;
        case 'ON_SIDE':
          rows.push({ sign: '', text: `Side of ${name}`, ...price });
          break;
        default:
          rows.push({ sign: '+', text: name, ...price });
      }
    }
    const recipe = recipeItemId === undefined ? undefined : view.item(recipeItemId)?.recipe;
    return {
      ...(heading === undefined ? {} : { heading }),
      ingredients: (recipe?.includedModifierIds ?? []).filter((id) => !gone.has(id)).map(nameOf),
      changes: rows,
    };
  };

  const sections = line.sections;
  if (sections === undefined) {
    // Half of a whole pizza keeps the ingredient on the other half: only a whole removal leaves.
    return [
      build(
        undefined,
        line.itemId,
        () => true,
        (p) => p === 'WHOLE',
        true,
      ),
    ];
  }
  // No "Whole pizza" block: each part lists the whole-pizza changes after its own rows.
  return sections.parts.map((p, i) =>
    build(
      `${partHeading(p.portion, sections.style)}: ${view.item(p.itemId)?.name ?? p.itemId}`,
      p.itemId,
      (portion) => portion === p.portion,
      (portion) => portion === p.portion || portion === 'WHOLE',
      false,
      { part: i, of: sections.parts.length },
    ),
  );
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
        detail: ticketDetail(view, line, priced),
        ...noteOf(line),
      };
    }
    return {
      lineId,
      ...fromMenu(view, line),
      priced: undefined,
      detail: ticketDetail(view, line, undefined),
      ...noteOf(line),
    };
  });
}

/** A special on the ticket (a lunch special): its lines grouped under its name. */
export interface TicketSpecial {
  /** The combo and its instance (one per special on the order). */
  key: string;
  comboId: string;
  instance: string;
  /** The special's name from the menu ("Lunch special: Personal pizza and soda"). */
  name: string;
  /** Its lines, in ticket order. */
  lineIds: string[];
  /** The hub's saving for it (its COMBO adjustment); absent until the hub has priced it. */
  saving?: { id: string; cents: number } | undefined;
}

/**
 * The specials on the order, in the order their first line is on the ticket. The saving is
 * exactly the hub's adjustment, shown only while the hub's snapshot is the order on screen
 * (as a line's price is); nothing is added up here.
 */
export function ticketSpecials(order: LocalOrder, view: MenuView): TicketSpecial[] {
  const quote = order.snapshot?.quote;
  const priced = isConfirmed(order) && quote?.ok === true ? quote : undefined;
  const specials = new Map<string, TicketSpecial>();
  for (const line of order.cart.lines) {
    const tag = line.combo;
    if (tag === undefined) continue;
    const key = `${tag.comboId}\u0000${tag.instance}`;
    let special = specials.get(key);
    if (special === undefined) {
      const adjustment = priced?.adjustments.find(
        (a) => a.kind === 'COMBO' && a.id === `combo:${tag.comboId}:${tag.instance}`,
      );
      special = {
        key,
        comboId: tag.comboId,
        instance: tag.instance,
        name: view.menu.combos.find((c) => c.id === tag.comboId)?.name ?? tag.comboId,
        lineIds: [],
        ...(adjustment === undefined
          ? {}
          : { saving: { id: adjustment.id, cents: adjustment.cents } }),
      };
      specials.set(key, special);
    }
    special.lineIds.push(line.lineId ?? '');
  }
  return [...specials.values()];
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
      detail: ticketDetail(view, line, priced),
      ...noteOf(line),
    };
  return {
    lineId,
    ...fromMenu(view, line),
    priced: undefined,
    detail: ticketDetail(view, line, undefined),
    ...noteOf(line),
  };
}
