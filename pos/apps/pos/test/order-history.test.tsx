import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type {
  CustomerOrderHistory,
  PricedOrderSnapshot as OrderSnapshot,
  RepeatPreview,
} from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { OrderHistorySheet } from '../src/customers/OrderHistorySheet';
import { getCustomerOrders, getRepeatPreview } from '../src/api/order-history';
import { ApiError } from '../src/api';
import { localFromSnapshot } from '../src/sync';
import { forgetShopTimeZone, rememberShopTimeZone } from '../src/shell/shopTime';
import { draftSnapshot, pricedLine } from './fake-hub';

vi.mock('../src/api/order-history', () => ({
  getCustomerOrders: vi.fn(),
  getRepeatPreview: vi.fn(),
}));
const customerId = '11111111-1111-4111-8111-111111111111';
const sourceId = '22222222-2222-4222-8222-222222222222';
const snapshot = {
  ...draftSnapshot({ type: 'PICKUP' }, 2),
  customer: {
    customerId,
    customerVersion: 1,
    name: 'Test Customer',
    flags: [],
  },
} as unknown as OrderSnapshot;
const order = localFromSnapshot(snapshot);
const line = {
  lineId: 'repeat-1',
  itemId: 'breadsticks',
  variantId: 'regular',
  quantity: 2,
  modifiers: [],
  note: 'Extra crispy',
};
const history: CustomerOrderHistory = {
  orders: [
    {
      id: sourceId,
      revision: 3,
      displayNumber: 7,
      businessDate: '2026-11-07',
      createdAt: '2026-11-07T18:00:00Z',
      submittedAt: '2026-11-07T18:01:00Z',
      fulfillmentType: 'PICKUP',
      fulfillmentStatus: 'COMPLETED',
      totalCents: 1698,
      lines: [{ name: 'Breadsticks', variant: 'Regular', quantity: 2 }],
    },
  ],
  nextCursor: { createdAt: '2026-11-07T18:00:00.123456Z', id: sourceId },
};
const preview: RepeatPreview = {
  sourceOrderId: sourceId,
  sourceRevision: 3,
  targetOrderId: order.id,
  targetRevision: 2,
  menuVersionId: snapshot.menuVersionId,
  previewHash: 'a'.repeat(64),
  cart: { lines: [line], couponCodes: [], declinedComplimentary: [] },
  previousQuote: {
    ...snapshot.quote,
    totalCents: 1698,
    subtotalCents: 1698,
    lines: [pricedLine(cassidysMenu('loc_hub'), line, 849)],
  },
  quote: {
    ...snapshot.quote,
    totalCents: 1898,
    subtotalCents: 1898,
    lines: [pricedLine(cassidysMenu('loc_hub'), line, 949)],
  },
  totalChangeCents: 200,
  lineChanges: [{ lineId: 'repeat-1', previousCents: 1698, currentCents: 1898, changeCents: 200 }],
  notices: ['Previous discounts are not carried over.'],
};
beforeEach(() => {
  vi.resetAllMocks();
  sessionStorage.clear();
  vi.mocked(getCustomerOrders).mockResolvedValue(history);
  vi.mocked(getRepeatPreview).mockResolvedValue(preview);
});
const mount = (selectedOrder = order) => {
  const onConfirm = vi.fn().mockResolvedValue(true),
    onClose = vi.fn();
  const props = { order: selectedOrder, onConfirm, onClose };
  return { ...render(<OrderHistorySheet {...props} />), props, onConfirm, onClose };
};
const review = async () => {
  fireEvent.click(await screen.findByRole('button', { name: 'Repeat last order' }));
  await screen.findByRole('heading', { name: 'Review repeat' });
};

describe('customer order history and repeat review', () => {
  it('lists an order taken ahead before it has a number, by its day and time (Q-79)', async () => {
    rememberShopTimeZone('America/Los_Angeles');
    const source = history.orders[0];
    if (source === undefined) throw new Error('no history order');
    vi.mocked(getCustomerOrders).mockResolvedValueOnce({
      orders: [
        {
          ...source,
          displayNumber: null,
          businessDate: null,
          scheduledAt: '2026-11-22T02:00:00.000Z',
          fulfillmentStatus: 'ACCEPTED',
        },
      ],
      nextCursor: null,
    });
    mount();
    expect(await screen.findByText('Order for Sat Nov 21, 6:00 PM')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Review order Sat 6:00 PM' })).toBeTruthy();
    expect(screen.queryByText(/#null|#—/)).toBeNull();
    forgetShopTimeZone();
  });

  it('passes the exact cursor to the next page and labels cancellations without permitting repeat', async () => {
    vi.mocked(getCustomerOrders)
      .mockResolvedValueOnce(history)
      .mockResolvedValueOnce({
        orders: [
          {
            ...(history.orders[0] ??
              (() => {
                throw new Error('Missing history fixture');
              })()),
            id: '33333333-3333-4333-8333-333333333333',
            displayNumber: 6,
            fulfillmentStatus: 'CANCELLED',
          },
        ],
        nextCursor: null,
      });
    mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Load older orders' }));
    await screen.findByText(/Canceled/);
    expect(getCustomerOrders).toHaveBeenLastCalledWith(
      customerId,
      history.nextCursor,
      expect.any(AbortSignal),
    );
    expect(screen.queryByRole('button', { name: 'Review order 6' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Review order 7' })).toBeTruthy();
  });
  it('shows the hub comparison and notes, and sends exactly one reviewed event on explicit confirmation', async () => {
    const view = mount();
    await review();
    expect(view.onConfirm).not.toHaveBeenCalled();
    expect(screen.getByText('Total change: +$2.00')).toBeTruthy();
    expect(screen.getByText('Extra crispy')).toBeTruthy();
    expect(screen.getByText('Previous discounts are not carried over.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm repeat' }));
    await waitFor(() => {
      expect(view.onClose).toHaveBeenCalledOnce();
    });
    expect(view.onConfirm).toHaveBeenCalledExactlyOnceWith({
      type: 'PreviousOrderRepeated',
      sourceOrderId: sourceId,
      sourceRevision: 3,
      menuVersionId: preview.menuVersionId,
      previewHash: preview.previewHash,
      cart: preview.cart,
    });
  });
  // Owner 2026-11-24, about free ranch: "Remove from everything except the delivery receipts".
  it('shows no free item in either quote of the comparison; fees and discounts stay', async () => {
    const free = (quantity: number, sources?: { lineId: string; quantity: number }[]) => ({
      ruleId: 'ranch',
      label: 'Ranch',
      quantity,
      declined: false,
      reasons: ['with the order'],
      ...(sources === undefined ? {} : { sources }),
    });
    const fee = { kind: 'DELIVERY' as const, label: 'Delivery fee', cents: 700, taxable: true };
    vi.mocked(getRepeatPreview).mockResolvedValue({
      ...preview,
      // The earlier order was stored before the quote named its lines.
      previousQuote: { ...preview.previousQuote, complimentary: [free(3)], fees: [fee] },
      quote: {
        ...preview.quote,
        complimentary: [free(2, [{ lineId: 'repeat-1', quantity: 2 }])],
        fees: [fee],
      } as RepeatPreview['quote'],
    });
    mount();
    await review();
    const comparison = screen.getByRole('region', { name: 'Repeat comparison' });
    expect(comparison.textContent).not.toMatch(/Included|Ranch|free/i);
    for (const title of ['Previous order', 'Current order']) {
      const card = screen.getByRole('region', { name: title });
      expect(card.textContent).toContain('Delivery fee: $7.00');
      expect(card.querySelectorAll('small')).toHaveLength(1);
    }
  });
  it('keeps unavailable selections visible and blocks confirmation', async () => {
    vi.mocked(getRepeatPreview).mockResolvedValue({
      ...preview,
      quote: {
        ok: false,
        errors: [
          { code: 'ITEM_UNAVAILABLE', message: 'Breadsticks are unavailable', suggestions: [] },
        ],
      },
      totalChangeCents: null,
    });
    mount();
    await review();
    expect(screen.getByText('Breadsticks are unavailable')).toBeTruthy();
    expect(screen.getByText('Extra crispy')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm repeat' })).toBeNull();
  });
  it('uses the full hub kitchen label without duplicating its size or variant', async () => {
    const value = structuredClone(preview);
    if (!value.quote.ok || !value.quote.lines[0]) throw new Error('Missing priced fixture');
    value.quote.lines[0].kitchen.name = 'Bread Sticks';
    vi.mocked(getRepeatPreview).mockResolvedValue(value);
    mount();
    await review();
    expect(screen.getByText('2 × Bread Sticks')).toBeTruthy();
    expect(screen.queryByText('2 × Regular Bread Sticks')).toBeNull();
  });
  it('offers recovery after hub failure and shows an empty history', async () => {
    vi.mocked(getCustomerOrders)
      .mockRejectedValueOnce(new ApiError(0, 'NETWORK', 'Cannot reach the hub'))
      .mockResolvedValueOnce({ orders: [], nextCursor: null });
    mount();
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Retry history' }));
    await screen.findByText('No submitted orders for this customer yet.');
  });
  it('permits viewing history while a nonempty or queued draft cannot repeat', async () => {
    mount({ ...order, queued: 1, cart: preview.cart });
    await screen.findByText(/Order #7/);
    expect(screen.getByRole('button', { name: 'Repeat last order' }).hasAttribute('disabled')).toBe(
      true,
    );
    expect(screen.getByText(/Use an empty draft/)).toBeTruthy();
  });
  it('requires a fresh preview after a rejected confirmation', async () => {
    const view = mount();
    view.onConfirm.mockResolvedValue(false);
    await review();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm repeat' }));
    await screen.findByRole('button', { name: 'Review again' });
    expect(screen.queryByRole('button', { name: 'Confirm repeat' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Review again' }));
    await screen.findByRole('button', { name: 'Confirm repeat' });
    expect(getRepeatPreview).toHaveBeenCalledTimes(2);
  });
  it('ignores preview replies from a changed target revision', async () => {
    let finish!: (value: RepeatPreview) => void;
    vi.mocked(getRepeatPreview).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const view = mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Repeat last order' }));
    await waitFor(() => {
      expect(getRepeatPreview).toHaveBeenCalledOnce();
    });
    view.rerender(
      <OrderHistorySheet {...view.props} order={{ ...order, nextExpectedRevision: 3 }} />,
    );
    await act(async () => {
      finish(preview);
      await Promise.resolve();
    });
    expect(screen.queryByRole('button', { name: 'Confirm repeat' })).toBeNull();
    expect(view.onConfirm).not.toHaveBeenCalled();
  });
  it('ignores a preview arriving after sign-out', async () => {
    sessionStorage.setItem('cassidys.pos.staffToken', 'initial-session');
    let finish!: (value: RepeatPreview) => void;
    vi.mocked(getRepeatPreview).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const view = mount();
    fireEvent.click(await screen.findByRole('button', { name: 'Repeat last order' }));
    await waitFor(() => {
      expect(getRepeatPreview).toHaveBeenCalledOnce();
    });
    sessionStorage.clear();
    await act(async () => {
      finish(preview);
      await Promise.resolve();
    });
    expect(screen.queryByRole('button', { name: 'Confirm repeat' })).toBeNull();
    expect(view.onConfirm).not.toHaveBeenCalled();
  });
  it('blocks a second confirmation while the first is still pending', async () => {
    const view = mount();
    let finish!: (value: boolean) => void;
    view.onConfirm.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await review();
    const confirm = screen.getByRole('button', { name: 'Confirm repeat' });
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(view.onConfirm).toHaveBeenCalledOnce();
    await act(async () => {
      finish(true);
      await Promise.resolve();
    });
    expect(view.onClose).toHaveBeenCalledOnce();
  });
});
