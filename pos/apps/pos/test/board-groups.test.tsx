import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { OrderSummary } from '@cassidys/contracts';
import { ToastProvider } from '@cassidys/ui';
import { OrdersBoard } from '../src/board/OrdersBoard';
import { businessToday, formatBusinessDate, groupByBusinessDay } from '../src/board/businessDay';
import { forgetShopTimeZone } from '../src/shell/shopTime';
import { FakeHub } from './fake-hub';

function summary(over: Partial<OrderSummary> & { id: string }): OrderSummary {
  return {
    revision: 3,
    channel: 'COUNTER',
    fulfillmentStatus: 'ACCEPTED',
    paymentStatus: 'UNPAID',
    displayNumber: 1,
    businessDate: '2026-11-15',
    createdAt: '2026-11-15T18:00:00.000Z',
    updatedAt: '2026-11-15T18:05:00.000Z',
    fulfillmentType: 'PICKUP',
    scheduledAt: null,
    totalCents: 987,
    lineCount: 1,
    scheduleTimeZone: 'America/Los_Angeles',
    ...over,
  };
}

// Sunday 2026-11-15, noon in Los Angeles.
const NOW = new Date('2026-11-15T20:00:00.000Z');

describe('business day helpers', () => {
  it('counts the day from the 4 AM cutoff, in the shop zone', () => {
    // 10:30 UTC is 02:30 in Los Angeles: still the 14th's business day.
    expect(businessToday(new Date('2026-11-15T10:30:00.000Z'), 'America/Los_Angeles')).toBe(
      '2026-11-14',
    );
    expect(businessToday(NOW, 'America/Los_Angeles')).toBe('2026-11-15');
    // The same instant is already the 16th in Tokyo.
    expect(businessToday(NOW, 'Asia/Tokyo')).toBe('2026-11-16');
  });

  it('writes a business date as a weekday and day, whatever zone the terminal is in', () => {
    expect(formatBusinessDate('2026-11-13')).toBe('Fri, Nov 13');
    expect(formatBusinessDate('not a date')).toBe('not a date');
  });

  it('splits today from earlier days, keeps the hub order and drops nothing', () => {
    const a = summary({ id: 'a', businessDate: '2026-11-13' });
    const b = summary({ id: 'b' });
    const c = summary({ id: 'c', businessDate: null });
    const d = summary({ id: 'd', businessDate: '2026-11-14' });
    const groups = groupByBusinessDay([a, b, c, d], '2026-11-15');
    expect(groups.today.map((o) => o.id)).toEqual(['b', 'c']);
    expect(groups.earlier.map((o) => o.id)).toEqual(['a', 'd']);
  });

  it('puts a sent order that was never numbered under its scheduled day, not today forever', () => {
    const unnumbered = { displayNumber: null, businessDate: null } as const;
    // Saturday 14th 6 PM: its day came and went without a number.
    const missed = summary({ id: 'm', ...unnumbered, scheduledAt: '2026-11-15T02:00:00.000Z' });
    // Tonight, and Tuesday: still today's board.
    const tonight = summary({ id: 't', ...unnumbered, scheduledAt: '2026-11-16T02:00:00.000Z' });
    const ahead = summary({ id: 'a', ...unnumbered, scheduledAt: '2026-11-18T02:00:00.000Z' });
    // A draft has no day of its own yet.
    const draft = summary({
      id: 'd',
      ...unnumbered,
      fulfillmentStatus: 'DRAFT',
      scheduledAt: '2026-11-15T02:00:00.000Z',
    });
    const groups = groupByBusinessDay([missed, tonight, ahead, draft], '2026-11-15');
    expect(groups.earlier.map((o) => o.id)).toEqual(['m']);
    expect(groups.today.map((o) => o.id)).toEqual(['t', 'a', 'd']);
  });
});

describe('the orders board groups by business day', () => {
  let hub: FakeHub;
  beforeEach(() => {
    hub = new FakeHub();
  });
  afterEach(() => {
    delete (globalThis as { fetch?: unknown }).fetch;
    forgetShopTimeZone();
  });

  const TODAY = summary({ id: 'o-today', displayNumber: 1 });
  const OLD = summary({
    id: 'o-old',
    displayNumber: 1,
    fulfillmentStatus: 'IN_PRODUCTION',
    businessDate: '2026-11-13',
  });
  const OLD_DONE = summary({
    id: 'o-old-done',
    displayNumber: 2,
    fulfillmentStatus: 'COMPLETED',
    paymentStatus: 'PAID',
    businessDate: '2026-11-13',
  });
  const TODAY_DELIVERY = summary({
    id: 'o-del',
    displayNumber: 3,
    fulfillmentType: 'DELIVERY',
    scheduledAt: '2026-11-15T23:30:00.000Z',
  });

  function mount(orders: OrderSummary[]) {
    hub.on('GET', '/v1/orders', (call) => {
      const url = new URL(call.url, 'http://hub');
      const query = url.searchParams.get('status');
      const statuses = query === null || query === '' ? [] : query.split(',');
      const scheduled = url.searchParams.get('scheduled');
      return {
        status: 200,
        body: {
          orders: orders.filter(
            (o) =>
              (statuses.length === 0 || statuses.includes(o.fulfillmentStatus)) &&
              (scheduled === 'ONLY'
                ? o.scheduledAt !== null
                : scheduled === 'NONE'
                  ? o.scheduledAt === null
                  : true),
          ),
        },
      };
    });
    hub.install();
    return render(
      <ToastProvider>
        <OrdersBoard refreshKey={0} onOpenOrder={vi.fn()} onBack={vi.fn()} now={() => NOW} />
      </ToastProvider>,
    );
  }
  const list = () => screen.getByRole('list', { name: 'Orders' });
  const rows = () => within(list()).queryAllByRole('button');
  const rowAt = (i: number): HTMLElement => {
    const row = rows()[i];
    if (row === undefined) throw new Error(`No row ${String(i)}`);
    return row;
  };
  const chip = (group: string, label: string) =>
    within(screen.getByRole('group', { name: group })).getByRole('button', { name: label });

  it('puts today first, then a separate "From earlier days" section with each date and the note', async () => {
    mount([OLD, TODAY]);
    await waitFor(() => {
      expect(rows()).toHaveLength(2);
    });
    // The hub listed the old one first; today still comes first.
    expect(rows().map((r) => r.getAttribute('aria-label'))).toEqual([
      'Order #1, Pickup, Accepted, unpaid, $9.87',
      'Order #1, Pickup, In the kitchen, unpaid, $9.87',
    ]);
    const headings = within(list())
      .getAllByRole('heading')
      .map((h) => h.textContent);
    expect(headings).toEqual(['Today', 'From earlier days']);
    expect(
      screen.getByText(
        'These were never finished. Finish or cancel them so the day can be closed.',
      ),
    ).toBeTruthy();
    // Only the earlier row carries its date, and a screen reader is pointed at it too.
    const earlierRow = rowAt(1);
    const date = within(earlierRow).getByText('Fri, Nov 13');
    expect(earlierRow.getAttribute('aria-describedby')).toBe(date.id);
    expect(within(rowAt(0)).queryByText(/Fri|Nov 1[0-9]$/)).toBeNull();
  });

  it('shows no group headings when every order is from today', async () => {
    mount([TODAY, TODAY_DELIVERY]);
    await waitFor(() => {
      expect(rows()).toHaveLength(2);
    });
    expect(within(list()).queryAllByRole('heading')).toHaveLength(0);
  });

  it('leaves out the "never finished" note when the earlier orders are all finished', async () => {
    mount([TODAY, OLD_DONE]);
    fireEvent.click(chip('Status', 'All'));
    await waitFor(() => {
      expect(rows()).toHaveLength(2);
    });
    expect(screen.getByRole('heading', { name: 'From earlier days' })).toBeTruthy();
    expect(screen.queryByText(/never finished/)).toBeNull();
  });

  it('keeps every filter working across both groups', async () => {
    mount([OLD, TODAY, TODAY_DELIVERY, OLD_DONE]);
    await waitFor(() => {
      expect(rows()).toHaveLength(3); // Open: two accepted, and the old one in the kitchen
    });
    fireEvent.click(chip('Type', 'Delivery'));
    expect(rows().map((r) => r.textContent.slice(0, 2))).toEqual(['#3']);
    fireEvent.click(chip('Type', 'All types'));
    fireEvent.click(chip('Time', 'Scheduled'));
    await waitFor(() => {
      expect(rows().map((r) => r.textContent.slice(0, 2))).toEqual(['#3']);
    });
    fireEvent.click(chip('Time', 'Now'));
    await waitFor(() => {
      expect(rows()).toHaveLength(2);
    });
    fireEvent.click(chip('Time', 'Any time'));
    fireEvent.click(chip('Status', 'Done'));
    await waitFor(() => {
      expect(rows().map((r) => r.textContent.slice(0, 2))).toEqual(['#2']);
    });
    fireEvent.click(chip('Status', 'All'));
    await waitFor(() => {
      expect(rows()).toHaveLength(4);
    });
    expect(chip('Status', 'All').getAttribute('aria-pressed')).toBe('true');
    expect(chip('Time', 'Any time').getAttribute('aria-pressed')).toBe('true');
    expect(chip('Type', 'All types').getAttribute('aria-pressed')).toBe('true');
  });

  it('shows the schedule in the shop zone, not the terminal zone', async () => {
    mount([TODAY_DELIVERY]);
    // 23:30 UTC is 3:30 PM in Los Angeles, whatever this machine is set to.
    await screen.findByText(/for 3:30 PM · Nov 15, 2026/);
  });
});
