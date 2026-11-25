import type {
  Adjustment,
  ComplimentaryLine,
  Fulfillment,
  KitchenLineAmounts,
  PricedLine,
  Portion,
} from '@cassidys/contracts';
import { appendText, printable, validateColumns, type TicketDocument } from './document';

export interface KitchenOrder {
  /**
   * Q-79: null only on the wall ticket of an order taken for a later day, which has no number
   * until its day. Every other ticket needs one.
   */
  displayNumber: number | null;
  fulfillment: Fulfillment;
  /**
   * `amounts` (Q-67, recipe ounces) is optional: the hub looks the recipes up when it builds
   * the order. Without it a line prints exactly as it always did.
   */
  lines: (Pick<PricedLine, 'lineId' | 'quantity' | 'kitchen'> & {
    amounts?: KitchenLineAmounts;
  })[];
  /**
   * Part of a kitchen order as it is stored and served (contracts `KitchenOrderSchema`).
   * Never printed: owner, 2026-11-24, free items are named on the driver's receipt only.
   */
  complimentary: Pick<ComplimentaryLine, 'ruleId' | 'label' | 'quantity' | 'declined'>[];
  /**
   * The specials on the order (a lunch special's lines), from `kitchenSpecials`. Optional:
   * without it every line prints as it always did.
   */
  specials?: KitchenSpecial[];
}
/** A combo on the order: its name, printed above whichever of its lines this ticket has. */
export interface KitchenSpecial {
  name: string;
  lineIds: string[];
}

/** What packages/pricing (combos.ts) adds to a combo's label when an upgrade was charged. */
const UPGRADES_SUFFIX = ' (incl. upgrades)';

/**
 * The special's own name from the hub's COMBO adjustment label. The upgrade (the pastrami's
 * $1.00) is in the line and the saving already; the heading only names the special.
 */
export function specialName(label: string): string {
  return label.endsWith(UPGRADES_SUFFIX) ? label.slice(0, -UPGRADES_SUFFIX.length) : label;
}

/** The specials of an order, from the hub's quote: one per COMBO adjustment. */
export function kitchenSpecials(
  adjustments: readonly Pick<Adjustment, 'kind' | 'label' | 'lineIds'>[],
): KitchenSpecial[] {
  return adjustments
    .filter((a) => a.kind === 'COMBO')
    .map((a) => ({ name: specialName(a.label), lineIds: [...a.lineIds] }));
}

/** "LUNCH SPECIAL: PERSONAL PIZZA AND SODA": the heading above a special's lines. */
export function specialHeading(name: string): string {
  return name.toUpperCase();
}

/**
 * The lines in order, each special's lines together where its first line is (a line of a
 * special changed later keeps its place in the order, not under another item).
 */
export function groupedBySpecial<T extends { lineId: string }>(
  lines: readonly T[],
  specials: readonly KitchenSpecial[] | undefined,
): T[] {
  if (specials === undefined || specials.length === 0) return [...lines];
  const out: T[] = [];
  const placed = new Set<T>();
  for (const line of lines) {
    if (placed.has(line)) continue;
    const special = specials.find((s) => s.lineIds.includes(line.lineId));
    const group =
      special === undefined ? [line] : lines.filter((l) => special.lineIds.includes(l.lineId));
    for (const l of group) {
      placed.add(l);
      out.push(l);
    }
  }
  return out;
}

/**
 * Prints a special's heading before the first of its lines this pass emits (each pass of a
 * ticket: the lines removed, the lines added). Lines in no special print as before.
 */
function specialHeadings(
  specials: readonly KitchenSpecial[] | undefined,
  heading: (text: string) => void,
): (lineId: string) => void {
  const done = new Set<number>();
  return (lineId) => {
    const index = (specials ?? []).findIndex((s) => s.lineIds.includes(lineId));
    const found = specials?.[index];
    if (found === undefined || done.has(index)) return;
    done.add(index);
    heading(specialHeading(found.name));
  };
}
export interface KitchenTicketOptions {
  columns: number;
  station: string;
  sentAt: string;
  timeZone: string;
  promisedAt?: string;
  previous?: KitchenOrder;
  cancelled?: boolean;
  reprintReason?: string;
  /**
   * Owner request 2026-11-09: the ticket printed when an order for a later day is taken, for
   * the wall. Leads with the day and time; a change prints the whole order again (it replaces
   * the wall copy); a cancellation says to take it down.
   */
  advance?: boolean;
  /** With `advance` and `cancelled`: the order moved or started early, not cancelled. */
  wallMoved?: boolean;
}
const portions: Record<Portion, string> = {
  WHOLE: 'WHOLE',
  LEFT: 'LEFT',
  RIGHT: 'RIGHT',
  T1: 'THIRD 1',
  T2: 'THIRD 2',
  T3: 'THIRD 3',
  Q1: 'QUARTER 1',
  Q2: 'QUARTER 2',
  Q3: 'QUARTER 3',
  Q4: 'QUARTER 4',
};
const portionOrder = Object.keys(portions);

/**
 * V-4 (owner, 2026-11-23: "the ticket printout shouldn't say WHOLE for the sandwich"): an item
 * is split when one of its options sits on a part (a half, a third, a quarter). Only then does
 * an option print its portion word; WHOLE too, to tell it from the halves.
 */
export function isSplit(modifiers: readonly { portion: Portion }[]): boolean {
  return modifiers.some((m) => m.portion !== 'WHOLE');
}

/** "Swiss cheese" on an unsplit item; "LEFT: NO ONION", "WHOLE: XTRA CHZ" on a split one. */
export function optionText(
  modifier: { portion: Portion; label: string },
  split: boolean,
  word: (portion: Portion) => string = (p) => portions[p],
): string {
  return split ? `${word(modifier.portion)}: ${modifier.label}` : modifier.label;
}

/** 1500 to "1.5 oz", 750 to "0.75 oz", 12000 to "12 oz": nearest 0.05 oz, nothing under it. */
export function ounceText(milli: number): string | undefined {
  const rounded = Math.round(milli / 50) * 50;
  if (rounded <= 0) return undefined;
  const text = (rounded / 1000).toFixed(2).replace(/\.?0+$/, '');
  return `${text} oz`;
}

/**
 * The owner's SP-1 tag leaves out the dough and the plain pizza sauce: the makers know the base
 * by the size. A sauce that is not the standard one (Creamy, BBQ, Pesto) is still listed.
 * Compared in lower case against the recipe line's label.
 */
export const LEFT_OFF_THE_TAG: readonly string[] = ['dough', 'pizza sauce'];

/** Width of the amount column on the tag (right-aligned, then one space, then the name). */
const AMOUNT_WIDTH = 6;
/**
 * Wave 20, owner note 10 (D-10): printed in the amount column of an added topping that has no
 * weight in the recipe file, so the maker sees it is missing rather than a blank.
 */
export const MISSING_WEIGHT = '?';

/**
 * The amount column: nearest 0.05 oz as two decimals, no leading zero, no unit, right-aligned
 * (6000 to "  6.00", 750 to "   .75", 10500 to " 10.50"). Blank when there is no amount.
 * `MISSING_WEIGHT` ("?") for an added topping the recipe file has no weight for (D-10).
 */
export function amountColumn(milli: number | null | undefined | typeof MISSING_WEIGHT): string {
  if (milli === MISSING_WEIGHT) return MISSING_WEIGHT.padStart(AMOUNT_WIDTH);
  const rounded = milli === null || milli === undefined ? 0 : Math.round(milli / 50) * 50;
  if (rounded <= 0) return ' '.repeat(AMOUNT_WIDTH);
  const text = (rounded / 1000).toFixed(2).replace(/^0\./, '.');
  return text.padStart(AMOUNT_WIDTH);
}

/**
 * One tag row: indent, the amount column, a space, the name. A long name wraps onto lines
 * indented under the name column, so no line is wider than the printer.
 */
function tagRow(
  doc: TicketDocument,
  name: string,
  milli: number | null | undefined | typeof MISSING_WEIGHT,
  style: { bold: boolean; invert: boolean },
  indent: string,
): void {
  const head = `${indent}${amountColumn(milli)} `;
  const narrow: TicketDocument = { ...doc, columns: doc.columns - head.length, lines: [] };
  appendText(narrow, name, style);
  narrow.lines.forEach((l, i) => {
    doc.lines.push({ ...l, text: (i === 0 ? head : ' '.repeat(head.length)) + l.text });
  });
}

const ORDINALS = ['1st', '2nd', '3rd', '4th'];
const partKind = (portion: Portion): string =>
  portion === 'LEFT' || portion === 'RIGHT'
    ? 'Half'
    : portion.startsWith('T')
      ? 'Third'
      : 'Quarter';
const labels = { PICKUP: 'PICKUP', DELIVERY: 'DELIVERY', DINE_IN: 'DINE-IN', CATERING: 'CATERING' };
const sameLine = (a: KitchenOrder['lines'][number], b: KitchenOrder['lines'][number]): boolean =>
  JSON.stringify([a.quantity, a.kitchen.name, a.kitchen.modifiers, a.kitchen.note ?? '']) ===
  JSON.stringify([b.quantity, b.kitchen.name, b.kitchen.modifiers, b.kitchen.note ?? '']);

/** Caller supplies only routed lines. Free items (`complimentary`) are not printed.
 * The hub's kitchen labels already include NO/XTRA/etc; never prepend them again.
 */
export function kitchenTicket(order: KitchenOrder, options: KitchenTicketOptions): TicketDocument {
  validateColumns(options.columns);
  if (options.advance === true && order.displayNumber === null)
    return advanceTicket(order, options);
  if (
    order.displayNumber === null ||
    !Number.isSafeInteger(order.displayNumber) ||
    order.displayNumber < 1
  )
    throw new RangeError('A submitted order number is required');
  if (options.advance === true) return advanceTicket(order, options);
  if (options.reprintReason !== undefined && !printable(options.reprintReason))
    throw new Error('Reprint reason is required');
  const doc: TicketDocument = {
    version: 1,
    columns: options.columns,
    lines: [],
    feedLines: 4,
    cut: 'partial',
  };
  const add = (text: string, bold = false, invert = false) => {
    appendText(doc, text, { bold, invert });
  };
  const critical = (text: string) => {
    add(text, true, true);
  };
  const time = (at: string) => {
    const date = new Date(at);
    if (!Number.isFinite(date.getTime())) throw new Error('Invalid ticket time');
    return new Intl.DateTimeFormat('en-GB', {
      timeZone: options.timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(date);
  };
  if (options.reprintReason !== undefined) critical('** REPRINT **');
  if (options.cancelled) critical('*** CANCELLED ***');
  else if (options.previous) critical('*** MODIFIED ***');
  const table =
    order.fulfillment.type === 'DINE_IN' && order.fulfillment.tableNumber
      ? ` T${order.fulfillment.tableNumber}`
      : '';
  appendText(doc, `${labels[order.fulfillment.type]}${table} #${order.displayNumber}`, {
    bold: true,
    scale: 2,
  });
  add(options.station, true);
  if (order.fulfillment.scheduledAt) {
    const at = new Date(order.fulfillment.scheduledAt);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: options.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(at);
    const part = (name: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === name)?.value;
    critical(
      `SCHEDULED ${part('year')}-${part('month')}-${part('day')} ${time(order.fulfillment.scheduledAt)}`,
    );
  }
  add(`SENT ${time(options.sentAt)}`);
  if (options.promisedAt) add(`PROMISED ${time(options.promisedAt)}`, true);
  if (options.reprintReason !== undefined) add(`REASON: ${options.reprintReason}`);

  const emit = (line: KitchenOrder['lines'][number], prefix = '') => {
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 99)
      throw new RangeError('Invalid kitchen quantity');
    add(`${prefix}${line.quantity}x ${line.kitchen.name}`, true, prefix === 'REMOVE ');
    // A line taken off the ticket ("REMOVE 1x ...") is not being made: no amounts there.
    const amounts = prefix === 'REMOVE ' ? undefined : line.amounts;
    // D-10: an added topping the recipe has no weight for shows "?"; never a removal.
    const unweighed = new Set(amounts?.unweighed ?? []);
    const modifiers = line.kitchen.modifiers
      .map(
        (
          m,
          i,
        ): {
          m: (typeof line.kitchen.modifiers)[number];
          milli: number | null | typeof MISSING_WEIGHT;
        } => ({
          m,
          milli:
            amounts?.modifiers[i] ??
            (unweighed.has(i) && m.action !== 'REMOVE' ? MISSING_WEIGHT : null),
        }),
      )
      // Array.sort is stable: equal portions keep their order, as before.
      .sort((a, b) => portionOrder.indexOf(a.m.portion) - portionOrder.indexOf(b.m.portion));
    const recipe = (amounts?.recipe ?? []).filter(
      (r) => !LEFT_OFF_THE_TAG.includes(r.label.trim().toLowerCase()),
    );
    const hasAmounts =
      amounts !== undefined &&
      (amounts.recipe.length > 0 || modifiers.some((c) => c.milli !== null));
    if (!hasAmounts) {
      const split = isSplit(line.kitchen.modifiers) || (amounts?.sections ?? []).length > 0;
      for (const { m } of modifiers)
        appendText(
          doc,
          optionText(m, split),
          { bold: m.action === 'REMOVE', invert: m.action === 'REMOVE' },
          '  ',
        );
    } else {
      const none = { bold: false, invert: false };
      const change = (c: (typeof modifiers)[number], name: string) => {
        const removal = c.m.action === 'REMOVE';
        tagRow(doc, name, removal ? null : c.milli, { bold: removal, invert: removal }, '  ');
      };
      const sections = amounts.sections ?? [];
      if (sections.length === 0) {
        // A whole pizza: the recipe, then the changes; a change on one half keeps its prefix.
        const named = (p: Portion, text: string) =>
          p === 'WHOLE' ? text : `${portions[p]}: ${text}`;
        for (const r of recipe)
          tagRow(doc, named(r.portion, r.label.toUpperCase()), r.milliOunces, none, '  ');
        for (const c of modifiers) change(c, named(c.m.portion, c.m.label.toUpperCase()));
      } else {
        // A split pizza: one headed group per part, then what is on the whole pizza.
        const parts = new Set(sections.map((s) => s.portion));
        sections.forEach((s, i) => {
          appendText(
            doc,
            `${ORDINALS[i] ?? String(i + 1)} ${partKind(s.portion)}:`,
            { bold: true },
            ' ',
          );
          if (s.name !== '') appendText(doc, s.name.toUpperCase(), {}, '  ');
          for (const r of recipe.filter((x) => x.portion === s.portion))
            tagRow(doc, r.label.toUpperCase(), r.milliOunces, none, '  ');
          for (const c of modifiers.filter((x) => x.m.portion === s.portion))
            change(c, c.m.label.toUpperCase());
        });
        const wholeRecipe = recipe.filter((x) => !parts.has(x.portion));
        const wholeChanges = modifiers.filter((x) => !parts.has(x.m.portion));
        if (wholeRecipe.length + wholeChanges.length > 0) {
          appendText(doc, 'Whole pizza:', { bold: true }, ' ');
          for (const r of wholeRecipe)
            tagRow(doc, r.label.toUpperCase(), r.milliOunces, none, '  ');
          for (const c of wholeChanges) change(c, c.m.label.toUpperCase());
        }
      }
    }
    // Treat all free-form notes as critical; do not rely on recognizing allergy vocabulary.
    if (line.kitchen.note)
      appendText(doc, `NOTE: ${line.kitchen.note}`, { bold: true, invert: true }, '  ');
  };
  const previous = options.cancelled ? undefined : options.previous;
  const heading = (text: string) => {
    add(text, true);
  };
  const removedHeading = specialHeadings(previous?.specials, heading);
  for (const old of groupedBySpecial(previous?.lines ?? [], previous?.specials)) {
    const current = order.lines.find((l) => l.lineId === old.lineId);
    if (!current || !sameLine(old, current)) {
      removedHeading(old.lineId);
      emit(old, 'REMOVE ');
    }
  }
  const addedHeading = specialHeadings(order.specials, heading);
  for (const current of groupedBySpecial(order.lines, order.specials)) {
    const old = previous?.lines.find((l) => l.lineId === current.lineId);
    if (!old || !sameLine(old, current)) {
      addedHeading(current.lineId);
      emit(current, previous ? 'ADD ' : '');
    }
  }
  const oldNote = previous?.fulfillment.note;
  const note = order.fulfillment.note;
  if (oldNote && oldNote !== note) critical(`REMOVE ORDER NOTE: ${oldNote}`);
  if (note && note !== oldNote) critical(`${previous ? 'ADD ' : ''}ORDER NOTE: ${note}`);
  return doc;
}

/** The wall ticket for an order taken ahead of time (see KitchenTicketOptions.advance). */
function advanceTicket(order: KitchenOrder, options: KitchenTicketOptions): TicketDocument {
  const at = order.fulfillment.scheduledAt;
  if (at === undefined) throw new Error('An advance ticket needs a scheduled time');
  const when = new Date(at);
  if (!Number.isFinite(when.getTime())) throw new Error('Invalid ticket time');
  const doc: TicketDocument = {
    version: 1,
    columns: options.columns,
    lines: [],
    feedLines: 4,
    cut: 'partial',
  };
  const add = (text: string, bold = false, invert = false) => {
    appendText(doc, text, { bold, invert });
  };
  const big = (text: string) => {
    appendText(doc, text, { bold: true, scale: 2 });
  };
  const part = (format: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-US', { timeZone: options.timeZone, ...format })
      .format(when)
      .toUpperCase();
  // Nothing left for this station after a change: the wall copy here comes down too.
  const empty = !options.cancelled && order.lines.length === 0;
  const down = options.cancelled === true || empty;
  add('ADVANCE ORDER', true, true);
  if (options.cancelled && options.wallMoved)
    add('TAKE IT OFF THE WALL: ORDER MOVED OR STARTED', true, true);
  else if (options.cancelled) add('CANCELLED: TAKE IT OFF THE WALL', true, true);
  else if (empty) add('TAKE IT DOWN: NO ITEMS FOR THIS STATION', true, true);
  else if (options.previous) add('CHANGED: REPLACE THE TICKET ON THE WALL', true, true);
  big(`${part({ weekday: 'short' })} ${part({ month: 'short' })} ${part({ day: 'numeric' })}`);
  big(part({ hour: 'numeric', minute: '2-digit', hour12: true }));
  const table =
    order.fulfillment.type === 'DINE_IN' && order.fulfillment.tableNumber
      ? ` T${order.fulfillment.tableNumber}`
      : '';
  // Q-79: taken ahead, it is numbered on its day; the day and time above name it until then
  // (never the customer's name: the ticket hangs on a wall).
  add(
    order.displayNumber === null
      ? `${labels[order.fulfillment.type]}${table} - NUMBER GIVEN ON THE DAY`
      : `${labels[order.fulfillment.type]}${table} #${String(order.displayNumber)}`,
    true,
  );
  add(options.station, true);
  const items = order.lines.reduce((n, l) => n + l.quantity, 0);
  add(`${String(items)} ITEMS`, true);
  // The whole order, never a list of edits: this copy replaces the one on the wall.
  const heading = specialHeadings(order.specials, (text) => {
    add(text, true);
  });
  for (const line of groupedBySpecial(order.lines, order.specials)) {
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 99)
      throw new RangeError('Invalid kitchen quantity');
    heading(line.lineId);
    add(`${String(line.quantity)}x ${line.kitchen.name}`, true);
    const split = isSplit(line.kitchen.modifiers);
    for (const m of [...line.kitchen.modifiers].sort(
      (a, b) => portionOrder.indexOf(a.portion) - portionOrder.indexOf(b.portion),
    ))
      appendText(
        doc,
        optionText(m, split),
        { bold: m.action === 'REMOVE', invert: m.action === 'REMOVE' },
        '  ',
      );
    if (line.kitchen.note)
      appendText(doc, `NOTE: ${line.kitchen.note}`, { bold: true, invert: true }, '  ');
  }
  if (order.fulfillment.note) add(`ORDER NOTE: ${order.fulfillment.note}`, true, true);
  if (!down) add('Prints again on the day, at the first sign-in');
  return doc;
}
