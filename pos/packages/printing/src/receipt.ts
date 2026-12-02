import type {
  CounterItem,
  OrderPaymentKind,
  OrderSnapshot,
  OrderTenders,
} from '@cassidys/contracts';
import { appendText, printable, validateColumns, type TicketDocument } from './document';
import { groupedBySpecial, isSplit, optionText, specialHeading, specialName } from './kitchen';

export type ReceiptOrder = Pick<
  OrderSnapshot,
  'displayNumber' | 'fulfillment' | 'fulfillmentStatus' | 'paymentStatus' | 'submittedAt' | 'quote'
>;

/** One recorded payment still standing (not undone). No card data exists or is printed. */
export interface ReceiptPayment {
  tender: 'CASH' | 'CREDIT' | 'CUSTOMER_CREDIT';
  amountCents: number;
  /** Cash only, when the hub recorded what was handed over and the change it answered. */
  tenderedCents?: number;
  changeCents?: number;
  /** Money given back on this payment, oldest first; each prints as its own line. */
  refunds: readonly { amountCents: number }[];
}
export interface ReceiptPayments {
  payments: readonly ReceiptPayment[];
  /** What the standing payments hold after refunds. */
  paidCents: number;
  /** The hub's own balance due for the order (its payment list's `dueCents`). */
  dueCents: number;
}

/**
 * How each kind the hub can list prints. Driver cash is cash; a card on the hub's own reader is
 * a credit card payment; a payment from the customer's credit on file (ADR-0019) is its own
 * kind and is never shown as a card. A new kind will not compile until it is placed here.
 */
const RECEIPT_TENDER: Record<OrderPaymentKind, ReceiptPayment['tender']> = {
  CASH: 'CASH',
  DRIVER_CASH: 'CASH',
  CREDIT: 'CREDIT',
  CARD_READER: 'CREDIT',
  CUSTOMER_CREDIT: 'CUSTOMER_CREDIT',
};
/** The words for a kind: the customer's receipt capitalised, the driver's lines lower case. */
const TENDER_WORDS: Record<ReceiptPayment['tender'], string> = {
  CASH: 'cash',
  CREDIT: 'credit',
  CUSTOMER_CREDIT: 'customer credit',
};
const capital = (words: string): string => words.charAt(0).toUpperCase() + words.slice(1);

/**
 * The receipt's payments block from the hub's payment list for the order (the same answer
 * `GET /orders/:id/tenders` gives the pay sheet). Undone payments are left out; paid is each
 * standing payment less what was refunded on it, as the payment record sheet shows it; the
 * balance is the hub's `dueCents`, never worked out again here.
 */
export function receiptPayments(tenders: OrderTenders): ReceiptPayments {
  const payments: ReceiptPayment[] = [];
  let paid = 0n;
  for (const p of tenders.payments) {
    if (p.undone) continue;
    const tender = RECEIPT_TENDER[p.tender];
    const payment: ReceiptPayment = {
      tender,
      amountCents: p.amountCents,
      refunds: p.refunds.map((r) => ({ amountCents: r.amountCents })),
    };
    if (tender === 'CASH' && p.tenderedCents !== undefined && p.changeCents !== undefined) {
      payment.tenderedCents = p.tenderedCents;
      payment.changeCents = p.changeCents;
    }
    payments.push(payment);
    paid += BigInt(p.amountCents) - BigInt(p.refundedCents);
  }
  if (paid > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Invalid receipt cents');
  return { payments, paidCents: Number(paid), dueCents: tenders.dueCents };
}

export interface ReceiptOptions {
  columns: number;
  storeName: string;
  timeZone: string;
  promisedAt?: string;
  reprintReason?: string;
  /** With `reprintReason` only: the `reprintByText` line printed under the reason. */
  reprintBy?: string;
  /** Blank handwriting space only; does not collect or calculate a tip. */
  tipLine?: boolean;
  footer?: string;
  /** The order's recorded payments (see `receiptPayments`); without it no payments block. */
  payments?: ReceiptPayments;
}

/** Presentation only. Never derive totals, balance, tender or change here. */
function money(value: number, signed = false): string {
  if (!Number.isSafeInteger(value) || (!signed && value < 0))
    throw new RangeError('Invalid receipt cents');
  const cents = BigInt(value);
  const absolute = cents < 0n ? -cents : cents;
  return `${cents < 0n ? '-' : ''}$${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
}

/** A label with its amount right-aligned on the same line, or alone on the next one. */
function amountRow(
  doc: TicketDocument,
  label: string,
  value: number,
  bold = false,
  signed = false,
  indent = '',
): void {
  const formatted = money(value, signed);
  if (formatted.length > doc.columns) throw new RangeError('Amount exceeds receipt width');
  if (!printable(label)) throw new Error('Receipt amount label is required');
  appendText(doc, label, { bold }, indent);
  const last = doc.lines[doc.lines.length - 1];
  if (last && last.text.length + formatted.length < doc.columns) {
    last.text = last.text.padEnd(doc.columns - formatted.length) + formatted;
  } else {
    doc.lines.push({
      text: formatted.padStart(doc.columns),
      bold,
      invert: false,
      scale: 1,
      align: 'left',
    });
  }
}

const portionText = (portion: string): string =>
  portion.replace(/^T([123])$/, 'THIRD $1').replace(/^Q([1234])$/, 'QUARTER $1');

/**
 * The order's lines with their amounts. A special (a COMBO adjustment): its name, its lines
 * together, then the hub's saving under them, as sent. `details` prints a line's choices.
 */
function specialRows(
  doc: TicketDocument,
  quote: Extract<OrderSnapshot['quote'], { ok: true }>,
  details: (line: Extract<OrderSnapshot['quote'], { ok: true }>['lines'][number]) => void,
): void {
  const combos = quote.adjustments.filter((a) => a.kind === 'COMBO');
  const specials = combos.map((a) => ({ name: specialName(a.label), lineIds: a.lineIds }));
  const lines = groupedBySpecial(quote.lines, specials);
  const specialOf = (lineId: string | undefined) =>
    lineId === undefined ? -1 : combos.findIndex((a) => a.lineIds.includes(lineId));
  lines.forEach((line, i) => {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1)
      throw new RangeError('Invalid receipt quantity');
    const index = specialOf(line.lineId);
    if (index >= 0 && specialOf(lines[i - 1]?.lineId) !== index)
      appendText(doc, specialHeading(specials[index]?.name ?? ''), { bold: true });
    amountRow(doc, `${String(line.quantity)}x ${line.kitchen.name}`, line.extendedCents, true);
    details(line);
    const combo = combos[index];
    if (combo !== undefined && specialOf(lines[i + 1]?.lineId) !== index)
      amountRow(doc, 'Special saving', combo.cents, false, true, '  ');
  });
}

/** "Order for Sat Nov 21, 6:00 PM", in the shop's time zone, plain ASCII spaces. */
function orderFor(at: string, timeZone: string): string {
  const when = new Date(at);
  if (!Number.isFinite(when.getTime())) throw new Error('Invalid receipt time');
  const part = (format: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat('en-US', { timeZone, ...format }).format(when).replace(/\s/gu, ' ');
  return `Order for ${part({ weekday: 'short' })} ${part({ month: 'short' })} ${part({ day: 'numeric' })}, ${part({ hour: 'numeric', minute: '2-digit', hour12: true })}`;
}

export function receiptTicket(order: ReceiptOrder, options: ReceiptOptions): TicketDocument {
  if (!order.quote.ok) throw new RangeError('A priced order is required');
  validateColumns(options.columns);
  // Q-79: an order taken for a later day is paid before it has a number; it is named by
  // its day and time instead.
  const ahead = order.displayNumber === null && order.fulfillment.scheduledAt !== undefined;
  if (
    (!ahead &&
      (order.displayNumber === null ||
        !Number.isSafeInteger(order.displayNumber) ||
        order.displayNumber < 1)) ||
    !order.submittedAt
  )
    throw new RangeError('A submitted order is required');
  if (!printable(options.storeName)) throw new Error('Store name is required');
  if (options.reprintReason !== undefined && !printable(options.reprintReason))
    throw new Error('Reprint reason is required');
  const doc: TicketDocument = {
    version: 1,
    columns: options.columns,
    lines: [],
    feedLines: 4,
    cut: 'partial',
  };
  const add = (text: string, bold = false) => {
    appendText(doc, text, { bold });
  };
  const banner = (text: string) => {
    appendText(doc, text, { bold: true, invert: true });
  };
  const amount = (label: string, value: number, bold = false, signed = false, indent = '') => {
    amountRow(doc, label, value, bold, signed, indent);
  };
  const dateTime = (value: string): string => {
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) throw new Error('Invalid receipt time');
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: options.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const part = (type: Intl.DateTimeFormatPartTypes) => {
      const found = parts.find((p) => p.type === type);
      if (!found) throw new Error('Missing receipt date part');
      return found.value;
    };
    return `${part('year')}-${part('month')}-${part('day')} ${part('hour')}:${part('minute')}`;
  };
  appendText(doc, options.storeName, { bold: true, align: 'center' });
  if (options.reprintReason !== undefined) {
    banner('** REPRINT **');
    add(`REASON: ${options.reprintReason}`);
    if (options.reprintBy !== undefined) add(options.reprintBy);
  }
  if (order.fulfillmentStatus === 'CANCELLED') banner('*** CANCELLED ***');
  const type = order.fulfillment.type.replaceAll('_', '-');
  const table =
    order.fulfillment.type === 'DINE_IN' && order.fulfillment.tableNumber
      ? ` T${order.fulfillment.tableNumber}`
      : '';
  if (order.displayNumber === null) {
    add(`${type}${table}`, true);
    add(orderFor(order.fulfillment.scheduledAt ?? '', options.timeZone), true);
  } else add(`${type}${table} #${String(order.displayNumber)}`, true);
  add(`ORDERED ${dateTime(order.submittedAt)}`);
  if (options.promisedAt) add(`PROMISED ${dateTime(options.promisedAt)}`, true);
  add('-'.repeat(doc.columns));
  // A special (a COMBO adjustment): its name, its lines, then the hub's saving under them.
  specialRows(doc, order.quote, (line) => {
    // V-4: the portion word only on a split item (a pizza with halves), never "WHOLE: Ranch".
    const split = isSplit(line.kitchen.modifiers);
    for (const modifier of line.kitchen.modifiers)
      appendText(doc, optionText(modifier, split, portionText), {}, '  ');
    if (line.kitchen.note) appendText(doc, `NOTE: ${line.kitchen.note}`, {}, '  ');
  });
  // Owner, 2026-11-24: free items (`quote.complimentary`) are not on the customer's receipt;
  // only the driver's receipt names them.
  if (order.quote.adjustments.length || order.quote.fees.length || order.quote.taxes.length)
    add('PRICING DETAILS');
  // A special's saving is printed in its group above, once.
  for (const adjustment of order.quote.adjustments)
    if (adjustment.kind !== 'COMBO') amount(adjustment.label, adjustment.cents, false, true);
  for (const fee of order.quote.fees) amount(fee.label, fee.cents);
  for (const tax of order.quote.taxes) amount(`Tax: ${tax.taxCategoryId}`, tax.taxCents);
  add('-'.repeat(doc.columns));
  amount('Subtotal', order.quote.subtotalCents);
  // Validate the unsigned hub value before rendering its subtraction sign.
  money(order.quote.discountCents);
  amount('Discounts', -order.quote.discountCents, false, true);
  amount('Fees', order.quote.feeCents);
  amount('Tax', order.quote.taxCents);
  amount('TOTAL', order.quote.totalCents, true);
  add(`PAYMENT: ${order.paymentStatus.replaceAll('_', ' ')}`, true);
  if (options.payments) {
    // Every amount is the hub's own record, shown as supplied (validated by `money`).
    const { payments, paidCents, dueCents } = options.payments;
    for (const payment of payments) {
      if (payment.amountCents < 1) throw new RangeError('Invalid receipt cents');
      const hasTendered = payment.tenderedCents !== undefined;
      if (
        hasTendered !== (payment.changeCents !== undefined) ||
        (hasTendered && payment.tender !== 'CASH')
      )
        throw new RangeError('Only cash shows tendered and change, both together');
      amount(capital(TENDER_WORDS[payment.tender]), payment.amountCents);
      if (payment.tenderedCents !== undefined && payment.changeCents !== undefined) {
        amount('Tendered', payment.tenderedCents, false, false, '  ');
        amount('Change', payment.changeCents, false, false, '  ');
      }
      for (const refund of payment.refunds) {
        if (refund.amountCents < 1) throw new RangeError('Invalid receipt cents');
        // Validate the unsigned hub value before rendering its subtraction sign.
        money(refund.amountCents);
        amount(`Refund ${TENDER_WORDS[payment.tender]}`, -refund.amountCents, false, true);
      }
    }
    amount('Paid', paidCents, true);
    money(dueCents);
    if (dueCents > 0) amount('Balance due', dueCents, true);
  }
  if (options.tipLine) add('TIP: __________');
  if (order.fulfillment.note) add(`ORDER NOTE: ${order.fulfillment.note}`);
  if (options.footer) add(options.footer);
  return doc;
}

/**
 * Owner 2026-11-14: the ticket the delivery driver takes, printed on the drivers printer when
 * a delivery order is sent to the kitchen. The customer's name, phone and address are personal
 * data: this is the only ticket that prints them, and nothing here logs them.
 */
export type DriverReceiptOrder = Pick<
  OrderSnapshot,
  'displayNumber' | 'fulfillment' | 'paymentStatus' | 'submittedAt' | 'quote' | 'customer'
>;

/** A later copy: the order changed, was cancelled, or is no longer a delivery. */
export type DriverReceiptBanner = 'CHANGED' | 'CANCELLED' | 'NOT_DELIVERY';

export interface DriverReceiptOptions {
  columns: number;
  timeZone: string;
  /** When it went to the kitchen (this copy). */
  sentAt: string;
  promisedAt?: string;
  /** The hub's payment list for the order (`receiptPayments`); without it nothing to collect is shown. */
  payments?: ReceiptPayments;
  banner?: DriverReceiptBanner;
  /**
   * Q-78: what the counter adds to the bag (the hub's `counterItems`: salads, sides, drinks).
   * Given: printed under ADD AT COUNTER so the driver checks it is in the bag; with nothing
   * to list, no block. Absent: no block. Free items are not read from this list (an entry
   * marked `free` is skipped): they come from the quote, see `freeItems`.
   */
  counter?: readonly CounterItem[];
}

/** The heading of the driver's grab list (Q-78). */
export const ADD_AT_COUNTER = 'ADD AT COUNTER';

type PricedQuote = Extract<OrderSnapshot['quote'], { ok: true }>;

/**
 * The free items of a delivery, for the driver's receipt (owner, 2026-11-24: "line items
 * under the wings or twists, just like those other items are but without a price, tied to
 * the wings and twist").
 *
 * `under`: by line id, what that line earned, from the quote's `sources`. `unplaced`: a free
 * item whose quote does not say which lines earned it, printed as it was before (marked
 * FREE, in the counter block), so no slip loses one: every quote stored before the field
 * existed, and any whose sources cannot be trusted (one names no line of the order, or they
 * do not add up to the count). Declined items and counts of 0 are in neither.
 */
function freeItems(quote: PricedQuote): {
  under: Map<string, { quantity: number; label: string }[]>;
  unplaced: { quantity: number; label: string }[];
} {
  const lineIds = new Set(quote.lines.map((line) => line.lineId));
  const under = new Map<string, { quantity: number; label: string }[]>();
  const unplaced: { quantity: number; label: string }[] = [];
  for (const free of quote.complimentary) {
    if (free.declined || free.quantity <= 0) continue;
    if (!Number.isSafeInteger(free.quantity))
      throw new RangeError('Invalid complimentary quantity');
    const sources = free.sources ?? [];
    const byLine = new Map<string, number>();
    for (const source of sources)
      byLine.set(source.lineId, (byLine.get(source.lineId) ?? 0) + source.quantity);
    const placed =
      sources.length > 0 &&
      sources.every(
        (source) =>
          lineIds.has(source.lineId) &&
          Number.isSafeInteger(source.quantity) &&
          source.quantity >= 1,
      ) &&
      [...byLine.values()].reduce((sum, quantity) => sum + quantity, 0) === free.quantity;
    if (!placed) {
      unplaced.push({ quantity: free.quantity, label: free.label });
      continue;
    }
    for (const [lineId, quantity] of byLine)
      under.set(lineId, [...(under.get(lineId) ?? []), { quantity, label: free.label }]);
  }
  return { under, unplaced };
}

const DRIVER_BANNERS: Record<DriverReceiptBanner, string> = {
  CHANGED: '*** CHANGED: USE THIS ONE ***',
  CANCELLED: '*** CANCELLED: DO NOT DELIVER ***',
  NOT_DELIVERY: '*** NO LONGER A DELIVERY ***',
};
const DRIVER_HEADING = 'DRIVER RECEIPT';
const SENT_LINE = /^SENT \d\d:\d\d$/;

/** "+18315550142" to "(831) 555-0142"; any other number as stored. */
function phoneText(e164: string): string {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  return m ? `(${m[1] ?? ''}) ${m[2] ?? ''}-${m[3] ?? ''}` : e164;
}

export function driverReceipt(
  order: DriverReceiptOrder,
  options: DriverReceiptOptions,
): TicketDocument {
  if (!order.quote.ok) throw new RangeError('A priced order is required');
  validateColumns(options.columns);
  if (
    order.displayNumber === null ||
    !Number.isSafeInteger(order.displayNumber) ||
    order.displayNumber < 1 ||
    !order.submittedAt
  )
    throw new RangeError('A submitted order is required');
  const doc: TicketDocument = {
    version: 1,
    columns: options.columns,
    lines: [],
    feedLines: 4,
    cut: 'partial',
  };
  const add = (text: string, bold = false, indent = '') => {
    appendText(doc, text, { bold }, indent);
  };
  const critical = (text: string) => {
    appendText(doc, text, { bold: true, invert: true });
  };
  const big = (text: string, invert = false) => {
    appendText(doc, text, { bold: true, scale: 2, invert });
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
  const rule = () => {
    add('-'.repeat(doc.columns));
  };
  if (options.banner) critical(DRIVER_BANNERS[options.banner]);
  add(DRIVER_HEADING, true);
  big(`DELIVERY #${String(order.displayNumber)}`);
  add(`ORDERED ${time(order.submittedAt)}`);
  if (order.fulfillment.scheduledAt) {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: options.timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(new Date(order.fulfillment.scheduledAt));
    const part = (name: Intl.DateTimeFormatPartTypes) =>
      parts.find((p) => p.type === name)?.value ?? '';
    critical(
      `SCHEDULED ${part('year')}-${part('month')}-${part('day')} ${time(order.fulfillment.scheduledAt)}`,
    );
  }
  if (options.promisedAt) add(`PROMISED ${time(options.promisedAt)}`, true);
  add(`SENT ${time(options.sentAt)}`);
  if (options.banner === 'CANCELLED' || options.banner === 'NOT_DELIVERY') {
    // Nothing to deliver: no customer details on this slip.
    add('Throw away the earlier driver receipt for this order.', true);
    return doc;
  }

  rule();
  const customer = order.customer ?? undefined;
  if (customer === undefined) critical('NO CUSTOMER ON THIS ORDER');
  else {
    add(customer.name, true);
    if (customer.phone) add(`PHONE ${phoneText(customer.phone.number)}`, true);
    const address = customer.address;
    if (address === undefined) critical('NO ADDRESS ON THIS ORDER: ASK THE COUNTER');
    else {
      big(address.line1);
      if (printable(address.line2)) big(address.line2);
      big(`${address.city}, ${address.region} ${address.postalCode}`);
      if (printable(address.instructions)) add(`DELIVERY NOTES: ${address.instructions}`, true);
    }
  }

  rule();
  const free = freeItems(order.quote);
  // Wave 21: a special's name above its lines and the hub's saving under them, as on the receipt.
  specialRows(doc, order.quote, (line) => {
    const split = isSplit(line.kitchen.modifiers);
    for (const modifier of line.kitchen.modifiers)
      add(optionText(modifier, split, portionText), false, '  ');
    // What this line earned, as one more option line: no price, no "(FREE)". Before the
    // line's note, which may be about it ("marinara instead of the ranch").
    for (const item of free.under.get(line.lineId) ?? [])
      add(`${String(item.quantity)}x ${item.label}`, false, '  ');
    if (line.kitchen.note) add(`NOTE: ${line.kitchen.note}`, false, '  ');
  });
  // The quote is the one source of free items; the counter list is the rest.
  const counter = options.counter?.filter((item) => item.free !== true);
  if (counter === undefined) {
    for (const item of free.unplaced) add(`${String(item.quantity)}x ${item.label} (FREE)`);
  } else if (counter.length + free.unplaced.length > 0) {
    // Not made in the kitchen: the driver checks these are in the bag before leaving.
    rule();
    critical(ADD_AT_COUNTER);
    for (const item of counter) {
      if (!Number.isSafeInteger(item.quantity) || item.quantity < 1)
        throw new RangeError('Invalid counter quantity');
      add(`${String(item.quantity)}x ${item.name}`, true);
      for (const detail of item.details ?? []) add(detail, false, '  ');
    }
    for (const item of free.unplaced) add(`${String(item.quantity)}x ${item.label} (FREE)`, true);
  }

  rule();
  // Every amount is the hub's own (validated by `money`); nothing is worked out here.
  amountRow(doc, 'Subtotal', order.quote.subtotalCents);
  money(order.quote.discountCents);
  if (order.quote.discountCents > 0)
    amountRow(doc, 'Discounts', -order.quote.discountCents, false, true);
  for (const fee of order.quote.fees) amountRow(doc, fee.label, fee.cents);
  amountRow(doc, 'Tax', order.quote.taxCents);
  amountRow(doc, 'TOTAL', order.quote.totalCents, true);
  add(`PAYMENT: ${order.paymentStatus.replaceAll('_', ' ')}`, true);
  if (options.payments === undefined) critical('ASK THE COUNTER WHAT TO COLLECT');
  else {
    const { payments, dueCents } = options.payments;
    for (const payment of payments) {
      if (payment.amountCents < 1) throw new RangeError('Invalid receipt cents');
      const how = TENDER_WORDS[payment.tender];
      amountRow(doc, `Paid ${how}`, payment.amountCents);
      for (const refund of payment.refunds) {
        if (refund.amountCents < 1) throw new RangeError('Invalid receipt cents');
        amountRow(doc, `Refund ${how}`, -refund.amountCents, false, true);
      }
    }
    money(dueCents);
    if (dueCents > 0) big(`COLLECT ${money(dueCents)}`, true);
    else {
      const tenders = new Set(payments.map((p) => p.tender));
      // Sorted (CASH, CREDIT, CUSTOMER CREDIT): "A", "A AND B", "A, B AND C".
      const words = [...tenders].sort().map((t) => TENDER_WORDS[t].toUpperCase());
      const last = words.pop();
      if (last !== undefined)
        big(`PAID: ${words.length > 0 ? `${words.join(', ')} AND ` : ''}${last}`);
      add('NOTHING TO COLLECT', true);
    }
  }
  if (order.fulfillment.note) critical(`ORDER NOTE: ${order.fulfillment.note}`);
  return doc;
}

/**
 * True when two driver receipts tell the driver the same thing: banners (a change, a manager's
 * reprint) and the sent time are left out, and stored copies compare whatever their key order.
 */
export function sameDriverReceipt(a: TicketDocument, b: TicketDocument): boolean {
  const body = (doc: TicketDocument) => {
    const start = doc.lines.findIndex((l) => l.text === DRIVER_HEADING);
    return JSON.stringify([
      doc.columns,
      doc.lines
        .slice(Math.max(start, 0))
        .filter((l) => !SENT_LINE.test(l.text))
        .map((l) => [l.text, l.bold, l.invert, l.scale, l.align]),
    ]);
  };
  return body(a) === body(b);
}
