import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { PlannedRun } from '@cassidys/contracts';
import { App } from '../src/App';
import * as api from '../src/api';
vi.mock('../src/api', async (original) => ({
  ...(await original<typeof api>()),
  request: vi.fn(),
  mine: vi.fn(),
  feed: vi.fn(() => ({ close: vi.fn() })),
}));
const session: api.Session = {
  sessionId: 's1',
  deviceId: 'd1',
  locationId: 'l1',
  employee: { id: 'e1', displayName: 'Driver' },
  permissions: ['DELIVERY_DISPATCH'],
  idleTimeoutSeconds: 600,
};
const next: PlannedRun = {
  shiftId: '00000000-0000-4000-8000-0000000000aa',
  employeeId: 'e1',
  driverName: 'Driver',
  version: 1,
  locked: false,
  waitMinutes: 0,
  reason: 'next in line',
  stops: [
    {
      ready: true,
      order: {
        id: '00000000-0000-4000-8000-000000000012',
        revision: 1,
        displayNumber: 12,
        businessDate: '2026-11-14',
        fulfillmentStatus: 'READY',
        paymentStatus: 'UNPAID',
        totalCents: 1500,
        promisedAt: null,
        lineCount: 1,
        note: null,
        customer: {
          name: 'Synthetic Guest',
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
        zone: null,
        location: null,
      },
    },
  ],
};
beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
});
it('clears the planned run from the screen and from storage when the driver locks', async () => {
  localStorage.setItem(api.DEVICE, 'synthetic-device');
  sessionStorage.setItem(api.STAFF, 'synthetic-staff');
  vi.mocked(api.request).mockImplementation((_method, path) =>
    Promise.resolve(path === '/v1/auth/session' ? session : undefined),
  );
  vi.mocked(api.mine).mockResolvedValue({ active: null, next, line: null });
  render(<App />);
  expect(await screen.findByText('Synthetic Guest')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Lock' }));
  expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
  expect(screen.queryByText('Synthetic Guest')).toBeNull();
  expect(screen.queryByText(/1 Test Street/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Start run' })).toBeNull();
  expect(JSON.stringify(localStorage)).not.toMatch(/Synthetic|Test Street/);
  expect(JSON.stringify(sessionStorage)).not.toMatch(/Synthetic|Test Street/);
});
