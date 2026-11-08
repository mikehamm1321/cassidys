import type { ComplimentaryLine, Fulfillment, PricedLine, Portion } from '@cassidys/contracts';
import { appendText, printable, validateColumns, type TicketDocument } from './document';

export interface KitchenOrder {
  displayNumber: number;
  fulfillment: Fulfillment;
  lines: Pick<PricedLine, 'lineId' | 'quantity' | 'kitchen'>[];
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
    const modifiers = [...line.kitchen.modifiers].sort(
      (a, b) => portionOrder.indexOf(a.portion) - portionOrder.indexOf(b.portion),
    );
    for (const m of modifiers)
      appendText(
        doc,
        `${portions[m.portion]}: ${m.label}`,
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
