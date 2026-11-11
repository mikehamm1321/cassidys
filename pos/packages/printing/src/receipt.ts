import type { OrderSnapshot, OrderTenders } from '@cassidys/contracts';
import { appendText, printable, validateColumns, type TicketDocument } from './document';

export type ReceiptOrder = Pick<
  OrderSnapshot,
  'displayNumber' | 'fulfillment' | 'fulfillmentStatus' | 'paymentStatus' | 'submittedAt' | 'quote'
>;

/** One recorded payment still standing (not undone). No card data exists or is printed. */
export interface ReceiptPayment {
  tender: 'CASH' | 'CREDIT';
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
    // Driver cash is cash; a card on the hub's own reader is a credit card payment.
    const tender = p.tender === 'CASH' || p.tender === 'DRIVER_CASH' ? 'CASH' : 'CREDIT';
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

export function receiptTicket(order: ReceiptOrder, options: ReceiptOptions): TicketDocument {
  if (!order.quote.ok) throw new RangeError('A priced order is required');
  validateColumns(options.columns);
  if (
    !Number.isSafeInteger(order.displayNumber) ||
    order.displayNumber === null ||
    order.displayNumber < 1 ||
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
  }
  if (order.fulfillmentStatus === 'CANCELLED') banner('*** CANCELLED ***');
  const type = order.fulfillment.type.replaceAll('_', '-');
  const table =
    order.fulfillment.type === 'DINE_IN' && order.fulfillment.tableNumber
      ? ` T${order.fulfillment.tableNumber}`
      : '';
  add(`${type}${table} #${order.displayNumber}`, true);
  add(`ORDERED ${dateTime(order.submittedAt)}`);
  if (options.promisedAt) add(`PROMISED ${dateTime(options.promisedAt)}`, true);
  add('-'.repeat(doc.columns));
  for (const line of order.quote.lines) {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1)
      throw new RangeError('Invalid receipt quantity');
    amount(`${line.quantity}x ${line.kitchen.name}`, line.extendedCents, true);
    for (const modifier of line.kitchen.modifiers) {
      const portion = modifier.portion
        .replace(/^T([123])$/, 'THIRD $1')
        .replace(/^Q([1234])$/, 'QUARTER $1');
      appendText(doc, `${portion}: ${modifier.label}`, {}, '  ');
    }
    if (line.kitchen.note) appendText(doc, `NOTE: ${line.kitchen.note}`, {}, '  ');
  }
  for (const free of order.quote.complimentary) {
    if (!free.declined && free.quantity > 0) {
      if (!Number.isSafeInteger(free.quantity))
        throw new RangeError('Invalid complimentary quantity');
      add(`${free.quantity}x ${free.label} (FREE)`);
    }
  }
  if (order.quote.adjustments.length || order.quote.fees.length || order.quote.taxes.length)
    add('PRICING DETAILS');
  if (order.quote.adjustments.length) {
    for (const adjustment of order.quote.adjustments)
      amount(adjustment.label, adjustment.cents, false, true);
  }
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
      amount(payment.tender === 'CASH' ? 'Cash' : 'Credit', payment.amountCents);
      if (payment.tenderedCents !== undefined && payment.changeCents !== undefined) {
        amount('Tendered', payment.tenderedCents, false, false, '  ');
        amount('Change', payment.changeCents, false, false, '  ');
      }
      for (const refund of payment.refunds) {
        if (refund.amountCents < 1) throw new RangeError('Invalid receipt cents');
        // Validate the unsigned hub value before rendering its subtraction sign.
        money(refund.amountCents);
        amount(
          `Refund ${payment.tender === 'CASH' ? 'cash' : 'credit'}`,
          -refund.amountCents,
          false,
          true,
        );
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
