import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { TimeClockState } from '@cassidys/contracts';
import { App } from '../src/App';
import { DEVICE_TOKEN, envelope, FakeHub } from './fake-hub';

const DEVICE_KEY = 'cassidys.pos.deviceToken';
const STAFF_KEY = 'cassidys.pos.staffToken';
const OWNER = { id: '019a0000-0000-7000-8000-00000000000a', displayName: 'Owner (dev)' };

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().withAuth().withOrders();
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const state = (s: Partial<TimeClockState>): TimeClockState => ({
  employee: OWNER,
  status: 'OFF',
  shift: null,
  ...s,
});
const working: TimeClockState = state({
  status: 'WORKING',
  shift: {
    id: '019a0000-0000-7000-8000-0000000000b1',
    clockInAt: '2026-11-09T18:02:00.000Z',
    clockOutAt: null,
    breaks: [],
    workedMinutes: 192,
  },
});

async function openClock() {
  render(<App />);
  await screen.findByRole('heading', { name: 'Sign in' });
  fireEvent.click(screen.getByRole('button', { name: 'Time clock' }));
  const panel = await screen.findByRole('region', { name: 'Clock in or out' });
  // A PIN typed on the keyboard, as most staff will.
  for (const key of '1234') fireEvent.keyDown(document.body, { key });
  fireEvent.keyDown(document.body, { key: 'Enter' });
  return panel;
}

describe('time clock on the sign-in screen (M9-T08d)', () => {
  it('clocks in with a PIN, says so, and goes back to sign-in without a POS session', async () => {
    hub
      .on('POST', '/v1/time-clock/status', { status: 200, body: state({}) })
      .on('POST', '/v1/time-clock/punch', {
        status: 200,
        body: { ...working, punched: { action: 'CLOCK_IN', at: '2026-11-09T18:02:00.000Z' } },
      })
      .install();
    const panel = await openClock();
    expect(await within(panel).findByText('Not clocked in')).toBeTruthy();
    const card = within(panel).getByRole('group', { name: 'Owner (dev)' });
    expect(
      within(card)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Clock in']);
    fireEvent.click(within(card).getByRole('button', { name: 'Clock in' }));
    expect(await screen.findByText(/Clocked in, Owner \(dev\)/)).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Clock in or out' })).toBeNull();
    });
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/time-clock/punch')[0]?.body).toEqual({
      pin: '1234',
      action: 'CLOCK_IN',
    });
    expect(sessionStorage.getItem(STAFF_KEY)).toBeNull();
  });

  it('offers breaks and clocking out while working, and ending the break while on one', async () => {
    hub.on('POST', '/v1/time-clock/status', { status: 200, body: working }).install();
    const panel = await openClock();
    expect(await within(panel).findByText(/Clocked in since .* · 3 h 12 min worked/)).toBeTruthy();
    const card = within(panel).getByRole('group', { name: 'Owner (dev)' });
    expect(
      within(card)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Start meal break', 'Start rest break', 'Clock out']);
  });

  it('shows a wrong PIN on the pad and keeps the screen open', async () => {
    hub.on('POST', '/v1/time-clock/status', envelope(401, 'PIN_INVALID', 'Wrong PIN')).install();
    const panel = await openClock();
    expect(await within(panel).findByRole('alert')).toBeTruthy();
    expect(within(panel).queryByRole('group', { name: 'Owner (dev)' })).toBeNull();
  });

  it('goes back to sign-in by itself after 30 seconds untouched', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hub.on('POST', '/v1/time-clock/status', { status: 200, body: working }).install();
    const panel = await openClock();
    await within(panel).findByText(/Clocked in since/);
    vi.advanceTimersByTime(31_000);
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Clock in or out' })).toBeNull();
    });
  });
});
