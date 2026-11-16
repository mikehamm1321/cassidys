import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DispatchRunDetail } from '@cassidys/contracts';
import { MyRun } from '../src/MyRun';
import * as api from '../src/api';
vi.mock('../src/api', async (original) => ({
  ...(await original<typeof api>()),
  mine: vi.fn(),
  send: vi.fn(),
  feed: vi.fn(),
}));
const session: api.Session = {
  sessionId: 'session',
  deviceId: 'device',
  locationId: 'location',
  employee: { id: 'driver', displayName: 'Driver One' },
  permissions: ['DELIVERY_DISPATCH'],
  idleTimeoutSeconds: 120,
};
const id = '00000000-0000-4000-8000-000000000001',
  orderId = '00000000-0000-4000-8000-000000000002';
function detail(delivered = false): DispatchRunDetail {
  return {
    run: {
      id,
      locationId: 'location',
      shiftId: 'shift',
      employeeId: 'driver',
      version: delivered ? 2 : 1,
      status: 'DEPARTED',
      departedAt: '2026-11-08T10:00:00Z',
      returnedAt: null,
      stops: [{ orderId, position: 1, deliveredAt: delivered ? '2026-11-08T10:10:00Z' : null }],
    },
    orders: [
      {
        id: orderId,
        revision: delivered ? 3 : 2,
        displayNumber: 42,
        businessDate: '2026-11-08',
        fulfillmentStatus: delivered ? 'DELIVERED' : 'OUT_FOR_DELIVERY',
        paymentStatus: 'UNPAID',
        totalCents: 1899,
        promisedAt: null,
        lineCount: 1,
        note: 'Leave at side door',
        customer: {
          name: 'Synthetic Guest',
          phone: { number: '+18315550100', label: 'Mobile' },
          address: {
            label: 'Home',
            line1: '1 A&B Street',
            line2: 'Unit 2',
            city: 'Test',
            region: 'CA',
            postalCode: '95076',
            country: 'US',
            instructions: 'Ring bell',
          },
        },
        zone: null,
        location: null,
      },
    ],
  };
}
// /dispatch/mine now answers { active, next, line }; these tests are about the active run.
const assigned = (active: DispatchRunDetail | null) => ({ active, next: null, line: null });
let refresh: () => void;
beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  sessionStorage.setItem(api.STAFF, 'synthetic-session');
  vi.mocked(api.mine).mockResolvedValue(assigned(detail()));
  vi.mocked(api.send).mockResolvedValue({ runId: id, version: 2 });
  vi.mocked(api.feed).mockImplementation((_location, changed) => {
    refresh = changed;
    return { close: vi.fn() };
  });
});
const view = () => render(<MyRun session={session} />);
it('refreshes the run revision after cash collection so delivery confirmation stays current', async () => {
  render(<MyRun session={{ ...session, permissions: ['DELIVERY_DISPATCH', 'CASH_COLLECT'] }} />);
  await screen.findByText('Synthetic Guest');
  expect(vi.mocked(api.feed).mock.calls[0]?.[3]).toEqual(['dispatch', 'money']);
  const updated = detail();
  const order = updated.orders[0];
  if (!order) throw new Error('Missing fixture order');
  updated.orders[0] = { ...order, revision: 3, paymentStatus: 'PAID' };
  vi.mocked(api.mine).mockResolvedValue(assigned(updated));
  act(() => {
    refresh();
  });
  await waitFor(() => {
    expect(api.mine).toHaveBeenCalledTimes(2);
  });
});
async function reviewDelivery() {
  fireEvent.click(await screen.findByRole('button', { name: 'Mark #42 delivered' }));
}
it('requires a failure reason and recovers the identical report after a lost reply and reload', async () => {
  vi.mocked(api.send).mockRejectedValueOnce(
    new api.HubError(0, 'NETWORK', 'Hub unreachable', true),
  );
  const first = view();
  fireEvent.click(await screen.findByRole('button', { name: 'Report problem with #42' }));
  expect(
    screen.getByRole('button', { name: 'Confirm failure report' }).hasAttribute('disabled'),
  ).toBe(true);
  fireEvent.change(screen.getByLabelText('Reason'), {
    target: { value: '  No answer at the door  ' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm failure report' }));
  await screen.findByText('Saved on this phone. Sends when you are back at the shop.');
  const saved = vi.mocked(api.send).mock.calls[0]?.[0];
  expect(saved?.command).toEqual({
    type: 'REPORT_FAILURE',
    runId: id,
    expectedVersion: 1,
    orderId,
    expectedRevision: 2,
    reason: 'No answer at the door',
  });
  first.unmount();
  // Reopened in reach of the hub: the saved report goes by itself, identical.
  view();
  await waitFor(() => {
    expect(api.send).toHaveBeenCalledTimes(2);
  });
  expect(vi.mocked(api.send).mock.calls[1]?.[0]).toEqual(saved);
});
it('blocks failed stops until manager resolution and hides resolved contact details', async () => {
  const failed = detail();
  failed.run.stops = [
    {
      orderId,
      position: 1,
      deliveredAt: null,
      failure: { reportedAt: '2026-11-08T10:10:00Z', reason: 'No answer' },
    },
  ];
  vi.mocked(api.mine).mockResolvedValue(assigned(failed));
  view();
  await screen.findByText('No answer');
  expect(screen.queryByRole('button', { name: 'Mark #42 delivered' })).toBeNull();
  expect(screen.queryByRole('button', { name: /retry delivery|cancel delivery/i })).toBeNull();
  expect(screen.getByRole('button', { name: 'Return to shop' }).hasAttribute('disabled')).toBe(
    true,
  );
  failed.run.stops = failed.run.stops.map((s) => ({
    ...s,
    resolution: { outcome: 'RETRY', resolvedAt: '2026-11-08T10:15:00Z', reason: 'Ready' },
  }));
  vi.mocked(api.mine).mockResolvedValue(assigned({ ...failed }));
  await act(async () => {
    refresh();
    await Promise.resolve();
  });
  await screen.findByText('Retry authorized by manager');
  expect(screen.queryByText('Synthetic Guest')).toBeNull();
  expect(screen.queryByText('Leave at side door')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Navigate in Google Maps' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Return to shop' }).hasAttribute('disabled')).toBe(
    false,
  );
});
it('clears stale contacts before fallible cleanup when a report conflicts with manager resolution', async () => {
  vi.mocked(api.send).mockRejectedValueOnce(
    new api.HubError(409, 'CONFLICT', 'Run changed', false),
  );
  view();
  fireEvent.click(await screen.findByRole('button', { name: 'Report problem with #42' }));
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'No answer' } });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
    throw new Error('Storage blocked');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm failure report' }));
  await screen.findByText('Could not update saved request. Keep it for recovery and retry.');
  expect(screen.queryByText('Synthetic Guest')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Navigate in Google Maps' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Send now' })).toBeTruthy();
});
it('shows only my assigned contact, safe address navigation and hub money; return waits for delivery', async () => {
  view();
  await screen.findByText('Synthetic Guest');
  expect(screen.getByText('Collect $18.99')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Call (831) 555-0100' }).getAttribute('href')).toBe(
    'tel:+18315550100',
  );
  const href = screen.getByRole('link', { name: 'Navigate in Google Maps' }).getAttribute('href');
  expect(new URL(href ?? '').searchParams.get('destination')).toBe(
    '1 A&B Street, Unit 2, Test, CA, 95076, US',
  );
  expect(href).not.toContain('Synthetic');
  expect(screen.getByRole('button', { name: 'Return to shop' }).hasAttribute('disabled')).toBe(
    true,
  );
  expect(screen.queryByRole('button', { name: /cash|paid|depart/i })).toBeNull();
});
it('requires explicit confirmation and preserves exact command after a lost response and remount', async () => {
  vi.mocked(api.send).mockRejectedValueOnce(
    new api.HubError(0, 'NETWORK', 'Hub unreachable', true),
  );
  const first = view();
  await reviewDelivery();
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm delivery' }));
  await screen.findByText('Saved on this phone. Sends when you are back at the shop.');
  const saved = vi.mocked(api.send).mock.calls[0]?.[0];
  expect(saved?.command).toEqual({
    type: 'DELIVER',
    runId: id,
    expectedVersion: 1,
    orderId,
    expectedRevision: 2,
  });
  expect(JSON.stringify(localStorage)).not.toMatch(/Synthetic Guest|A&B Street|1831555/);
  first.unmount();
  vi.mocked(api.mine).mockResolvedValue(assigned(detail(true)));
  // Reopened in reach of the hub: the saved delivery goes by itself, identical.
  view();
  await waitFor(() => {
    expect(api.send).toHaveBeenCalledTimes(2);
  });
  expect(vi.mocked(api.send).mock.calls[1]?.[0]).toEqual(saved);
  await screen.findByText('Delivered');
  expect(localStorage.length).toBe(0);
});
it('refuses sending when persistence fails', async () => {
  view();
  await reviewDelivery();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('disk full');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm delivery' }));
  await screen.findByText(/Could not save/);
  expect(api.send).not.toHaveBeenCalled();
});
it('does not silently accept changed revisions under an open confirmation', async () => {
  view();
  await reviewDelivery();
  const changed = detail();
  changed.run.version = 3;
  vi.mocked(api.mine).mockResolvedValue(assigned(changed));
  await act(async () => {
    refresh();
    await Promise.resolve();
  });
  expect(screen.getByRole('button', { name: 'Confirm delivery' }).hasAttribute('disabled')).toBe(
    true,
  );
  expect(api.send).not.toHaveBeenCalled();
});
it('clears contacts after return and sends no financial fields', async () => {
  vi.mocked(api.mine).mockResolvedValue(assigned(detail(true)));
  view();
  fireEvent.click(await screen.findByRole('button', { name: 'Return to shop' }));
  vi.mocked(api.mine).mockResolvedValue(assigned(null));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm return' }));
  await screen.findByText('No active run assigned.');
  expect(screen.queryByText('Synthetic Guest')).toBeNull();
  expect(vi.mocked(api.send).mock.calls[0]?.[0].command).toEqual({
    type: 'RETURN',
    runId: id,
    expectedVersion: 2,
  });
});
it('purges PII on denial even if a newer read has succeeded', async () => {
  view();
  await screen.findByText('Synthetic Guest');
  let reject!: (reason: Error) => void;
  vi.mocked(api.mine).mockImplementationOnce(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  act(() => {
    refresh();
  });
  await act(async () => {
    refresh();
    await Promise.resolve();
  });
  await act(async () => {
    reject(new api.HubError(403, 'DENIED', 'Permission denied'));
    await Promise.resolve();
  });
  expect(screen.queryByText('Synthetic Guest')).toBeNull();
});
it('keeps an acknowledged request for recovery when the screen unmounts first', async () => {
  let resolve!: (value: { runId: string; version: number }) => void;
  vi.mocked(api.send).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const mounted = view();
  await reviewDelivery();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm delivery' }));
  mounted.unmount();
  await act(async () => {
    resolve({ runId: id, version: 2 });
    await Promise.resolve();
  });
  expect(localStorage.length).toBe(1);
});
it('removes returned-run contacts even when clearing the local saved request fails', async () => {
  vi.mocked(api.mine).mockResolvedValue(assigned(detail(true)));
  view();
  fireEvent.click(await screen.findByRole('button', { name: 'Return to shop' }));
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
    throw new Error('storage unavailable');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm return' }));
  await screen.findByText('Saved change needs local recovery. Retry to confirm it.');
  expect(screen.queryByText('Synthetic Guest')).toBeNull();
  expect(screen.queryByText(/A&B Street/)).toBeNull();
  expect(localStorage.length).toBe(1);
});
