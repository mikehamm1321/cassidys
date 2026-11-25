import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { PricedOrderSnapshot as OrderSnapshot, OrderSummary } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrdersBoard } from '../src/board/OrdersBoard';
import { FakeHub, draftSnapshot, pricedLine } from './fake-hub';

/**
 * R-120 (owner's screenshot, 2026-11-24): the Orders board's sheet for a finished order has
 * Payment, Receipt, "Cancel order (manager)" and Close in a 480 px panel. They need about
 * 600 px, so they were squeezed: "Payment" ran past its own button's edges and "Cancel order
 * (manager)" broke over three lines. Measured in a browser at 1024x768 with the fix: two rows,
 * every word inside its button, nothing past the panel. A browser measures widths; here the
 * rule and the buttons it is written for are pinned.
 */
const menu = cassidysMenu('loc_hub');
const ID = '019a4b2c-0000-7000-8000-0000000000e1';
const look = readFileSync(join(__dirname, '..', 'src', 'look.css'), 'utf8');
const SHEET = '.pos-app .ui-sheet-panel:has(.pos-board-detail-status) > .ui-sheet-actions';
const block = (selector: string) => {
  const at = look.indexOf(`${selector} {`);
  return at === -1 ? '' : look.slice(at, look.indexOf('}', at));
};

const order: OrderSummary = {
  id: ID,
  revision: 5,
  channel: 'COUNTER',
  fulfillmentStatus: 'COMPLETED',
  paymentStatus: 'PAID',
  displayNumber: 2,
  businessDate: '2026-11-10',
  createdAt: '2026-11-10T16:30:00.000Z',
  updatedAt: '2026-11-10T16:36:00.000Z',
  fulfillmentType: 'PICKUP',
  scheduledAt: null,
  totalCents: 295,
  lineCount: 1,
};

function snapshot(): OrderSnapshot {
  const base = draftSnapshot({ type: 'PICKUP' }, 5) as unknown as OrderSnapshot;
  const line = {
    lineId: 'l-1',
    itemId: 'breadsticks',
    variantId: 'regular',
    quantity: 1,
    modifiers: [],
  };
  return {
    ...base,
    id: ID,
    revision: 5,
    fulfillmentStatus: 'COMPLETED',
    paymentStatus: 'PAID',
    displayNumber: 2,
    cart: { ...base.cart, lines: [line] },
    quote: {
      ...base.quote,
      lines: [pricedLine(menu, line, 269)],
      subtotalCents: 269,
      taxCents: 26,
      totalCents: 295,
    },
  };
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the Orders board's order sheet keeps every button whole (R-120)", () => {
  it('a finished, paid order has four buttons in the sheet, under the status line the rule looks for', async () => {
    hub
      .on('GET', '/v1/orders', { status: 200, body: { orders: [order] } })
      .on('GET', `/v1/orders/${ID}`, { status: 200, body: snapshot() })
      .install();
    render(
      <ToastProvider>
        <OrdersBoard
          refreshKey={0}
          initialFilter="ALL"
          onOpenOrder={vi.fn()}
          onBack={vi.fn()}
          canSeePayments
        />
      </ToastProvider>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /#2/ }));
    const sheet = await screen.findByRole('dialog', { name: /Order #2/ });
    await waitFor(() => {
      expect(within(sheet).queryByText('Loading…')).toBeNull();
    });
    const panel = sheet.querySelector('.ui-sheet-panel');
    expect(panel?.querySelector('.pos-board-detail-status')).not.toBeNull();
    const actions = panel?.querySelector(':scope > .ui-sheet-actions');
    const words = [...(actions?.querySelectorAll('.ui-button') ?? [])].map((b) =>
      b.textContent.trim(),
    );
    expect(words).toEqual(['Payment', 'Receipt', 'Cancel order (manager)', 'Close']);
  });

  it('the buttons go onto a second row instead of being squeezed narrower than their words', () => {
    expect(block(SHEET)).toMatch(/flex-wrap: wrap;/);
    const items = block(`${SHEET} > *`);
    expect(items).toMatch(/flex-shrink: 0;/);
    expect(items).toMatch(/max-width: 100%;/);
    const buttons = block(`${SHEET} .ui-button`);
    expect(buttons).toMatch(/padding-left: var\(--ui-space-md\);/);
    expect(buttons).toMatch(/padding-right: var\(--ui-space-md\);/);
  });
});
