import type {
  ComplimentaryLine,
  Fulfillment,
  KitchenLineAmounts,
  PricedLine,
  Portion,
} from '@cassidys/contracts';
import { appendText, printable, validateColumns, type TicketDocument } from './document';

export interface KitchenOrder {
  displayNumber: number;
  fulfillment: Fulfillment;
  /**
   * `amounts` (Q-67, recipe ounces) is optional: the hub looks the recipes up when it builds
   * the order. Without it a line prints exactly as it always did.
   */
  lines: (Pick<PricedLine, 'lineId' | 'quantity' | 'kitchen'> & {
    amounts?: KitchenLineAmounts;
  })[];
  complimentary: Pick<ComplimentaryLine, 'ruleId' | 'label' | 'quantity' | 'declined'>[];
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

/** 1500 to "1.5 oz", 750 to "0.75 oz", 12000 to "12 oz": nearest 0.05 oz, nothing under it. */
export function ounceText(milli: number): string | undefined {
  const rounded = Math.round(milli / 50) * 50;
  if (rounded <= 0) return undefined;
  const text = (rounded / 1000).toFixed(2).replace(/\.?0+$/, '');
  return `${text} oz`;
}

/** Name at the left, amount at the right; a long name wraps and the amount ends the last line. */
function amountLine(
  doc: TicketDocument,
  label: string,
  milli: number | null | undefined,
  style: { bold: boolean; invert: boolean },
  indent: string,
): void {
  const amount = milli === null || milli === undefined ? undefined : ounceText(milli);
  if (amount === undefined) {
    appendText(doc, label, style, indent);
    return;
  }
  const narrow: TicketDocument = { ...doc, columns: doc.columns - amount.length - 1, lines: [] };
  appendText(narrow, label, style, indent);
  const last = narrow.lines.pop();
  doc.lines.push(...narrow.lines);
  const left = last?.text ?? indent;
  doc.lines.push({
    bold: style.bold,
    invert: style.invert,
    scale: 1,
    align: 'left',
    text: left + ' '.repeat(Math.max(1, doc.columns - left.length - amount.length)) + amount,
  });
}
const labels = { PICKUP: 'PICKUP', DELIVERY: 'DELIVERY', DINE_IN: 'DINE-IN', CATERING: 'CATERING' };
const sameLine = (a: KitchenOrder['lines'][number], b: KitchenOrder['lines'][number]): boolean =>
  JSON.stringify([a.quantity, a.kitchen.name, a.kitchen.modifiers, a.kitchen.note ?? '']) ===
  JSON.stringify([b.quantity, b.kitchen.name, b.kitchen.modifiers, b.kitchen.note ?? '']);

/** Caller supplies only routed lines and already-computed complimentary quantities.
 * The hub's kitchen labels already include NO/XTRA/etc; never prepend them again.
 */
export function kitchenTicket(order: KitchenOrder, options: KitchenTicketOptions): TicketDocument {
  validateColumns(options.columns);
  if (!Number.isSafeInteger(order.displayNumber) || order.displayNumber < 1)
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
    // The pizza's own recipe first (a whole pizza has no heading, a half or third says which).
    for (const r of amounts?.recipe ?? [])
      amountLine(
        doc,
        r.portion === 'WHOLE' ? r.label : `${portions[r.portion]}: ${r.label}`,
        r.milliOunces,
        { bold: false, invert: false },
        '  ',
      );
    const modifiers = line.kitchen.modifiers
      .map((m, i) => ({ m, milli: amounts?.modifiers[i] ?? null }))
      // Array.sort is stable: equal portions keep their order, as before.
      .sort((a, b) => portionOrder.indexOf(a.m.portion) - portionOrder.indexOf(b.m.portion));
    for (const { m, milli } of modifiers)
      amountLine(
        doc,
        `${portions[m.portion]}: ${m.label}`,
        milli,
        { bold: m.action === 'REMOVE', invert: m.action === 'REMOVE' },
        '  ',
      );
    // Treat all free-form notes as critical; do not rely on recognizing allergy vocabulary.
    if (line.kitchen.note)
      appendText(doc, `NOTE: ${line.kitchen.note}`, { bold: true, invert: true }, '  ');
  };
  const previous = options.cancelled ? undefined : options.previous;
  for (const old of previous?.lines ?? []) {
    const current = order.lines.find((l) => l.lineId === old.lineId);
    if (!current || !sameLine(old, current)) emit(old, 'REMOVE ');
  }
  for (const current of order.lines) {
    const old = previous?.lines.find((l) => l.lineId === current.lineId);
    if (!old || !sameLine(old, current)) emit(current, previous ? 'ADD ' : '');
  }
  const freebies = (source: KitchenOrder) =>
    source.complimentary.filter((c) => !c.declined && c.quantity > 0);
  for (const old of previous ? freebies(previous) : []) {
    if (
      !freebies(order).some(
        (c) => c.ruleId === old.ruleId && c.quantity === old.quantity && c.label === old.label,
      )
    )
      critical(`REMOVE ${old.quantity}x ${old.label} (FREE)`);
  }
  for (const current of freebies(order)) {
    if (!Number.isSafeInteger(current.quantity))
      throw new RangeError('Invalid complimentary quantity');
    if (
      !previous ||
      !freebies(previous).some(
        (c) =>
          c.ruleId === current.ruleId &&
          c.quantity === current.quantity &&
          c.label === current.label,
      )
    )
      add(`${previous ? 'ADD ' : ''}${current.quantity}x ${current.label} (FREE)`, true);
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
  add(`${labels[order.fulfillment.type]}${table} #${String(order.displayNumber)}`, true);
  add(options.station, true);
  const items = order.lines.reduce((n, l) => n + l.quantity, 0);
  add(`${String(items)} ITEMS`, true);
  // The whole order, never a list of edits: this copy replaces the one on the wall.
  for (const line of order.lines) {
    if (!Number.isInteger(line.quantity) || line.quantity < 1 || line.quantity > 99)
      throw new RangeError('Invalid kitchen quantity');
    add(`${String(line.quantity)}x ${line.kitchen.name}`, true);
    for (const m of [...line.kitchen.modifiers].sort(
      (a, b) => portionOrder.indexOf(a.portion) - portionOrder.indexOf(b.portion),
    ))
      appendText(
        doc,
        `${portions[m.portion]}: ${m.label}`,
        { bold: m.action === 'REMOVE', invert: m.action === 'REMOVE' },
        '  ',
      );
    if (line.kitchen.note)
      appendText(doc, `NOTE: ${line.kitchen.note}`, { bold: true, invert: true }, '  ');
  }
  for (const c of order.complimentary)
    if (!c.declined && c.quantity > 0) add(`${String(c.quantity)}x ${c.label} (FREE)`, true);
  if (order.fulfillment.note) add(`ORDER NOTE: ${order.fulfillment.note}`, true, true);
  if (!down) add('Prints again on the day, at the first sign-in');
  return doc;
}
