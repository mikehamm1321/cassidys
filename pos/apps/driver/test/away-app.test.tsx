import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { App } from '../src/App';
import * as api from '../src/api';
import { pendingPrefix, readQueue } from '../src/pending';
import { markHub } from '../src/reach';
import { createFakeHub, threeStops, type FakeHub } from './fake-hub';
vi.mock('../src/api', async (original) => ({
  ...(await original<typeof api>()),
  request: vi.fn(),
  mine: vi.fn(),
  send: vi.fn(),
  feed: vi.fn(),
}));
const signedIn = (employeeId: string, sessionId: string): api.Session => ({
  sessionId,
  deviceId: 'device',
  locationId: 'location',
  employee: { id: employeeId, displayName: `Synthetic ${employeeId}` },
  permissions: ['DELIVERY_DISPATCH'],
  idleTimeoutSeconds: 900,
});
let hub: FakeHub;
let principal: api.Session;
beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  markHub(true);
  localStorage.setItem(api.DEVICE, 'synthetic-device');
  sessionStorage.setItem(api.STAFF, 'synthetic-staff');
  principal = signedIn('driver', 's1');
  hub = createFakeHub(threeStops('driver'));
  vi.mocked(api.request).mockImplementation((method: string, path: string) => {
    if (path === '/v1/auth/session') return Promise.resolve(principal);
    if (path === '/v1/auth/pin') return Promise.resolve({ token: 'synthetic-staff-2' }); // secret-scan: allow — fake fixture credential
    return Promise.resolve(undefined);
  });
  vi.mocked(api.mine).mockImplementation(() => hub.mine());
  vi.mocked(api.send).mockImplementation((saved) => hub.send(saved));
  vi.mocked(api.feed).mockReturnValue({ close: vi.fn() });
});
async function wake() {
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
  });
}
/** Out of reach: the driver marks the first stop delivered and it is saved on the phone. */
async function deliverAway() {
  await screen.findByText('Synthetic Guest A');
  hub.reachable = false;
  await wake();
  await screen.findByText(/^Away from the shop\./);
  fireEvent.click(screen.getByRole('button', { name: 'Mark #41 delivered' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm delivery' }));
  await screen.findByText('Saved on this phone. Sends when you are back at the shop.');
}
/** Back at the shop after the hub ended the session: the first send answers 401. */
async function backExpired() {
  hub.expired = true;
  hub.reachable = true;
  await act(async () => {
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
  });
  await screen.findByRole('heading', { name: 'Sign in' });
  expect(screen.queryByText(/Synthetic Guest/)).toBeNull();
}
function signIn(as: api.Session) {
  principal = as;
  hub.expired = false;
  for (const value of '2468') fireEvent.click(screen.getByRole('button', { name: value }));
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
}

it('does not lock on idle while the hub is out of reach, and locks once back', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    render(<App />);
    await deliverAway();
    // Half an hour on the road without a touch: still the run, still taking taps.
    await act(() => vi.advanceTimersByTimeAsync(30 * 60 * 1000));
    fireEvent.pointerDown(window);
    expect(screen.queryByRole('heading', { name: 'Sign in' })).toBeNull();
    expect(screen.getByText('Synthetic Guest B')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Mark #42 delivered' }).hasAttribute('disabled'),
    ).toBe(false);
    // In reach again and untouched for the idle time: the usual lock.
    hub.reachable = true;
    markHub(true);
    await act(() => vi.advanceTimersByTimeAsync(15 * 60 * 1000 + 2000));
    // The saved tap went by itself in the meantime.
    expect(hub.sent).toHaveLength(1);
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(screen.queryByText(/Synthetic Guest/)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('discards the saved taps and the run when a different driver signs in after the session ran out', async () => {
  render(<App />);
  await deliverAway();
  const prefix = pendingPrefix('device', 'driver');
  expect(readQueue(prefix)).toHaveLength(1);
  await backExpired();
  hub.run = null;
  signIn(signedIn('other-driver', 's2'));
  await screen.findByText(
    'The last driver’s run and saved changes were removed from this phone without being sent. Tell a manager so they can check those stops.',
  );
  expect(readQueue(prefix)).toHaveLength(0);
  expect(hub.sent).toHaveLength(0);
  await screen.findByText('No active run assigned.');
  expect(screen.queryByText(/Synthetic Guest/)).toBeNull();
});

it('sends the saved taps under the new session when the same driver signs in again', async () => {
  render(<App />);
  await deliverAway();
  const prefix = pendingPrefix('device', 'driver');
  const [queued] = readQueue(prefix);
  await backExpired();
  signIn(signedIn('driver', 's2'));
  await waitFor(() => {
    expect(hub.sent).toEqual([queued]);
  });
  await waitFor(() => {
    expect(readQueue(prefix)).toHaveLength(0);
  });
  expect(screen.queryByText(/removed from this phone without being sent/)).toBeNull();
  await screen.findByText('Delivered');
});
