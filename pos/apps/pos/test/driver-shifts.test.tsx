import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DriverShifts } from '../src/drivers/DriverShifts';
import { getDriverRoster, getDriverShift, sendDriverCommand } from '../src/api/driver-shifts';
import { openDispatchFeed } from '../src/api/realtime';
import { ApiError } from '../src/api/request';
import { driverPendingKey, readDriverPending } from '../src/drivers/pending';

vi.mock('../src/api/driver-shifts', () => ({
  getDriverRoster: vi.fn(),
  getDriverShift: vi.fn(),
  sendDriverCommand: vi.fn(),
}));
vi.mock('../src/api/realtime', () => ({ openDispatchFeed: vi.fn() }));
const employeeId = '11111111-1111-4111-8111-111111111111',
  other = '22222222-2222-4222-8222-222222222222',
  shiftId = '33333333-3333-4333-8333-333333333333';
const roster = () => ({
  drivers: [
    { employeeId, name: 'Driver One', eligible: true, shift: null },
    { employeeId: other, name: 'Driver Two', eligible: true, shift: null },
  ],
  truncated: false,
});
const shift = () => ({
  id: shiftId,
  employeeId,
  locationId: '44444444-4444-4444-8444-444444444444',
  version: 1,
  status: 'OPEN' as const,
  availability: 'AVAILABLE' as const,
  bankCents: 2000,
  openedAt: new Date().toISOString(),
  closedAt: null,
});
const mount = (canManage = false) =>
  render(
    <DriverShifts
      employeeId={employeeId}
      deviceId="device"
      locationId="loc_hub"
      canManage={canManage}
      onBack={vi.fn()}
    />,
  );
it('labels a settled driver correctly and exposes cash review while leaving clock out available', async () => {
  vi.mocked(getDriverRoster).mockResolvedValue({
    drivers: [
      {
        employeeId,
        name: 'Driver One',
        eligible: false,
        shift: { id: shiftId, version: 1, availability: 'AVAILABLE', cashSettled: true },
      },
    ],
    truncated: false,
  });
  render(
    <DriverShifts
      employeeId={employeeId}
      deviceId="device"
      locationId={shift().locationId}
      canManage
      cashAccess="MANAGE"
    />,
  );
  expect(await screen.findByText('Cash settled — end the driver shift')).toBeTruthy();
  expect(
    screen.queryByText('Inactive or no longer a driver — unavailable for dispatch'),
  ).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Manage Driver One' }));
  expect(
    await screen.findByRole('button', { name: 'Cash collection and settlement' }),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'End driver shift' })).toBeTruthy();
});
beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.mocked(getDriverRoster).mockResolvedValue(roster());
  vi.mocked(getDriverShift).mockResolvedValue(shift());
  vi.mocked(openDispatchFeed).mockReturnValue({ close: vi.fn() });
  vi.mocked(sendDriverCommand).mockResolvedValue({ shiftId, version: 1 });
});
afterEach(() => vi.restoreAllMocks());
const clockIn = async () => {
  // D-4 (owner, 2026-11-23): no driver shift is not "not clocked in"; that is the time clock.
  await screen.findByRole('button', { name: 'Start driver shift: Driver One' });
  expect(screen.getAllByText('No driver shift yet').length).toBeGreaterThan(0);
  expect(screen.queryByText('Not clocked in')).toBeNull();
  fireEvent.click(await screen.findByRole('button', { name: 'Start driver shift: Driver One' }));
  await waitFor(() => {
    expect(screen.getByLabelText<HTMLInputElement>('Starting bank (USD)').disabled).toBe(false);
  });
};
it('shows on-run status and keeps bank visible while withholding shift-change controls', async () => {
  vi.mocked(getDriverRoster).mockResolvedValue({
    drivers: [
      {
        employeeId,
        name: 'Driver One',
        eligible: true,
        shift: {
          id: shiftId,
          version: 1,
          availability: 'AVAILABLE',
          activeRunId: '55555555-5555-4555-8555-555555555555',
        },
      },
    ],
    truncated: false,
  });
  mount();
  await screen.findByText('On a delivery run');
  fireEvent.click(screen.getByRole('button', { name: 'Manage Driver One' }));
  await screen.findByText('Declared starting bank: $20.00');
  expect(screen.queryByRole('button', { name: 'End driver shift' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Mark unavailable' })).toBeNull();
  expect(sendDriverCommand).not.toHaveBeenCalled();
});
it('purges a late denied roster read after its paired bank request failed and a newer refresh succeeded', async () => {
  const activeRoster = {
    drivers: [
      {
        employeeId,
        name: 'Driver One',
        eligible: true,
        shift: { id: shiftId, version: 1, availability: 'AVAILABLE' as const },
      },
    ],
    truncated: false,
  };
  vi.mocked(getDriverRoster).mockResolvedValue(activeRoster);
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Manage Driver One' }));
  await screen.findByText('Declared starting bank: $20.00');
  const refresh = vi.mocked(openDispatchFeed).mock.calls[0]?.[0].onRefresh;
  if (!refresh) throw new Error('Missing refresh');
  let deny: (error: unknown) => void = () => undefined;
  vi.mocked(getDriverRoster).mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      deny = reject;
    }),
  );
  vi.mocked(getDriverShift).mockRejectedValueOnce(new ApiError(0, 'NETWORK', 'Bank read failed'));
  await act(() => {
    refresh();
    return Promise.resolve();
  });
  await screen.findAllByText('Cannot reach the hub. Check the network and try again.');
  await act(() => {
    refresh();
    return Promise.resolve();
  });
  await screen.findByText('Declared starting bank: $20.00');
  await act(() => {
    deny(new ApiError(403, 'PERMISSION_DENIED', 'Access removed'));
    return Promise.resolve();
  });
  expect(screen.queryByText('Declared starting bank: $20.00')).toBeNull();
});
it('offers self-service only, requires an explicit bank and parses cents exactly', async () => {
  mount();
  await clockIn();
  expect(screen.queryByRole('button', { name: 'Start driver shift: Driver Two' })).toBeNull();
  expect(screen.getByLabelText<HTMLInputElement>('Starting bank (USD)').value).toBe('');
  fireEvent.click(screen.getByRole('button', { name: 'Start driver shift' }));
  expect(sendDriverCommand).not.toHaveBeenCalled();
  fireEvent.change(screen.getByLabelText('Starting bank (USD)'), { target: { value: '20.05' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start driver shift' }));
  await waitFor(() => {
    expect(sendDriverCommand).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(sendDriverCommand).mock.calls[0]?.[0].command).toMatchObject({
    type: 'OPEN',
    employeeId,
    bankCents: 2005,
  });
});
it('retains an uncertain command across remount and retries its exact key/body without optimistic availability', async () => {
  vi.mocked(sendDriverCommand).mockRejectedValueOnce(new ApiError(0, 'NETWORK', 'Hub unreachable'));
  const view = mount();
  await clockIn();
  fireEvent.change(screen.getByLabelText('Starting bank (USD)'), { target: { value: '20' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start driver shift' }));
  await screen.findByRole('button', { name: 'Retry saved shift change' });
  const saved = readDriverPending(driverPendingKey(employeeId, 'device'));
  expect(saved?.command).toMatchObject({ type: 'OPEN', bankCents: 2000 });
  expect(screen.queryByText('Available for dispatch')).toBeNull();
  view.unmount();
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Retry saved shift change' }));
  await waitFor(() => {
    expect(sendDriverCommand).toHaveBeenCalledTimes(2);
  });
  expect(vi.mocked(sendDriverCommand).mock.calls[1]?.[0]).toEqual(saved);
  await waitFor(() => {
    expect(readDriverPending(driverPendingKey(employeeId, 'device'))).toBeUndefined();
  });
});
it('refuses a mutation if its durable local request cannot be saved', async () => {
  mount();
  await clockIn();
  fireEvent.change(screen.getByLabelText('Starting bank (USD)'), { target: { value: '20' } });
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('Full');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Start driver shift' }));
  await screen.findByText(/Could not save the shift request/);
  expect(sendDriverCommand).not.toHaveBeenCalled();
});
it('lets managers view declared banks and sends versioned availability/close commands', async () => {
  vi.mocked(getDriverRoster).mockResolvedValue({
    drivers: [
      {
        employeeId,
        name: 'Driver One',
        eligible: true,
        shift: { id: shiftId, version: 1, availability: 'AVAILABLE' },
      },
    ],
    truncated: false,
  });
  mount(true);
  fireEvent.click(await screen.findByRole('button', { name: 'Manage Driver One' }));
  await screen.findByText('Declared starting bank: $20.00');
  fireEvent.click(screen.getByRole('button', { name: 'Mark unavailable' }));
  await waitFor(() => {
    expect(sendDriverCommand).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(sendDriverCommand).mock.calls[0]?.[0].command).toEqual({
    type: 'AVAILABILITY',
    shiftId,
    expectedVersion: 1,
    availability: 'UNAVAILABLE',
  });
});
it('does not clear a committed request after the staff screen has unmounted', async () => {
  let resolve!: (value: { shiftId: string; version: number }) => void;
  vi.mocked(sendDriverCommand).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  const view = mount();
  await clockIn();
  fireEvent.change(screen.getByLabelText('Starting bank (USD)'), { target: { value: '20' } });
  fireEvent.click(screen.getByRole('button', { name: 'Start driver shift' }));
  await waitFor(() => {
    expect(sendDriverCommand).toHaveBeenCalledOnce();
  });
  view.unmount();
  await act(async () => {
    resolve({ shiftId, version: 1 });
    await Promise.resolve();
  });
  expect(readDriverPending(driverPendingKey(employeeId, 'device'))).toBeDefined();
});
it('requires explicit clock-out confirmation and preserves the expected revision', async () => {
  vi.mocked(getDriverRoster).mockResolvedValue({
    drivers: [
      {
        employeeId,
        name: 'Driver One',
        eligible: true,
        shift: { id: shiftId, version: 1, availability: 'AVAILABLE' },
      },
    ],
    truncated: false,
  });
  mount();
  fireEvent.click(await screen.findByRole('button', { name: 'Manage Driver One' }));
  await screen.findByText('Declared starting bank: $20.00');
  fireEvent.click(screen.getByRole('button', { name: 'End driver shift' }));
  expect(sendDriverCommand).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm end of shift' }));
  await waitFor(() => {
    expect(sendDriverCommand).toHaveBeenCalledOnce();
  });
  expect(vi.mocked(sendDriverCommand).mock.calls[0]?.[0].command).toEqual({
    type: 'CLOSE',
    shiftId,
    expectedVersion: 1,
  });
});
it('retains the saved command with an actionable error if rejection cleanup cannot access storage', async () => {
  vi.mocked(sendDriverCommand).mockRejectedValueOnce(
    new ApiError(409, 'CONFLICT', 'Shift changed'),
  );
  mount();
  await clockIn();
  fireEvent.change(screen.getByLabelText('Starting bank (USD)'), { target: { value: '20' } });
  vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
    throw new Error('Storage blocked');
  });
  fireEvent.click(screen.getByRole('button', { name: 'Start driver shift' }));
  await screen.findByText(/Could not update the saved shift request/);
  expect(readDriverPending(driverPendingKey(employeeId, 'device'))).toBeDefined();
});
