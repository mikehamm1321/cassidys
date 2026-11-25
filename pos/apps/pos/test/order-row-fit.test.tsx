import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { CartLine, OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrderEntryScreen } from '../src/order/OrderEntryScreen';
import { memoryOutbox } from '../src/outbox';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import { draftSnapshot } from './fake-hub';

/**
 * R-119 (owner, 2026-11-24: "Yes, fix it"): on a sent order with a payment, the row under the
 * work area has five or six buttons after "86" (Cancel order, Discounts, Lunch specials, Pay,
 * Payment, Done). Measured in a browser at 1024x768 before the fix, Done ended at 1110 px of
 * 1024. With five or more the buttons may shrink to their longest word, in slightly smaller
 * words (U-08's way); with six they then end at 1012 px. A browser measures widths; here the
 * rule and the button count it is written for are pinned.
 */
const menu = cassidysMenu('loc_hub');
const look = readFileSync(join(__dirname, '..', 'src', 'look.css'), 'utf8');
const CROWDED = '.pos-app .pos-corner-order:has(> .ui-button:nth-child(5))';
const block = (selector: string) => {
  const at = look.indexOf(`${selector} {`);
  return at === -1 ? '' : look.slice(at, look.indexOf('}', at));
};

function sentOrder(paymentStatus: OrderSnapshot['paymentStatus']): OrderSnapshot {
  const base = draftSnapshot({ type: 'PICKUP' }, 4) as unknown as OrderSnapshot;
  const line: CartLine = {
    lineId: 'l-sent',
    itemId: 'breadsticks',
    variantId: 'regular',
    quantity: 1,
    modifiers: [],
  };
  return {
    ...base,
    fulfillmentStatus: 'IN_PRODUCTION',
    paymentStatus,
    displayNumber: 5,
    cart: { ...base.cart, lines: [line] },
    quote: { ...QuoteOkSchema.parse(base.quote), subtotalCents: 849, totalCents: 849 },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

function rowFor(order: OrderSnapshot) {
  render(
    <ToastProvider>
      <OrderEntryScreen
        order={localFromSnapshot(order)}
        menu={menu}
        client={createOrderClient(memoryOutbox())}
        sp1
        canPayByCard={false}
        canRecordPayment
        canRefundPayment
        onOrderChanged={vi.fn()}
        onSent={vi.fn()}
        onDone={vi.fn()}
        onDiscarded={vi.fn()}
      />
    </ToastProvider>,
  );
  const row = screen.getByRole('group', { name: 'Order actions' });
  return [...row.children].filter((child) => child.classList.contains('ui-button'));
}

describe('the order row fits a 1024-wide screen however many buttons it has (R-119)', () => {
  it('a sent, part-paid order has six buttons in the row: the crowded rule is written for it', () => {
    const buttons = rowFor(sentOrder('PARTIALLY_PAID'));
    expect(buttons.map((b) => b.textContent.replace(/Esc$/, '').trim())).toEqual([
      'Cancel order',
      'Discounts',
      'Lunch specials',
      'Pay',
      'Payment',
      'Done',
    ]);
    expect(buttons.length).toBeGreaterThanOrEqual(5);
  });

  it('with five or more, no button keeps a fixed width wider than its words, and the words are 17 px', () => {
    const buttons = block(`${CROWDED} > .ui-button`);
    expect(buttons).toMatch(/min-width: min-content;/);
    expect(buttons).toMatch(/font-size: 17px;/);
    expect(buttons).toMatch(/padding-left: var\(--ui-space-xs\);/);
    expect(buttons).toMatch(/padding-right: var\(--ui-space-xs\);/);
    expect(block(`${CROWDED} > .pos-corner-main`)).toMatch(/min-width: 96px;/);
  });

  it('beside an item stepper, with five or more, Finish & pay may take two lines (R-126)', () => {
    // Wave 20: "On hold" made a fifth button; measured at 1024 wide, Finish & pay ended at 1029.
    const flat = look.replace(/\s+/g, ' ');
    const selector =
      '.pos-app .pos-corner:has(.pos-corner-items) .pos-corner-order:has(> .ui-button:nth-child(5)) > .pos-corner-main {';
    const at = flat.indexOf(selector);
    expect(at).toBeGreaterThan(-1);
    expect(flat.slice(at, flat.indexOf('}', at))).toMatch(/min-width: min-content;/);
    // Its words were kept on one line by a rule further down; here they may wrap.
    const words = flat.indexOf(selector.replace(' {', ' .ui-button-label {'));
    expect(words).toBeGreaterThan(-1);
    expect(flat.slice(words, flat.indexOf('}', words))).toMatch(/white-space: normal;/);
  });

  it('an order not yet sent keeps its row of four as it was', () => {
    // The rule starts at a fifth button; the row before sending has four.
    const draft = draftSnapshot({ type: 'PICKUP' }, 2) as unknown as OrderSnapshot;
    expect(rowFor(draft)).toHaveLength(4);
  });
});
