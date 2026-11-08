import type { OrderSnapshot } from '@cassidys/contracts';
import { appendText, printable, validateColumns, type TicketDocument } from './document';

export type ReceiptOrder = Pick<
  OrderSnapshot,
  'displayNumber' | 'fulfillment' | 'fulfillmentStatus' | 'paymentStatus' | 'submittedAt' | 'quote'
>;
export interface ReceiptOptions {
  columns: number;
  storeName: string;
  timeZone: string;
  promisedAt?: string;
  reprintReason?: string;
  /** Blank handwriting space only; does not collect or calculate a tip. */
  tipLine?: boolean;
  footer?: string;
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
  const amount = (label: string, value: number, bold = false, signed = false) => {
    const formatted = money(value, signed);
    if (formatted.length > doc.columns) throw new RangeError('Amount exceeds receipt width');
    if (!printable(label)) throw new Error('Receipt amount label is required');
    add(label, bold);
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
  if (options.tipLine) add('TIP: __________');
  if (order.fulfillment.note) add(`ORDER NOTE: ${order.fulfillment.note}`);
  if (options.footer) add(options.footer);
  return doc;
}
