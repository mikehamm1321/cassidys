import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MyRun, KEEP_MS, RESEND_MS } from '../src/MyRun';
import * as api from '../src/api';
import { pendingPrefix, readQueue } from '../src/pending';
import { hubAway, markHub } from '../src/reach';
import { createFakeHub, orderIds, runId, threeStops, type FakeHub } from './fake-hub';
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
  idleTimeoutSeconds: 900,
};
const prefix = pendingPrefix('device', 'driver');
const SAVED = 'Saved on this phone. Sends when you are back at the shop.';
let hub: FakeHub;
// 6:42 PM on the phone's own clock, the time the hub last sent the run.
const loadedAt = new Date(2026, 10, 15, 18, 42).getTime();
let time = loadedAt;
beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  localStorage.clear();
  sessionStorage.clear();
  sessionStorage.setItem(api.STAFF, 'synthetic-session');
  markHub(true);
  time = loadedAt;
  hub = createFakeHub(threeStops());
  vi.mocked(api.mine).mockImplementation(() => hub.mine());
  vi.mocked(api.send).mockImplementation((saved) => hub.send(saved));
  vi.mocked(api.feed).mockReturnValue({ close: vi.fn() });
});
const view = () => render(<MyRun session={session} now={() => time} />);
const stop = (n: number) => {
  const item = screen.getByRole('heading', { name: new RegExp(`^Stop ${String(n)} · `) });
  const li = item.closest('li');
  if (!li) throw new Error('Missing stop');
  return within(li);
};
/** The phone wakes (unlocked or brought back to the front): the page re-reads the run. */
async function wake() {
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
  });
}
async function reconnect() {
  hub.reachable = true;
  await act(async () => {
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
  });
}
async function goAway() {
  hub.reachable = false;
  await wake();
  await screen.findByText(/^Away from the shop\./);
}
async function deliver(number: number) {
  fireEvent.click(await screen.findByRole('button', { name: `Mark #${String(number)} delivered` }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm delivery' }));
  await waitFor(() => {
    expect(screen.queryByRole('button', { name: 'Confirm delivery' })).toBeNull();
  });
}

it('keeps the run and its navigation off the network, under the away line', async () => {
  view();
  await screen.findByText('Synthetic Guest A');
  await goAway();
  expect(screen.getByText('Away from the shop. Showing your run as of 6:42 PM.')).toBeTruthy();
  expect(hubAway()).toBe(true);
  for (const name of ['Synthetic Guest A', 'Synthetic Guest B', 'Synthetic Guest C'])
    expect(screen.getByText(name)).toBeTruthy();
  expect(screen.getAllByRole('link', { name: 'Navigate in Google Maps' })).toHaveLength(3);
  expect(screen.queryByRole('alert')).toBeNull();
  // A second unlock on the road still shows it.
  time += 60 * 60 * 1000;
  await wake();
  expect(screen.getByText('Synthetic Guest A')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Mark #41 delivered' }).hasAttribute('disabled')).toBe(
    false,
  );
  // Nothing about the customers was written to the phone's storage.
  expect(JSON.stringify(localStorage)).not.toMatch(/Synthetic|Test Street|1831555/);
});

it.each([
  ['a 403', () => (hub.denial = new api.HubError(403, 'FORBIDDEN', 'Permission denied.'))],
  ['a 404', () => (hub.denial = new api.HubError(404, 'NOT_FOUND', 'Run not found.'))],
  ['a run that is now another driver’s', () => (hub.run = threeStops('another-driver'))],
  ['no run at all', () => (hub.run = null)],
])('removes the kept run when the hub answers with %s', async (_label, answer) => {
  view();
  await screen.findByText('Synthetic Guest A');
  await goAway();
  hub.reachable = true;
  answer();
  await wake();
  await waitFor(() => {
    expect(screen.queryByText('Synthetic Guest A')).toBeNull();
  });
  expect(screen.queryByText(/Test Street/)).toBeNull();
  expect(screen.queryByText(/^Away from the shop/)).toBeNull();
});

it('queues all three stops off the network and sends them in order with their own keys on return', async () => {
  view();
  await screen.findByText('Synthetic Guest A');
  await goAway();
  await deliver(41);
  await deliver(42);
  await deliver(43);
  for (const n of [1, 2, 3]) {
    expect(stop(n).getByText('Marked delivered')).toBeTruthy();
    expect(stop(n).getByText(SAVED)).toBeTruthy();
  }
  // A delivered stop's customer leaves the screen at once.
  expect(screen.queryByText(/Synthetic Guest/)).toBeNull();
  expect(
    screen.getByText('3 changes are saved on this phone. Do not repeat them on another phone.'),
  ).toBeTruthy();
  const queued = readQueue(prefix);
  expect(queued.map((saved) => saved.command)).toEqual(
    orderIds.map((orderId, index) => ({
      type: 'DELIVER',
      runId,
      orderId,
      expectedRevision: 2,
      // Each change moves the run on by one at the hub, so each expects the one before it.
      expectedVersion: 1 + index,
    })),
  );
  expect(hub.sent).toHaveLength(0);
  // Every saved change waits for the first: only it was tried while away.
  expect(new Set(vi.mocked(api.send).mock.calls.map(([saved]) => saved.key))).toEqual(
    new Set([queued[0]?.key]),
  );
  await reconnect();
  await waitFor(() => {
    expect(hub.sent).toHaveLength(3);
  });
  expect(hub.sent).toEqual(queued);
  await waitFor(() => {
    expect(screen.getAllByText('Delivered')).toHaveLength(3);
  });
  expect(localStorage.length).toBe(0);
  expect(screen.getByRole('button', { name: 'Return to shop' }).hasAttribute('disabled')).toBe(
    false,
  );
});

it('shows a refused middle stop on that stop and still sends the ones after it', async () => {
  view();
  await screen.findByText('Synthetic Guest A');
  await goAway();
  await deliver(41);
  await deliver(42);
  await deliver(43);
  const queued = readQueue(prefix);
  hub.refuse.set(orderIds[1], new api.HubError(409, 'ORDER_CHANGED', 'Order changed.'));
  await reconnect();
  await waitFor(() => {
    expect(hub.sent).toHaveLength(3);
  });
  expect(hub.sent.map((saved) => saved.key)).toEqual(queued.map((saved) => saved.key));
  // The refused change never moved the run, so the last one now expects one less.
  expect(hub.sent[2]?.command).toEqual({ ...queued[2]?.command, expectedVersion: 2 });
  expect(hub.run?.run.stops.map((entry) => !!entry.deliveredAt)).toEqual([true, false, true]);
  await waitFor(() => {
    expect(
      stop(2).getByText(
        'The shop did not accept this change: Order changed. Ask a manager to check this stop.',
      ),
    ).toBeTruthy();
  });
  expect(stop(1).getByText('Delivered')).toBeTruthy();
  expect(stop(3).getByText('Delivered')).toBeTruthy();
  expect(localStorage.length).toBe(0);
});

it('does not send a saved return that depends on a refused stop, and says so', async () => {
  view();
  await screen.findByText('Synthetic Guest A');
  await goAway();
  await deliver(41);
  await deliver(42);
  await deliver(43);
  fireEvent.click(screen.getByRole('button', { name: 'Return to shop' }));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm return' }));
  await screen.findByText(
    '4 changes are saved on this phone. Do not repeat them on another phone.',
  );
  hub.refuse.set(orderIds[1], new api.HubError(409, 'ORDER_CHANGED', 'Order changed.'));
  await reconnect();
  await screen.findByText(
    'Return to shop was not sent because a stop change was not accepted. Press Return to shop again when every stop is done.',
  );
  expect(hub.sent.map((saved) => saved.command.type)).toEqual(['DELIVER', 'DELIVER', 'DELIVER']);
  expect(hub.run).not.toBeNull();
  expect(localStorage.length).toBe(0);
});

it('stops at a change the hub does not confirm and keeps it and the rest for later', async () => {
  view();
  await screen.findByText('Synthetic Guest A');
  await goAway();
  await deliver(41);
  await deliver(42);
  const queued = readQueue(prefix);
  hub.reachable = true;
  vi.mocked(api.send).mockRejectedValueOnce(
    new api.HubError(503, 'UNAVAILABLE', 'Hub busy. Retry.', true),
  );
  await reconnect();
  await screen.findByText('Hub busy. Retry.');
  expect(readQueue(prefix)).toEqual(queued);
  expect(hub.sent).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Send now' }));
  await waitFor(() => {
    expect(hub.sent).toEqual(queued);
  });
});

it('tries saved changes again every 20 seconds while any are waiting', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    view();
    await screen.findByText('Synthetic Guest A');
    await goAway();
    await deliver(41);
    // Back in reach, with no online event and no unlock: the timer sends it.
    hub.reachable = true;
    await act(() => vi.advanceTimersByTimeAsync(RESEND_MS));
    await waitFor(() => {
      expect(hub.sent).toHaveLength(1);
    });
    await waitFor(() => {
      expect(localStorage.length).toBe(0);
    });
  } finally {
    vi.useRealTimers();
  }
});

it('removes the kept run 4 hours after the hub sent it, and keeps the saved taps', async () => {
  view();
  await screen.findByText('Synthetic Guest A');
  await goAway();
  await deliver(41);
  time = loadedAt + KEEP_MS - 60 * 1000;
  await wake();
  expect(screen.getByText('Synthetic Guest B')).toBeTruthy();
  time = loadedAt + KEEP_MS;
  await wake();
  await screen.findByText(
    'Your run was removed from this phone after 4 hours away from the shop. It loads again at the shop.',
  );
  expect(screen.queryByText(/Synthetic Guest/)).toBeNull();
  expect(screen.queryByText(/Test Street/)).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();
  expect(readQueue(prefix)).toHaveLength(1);
  expect(
    screen.getByText(
      'One of them is for a stop not shown here. It sends when you are back at the shop.',
    ),
  ).toBeTruthy();
});

it('shows what to collect at the door and never a bare total on a part-paid order', async () => {
  view();
  await screen.findByText('Synthetic Guest A');
  expect(stop(1).getByText('Collect $18.99')).toBeTruthy();
  expect(stop(2).getByText('Part paid: check with the shop what to collect')).toBeTruthy();
  expect(stop(3).getByText('Paid')).toBeTruthy();
  expect(screen.queryByText(/\$24\.50/)).toBeNull();
  expect(screen.queryByText(/partially paid/i)).toBeNull();
  const call = stop(2).getByRole('link', { name: 'Call (831) 555-0101' });
  expect(call.getAttribute('href')).toBe('tel:+18315550101');
});
