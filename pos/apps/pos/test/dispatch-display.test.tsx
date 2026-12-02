import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { DispatchBoard as Board } from '@cassidys/contracts';
import { DispatchBoard } from '../src/dispatch/DispatchBoard';
import { getDispatchBoard } from '../src/api/dispatch';
import { getDriverRoster } from '../src/api/driver-shifts';
import { openDispatchBoardFeed } from '../src/api/realtime';
import { forgetShopTimeZone, rememberShopTimeZone } from '../src/shell/shopTime';

vi.mock('../src/api/dispatch', () => ({ getDispatchBoard: vi.fn(), sendDispatchCommand: vi.fn() }));
vi.mock('../src/api/driver-shifts', () => ({ getDriverRoster: vi.fn() }));
vi.mock('../src/api/realtime', () => ({ openDispatchBoardFeed: vi.fn() }));

const board = (): Board => ({
  asOf: '2026-11-08T20:00:00Z',
  readyOrders: [
    {
      id: '00000000-0000-4000-8000-000000000001',
      revision: 4,
      displayNumber: 101,
      businessDate: '2026-11-08',
      fulfillmentStatus: 'READY',
      paymentStatus: 'UNPAID',
      totalCents: 2005,
      // 19:55 UTC: 11:55 AM in Los Angeles, 4:55 AM the next morning in Tokyo.
      promisedAt: '2026-11-08T19:55:00Z',
      lineCount: 1,
      note: null,
      customer: {
        name: 'Guest 1',
        phone: { label: 'Mobile', number: '+18315550111' },
        address: {
          label: 'Home',
          line1: '1 Test Street',
          line2: '',
          city: 'Test',
          region: 'CA',
          postalCode: '95076',
          country: 'US',
          instructions: '',
        },
      },
      zone: { id: 'nearby', name: 'Nearby' },
      location: null,
    },
  ],
  runs: [],
  truncated: { orders: false, runs: false },
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getDispatchBoard).mockResolvedValue(board());
  vi.mocked(getDriverRoster).mockResolvedValue({ drivers: [], truncated: false });
  vi.mocked(openDispatchBoardFeed).mockReturnValue({ close: vi.fn() });
});
afterEach(forgetShopTimeZone);

async function openOrder() {
  render(
    <DispatchBoard employeeId="e1" deviceId="device" locationId="location" onBack={vi.fn()} />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Add #101' }));
}

it('shows the due time in the shop zone and the phone as a person reads it', async () => {
  rememberShopTimeZone('America/Los_Angeles');
  await openOrder();
  expect((await screen.findAllByText(/Due 11:55 AM/)).length).toBeGreaterThan(0);
  expect(screen.getAllByText('(831) 555-0111').length).toBeGreaterThan(0);
  expect(screen.queryByText(/\+18315550111/)).toBeNull();
});

it('follows the shop zone, not the terminal, when they differ', async () => {
  rememberShopTimeZone('Asia/Tokyo');
  await openOrder();
  expect((await screen.findAllByText(/Due 4:55 AM/)).length).toBeGreaterThan(0);
});
