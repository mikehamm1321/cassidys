import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type { PricedOrderSnapshot as OrderSnapshot, OrderSummary } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrdersBoard } from '../src/board/OrdersBoard';
import { FakeHub, draftSnapshot, pricedLine } from './fake-hub';

/**
 * Owner 2026-11-22 (Q-78): salads, sides and drinks are not on kitchen tickets; they "be on
 * the screen up front while on hold till the customer comes to pick it up so that the cashier
 * can see it". The hub sends the list (`counterItems`); the board shows it.
 *
 * Owner 2026-11-24, about free ranch: "Remove from everything except the delivery receipts".
 * The hub no longer lists free items; an entry marked `free` (a hub not yet updated) is not
 * shown either. A Ranch that was bought is a side like any other.
 */
const menu = cassidysMenu('loc_hub');
const COUNTER = [
  { quantity: 2, name: 'Salad', details: ['Ranch'] },
  { quantity: 1, name: '2 Liter Soda', details: ['Coke'] },
  { quantity: 1, name: 'Ranch' },
  // What a hub of the day before would still send: never shown.
  { quantity: 2, name: 'Ranch', free: true },
];
const SHOWN = '2× Salad (Ranch), 1× 2 Liter Soda (Coke), 1× Ranch';
const TEXT = `Add at the counter: ${SHOWN}`;

function summary(over: Partial<OrderSummary> & { id: string }): OrderSummary {
  return {
    revision: 3,
    channel: 'COUNTER',
    fulfillmentStatus: 'READY',
    paymentStatus: 'UNPAID',
    displayNumber: 1,
    businessDate: '2026-11-22',
    createdAt: '2026-11-22T18:00:00.000Z',
    updatedAt: '2026-11-22T18:05:00.000Z',
    fulfillmentType: 'PICKUP',
    scheduledAt: null,
    totalCents: 2457,
    lineCount: 2,
    ...over,
  };
}
const WAITING = summary({ id: 'o-wait', displayNumber: 21, counterItems: COUNTER });
const DRIVER = summary({
  id: 'o-driver',
  displayNumber: 22,
  fulfillmentType: 'DELIVERY',
  fulfillmentStatus: 'IN_PRODUCTION',
  counterItems: [{ quantity: 1, name: 'Ranch', free: true }],
});
const PIZZA_ONLY = summary({ id: 'o-pizza', displayNumber: 23 });
const GONE = summary({
  id: 'o-gone',
  displayNumber: 24,
  fulfillmentStatus: 'PICKED_UP',
  counterItems: COUNTER,
});

function snapshotFor(s: OrderSummary): OrderSnapshot {
  const base = draftSnapshot({ type: s.fulfillmentType }, s.revision) as unknown as OrderSnapshot;
  const line = {
    lineId: 'l-1',
    itemId: 'salad',
    variantId: 'regular',
    quantity: 2,
    modifiers: [],
  };
  const priced = pricedLine(menu, line, 1958);
  return {
    ...base,
    id: s.id,
    fulfillmentStatus: s.fulfillmentStatus,
    displayNumber: s.displayNumber,
    cart: { ...base.cart, lines: [line] },
    quote: { ...base.quote, lines: [priced], subtotalCents: 1958, taxCents: 191, totalCents: 2149 },
  };
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  hub.on('GET', '/v1/orders', {
    status: 200,
    body: { orders: [WAITING, DRIVER, PIZZA_ONLY, GONE] },
  });
  for (const s of [WAITING, DRIVER, PIZZA_ONLY, GONE])
    hub.on('GET', `/v1/orders/${s.id}`, { status: 200, body: snapshotFor(s) });
  hub.install();
  render(
    <ToastProvider>
      <OrdersBoard refreshKey={0} initialFilter="ALL" onOpenOrder={vi.fn()} onBack={vi.fn()} />
    </ToastProvider>,
  );
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});
const row = (n: number) =>
  screen.findByRole('button', { name: new RegExp(`^Order #${String(n)},`) });

describe('the counter list on the orders board (Q-78)', () => {
  it('shows what to add at the counter on the row, without opening the order', async () => {
    const waiting = await row(21);
    expect(waiting.textContent).toContain(TEXT);
    expect(waiting.getAttribute('aria-label')).toContain(`add at the counter: ${SHOWN}`);
    // Neither the row nor its spoken name mentions a free item.
    expect(waiting.textContent).not.toMatch(/free|2× Ranch/i);
    expect(waiting.getAttribute('aria-label')).not.toMatch(/free|2× Ranch/i);
  });

  it('shows nothing for a delivery whose only counter entry is free ranch', async () => {
    const driver = await row(22);
    expect(driver.textContent).not.toContain('Add at the counter');
    expect(driver.textContent).not.toMatch(/Ranch|free/i);
    expect(driver.getAttribute('aria-label')).not.toMatch(/add at the counter|ranch|free/i);
    // Nor in its sheet.
    fireEvent.click(driver);
    await screen.findByRole('dialog');
    expect(screen.queryByRole('region', { name: 'Add at the counter' })).toBeNull();
  });

  it('shows nothing for an order with nothing to add, or one already handed over', async () => {
    expect((await row(23)).textContent).not.toContain('Add at the counter');
    expect((await row(24)).textContent).not.toContain('Add at the counter');
  });

  it("lists them in the order's sheet, one a line", async () => {
    fireEvent.click(await row(21));
    const list = await screen.findByRole('region', { name: 'Add at the counter' });
    expect(
      within(list)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['2× Salad (Ranch)', '1× 2 Liter Soda (Coke)', '1× Ranch']);
    expect(list.textContent).not.toMatch(/free/i);
  });
});
