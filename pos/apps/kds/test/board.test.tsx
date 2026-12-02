import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { KitchenQueue } from '@cassidys/contracts';
import { KitchenBoard } from '../src/KitchenBoard';
import { age } from '../src/age';
import * as api from '../src/api';

vi.mock('../src/api', async (original) => {
  const actual = await original<typeof api>();
  return { ...actual, request: vi.fn(), feed: vi.fn(() => ({ close: vi.fn() })) };
});
const request = vi.mocked(api.request);
const station = '00000000-0000-7000-8000-000000000001';
const ticket = '00000000-0000-7000-8000-000000000002';
const session: api.Session = {
  employee: { id: 'owner', displayName: 'Owner' },
  permissions: ['KITCHEN_BUMP'],
  idleTimeoutSeconds: 120,
};
let queue: KitchenQueue;
function firstTicket() {
  const ticket = queue.tickets[0];
  if (!ticket) throw new Error('Missing fixture ticket');
  return ticket;
}
beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  vi.clearAllMocks();
  const now = Date.now();
  queue = {
    station: { id: station, name: 'Pizza' },
    serverTime: new Date(now).toISOString(),
    truncated: false,
    tickets: [
      {
        id: ticket,
        orderId: ticket,
        stationId: station,
        revision: 3,
        version: 1,
        kind: 'MODIFIED',
        // A changed ticket a cook already acknowledged (R-08), so Bump is live.
        status: 'IN_PROGRESS',
        firedAt: new Date(now - 21 * 60000).toISOString(),
        promisedAt: null,
        completedAt: null,
        order: {
          displayNumber: 42,
          fulfillment: { type: 'PICKUP', note: 'ALLERGY: dairy' },
          lines: [
            {
              lineId: 'l1',
              quantity: 2,
              kitchen: {
                name: 'Large pepperoni',
                // As the pricing engine labels them: the action is already in the label.
                modifiers: [
                  { label: 'NO ONION', portion: 'LEFT', action: 'REMOVE' },
                  { label: 'XTRA Pepperoni', portion: 'WHOLE', action: 'EXTRA' },
                ],
                note: 'Well done',
              },
            },
          ],
          complimentary: [{ ruleId: 'ranch', label: 'Ranch', quantity: 1, declined: false }],
        },
        changes: [
          {
            lineId: 'old',
            quantity: 1,
            action: 'REMOVE',
            kitchen: { name: 'Bread sticks', modifiers: [] },
          },
        ],
      },
    ],
    allDay: [{ label: 'Large pepperoni', quantity: 2 }],
  };
  request.mockImplementation((method, path) => {
    if (path === '/v1/kitchen/stations') return Promise.resolve({ stations: [queue.station] });
    if (method === 'GET') return Promise.resolve(structuredClone(queue));
    return Promise.resolve({});
  });
});
afterEach(() => {
  vi.useRealTimers();
});
async function open() {
  render(<KitchenBoard session={session} />);
  await screen.findByRole('button', { name: 'Bump #42' });
}

it('shows the hub target time in the shop timezone', async () => {
  const target = queue.tickets[0];
  if (!target) throw new Error('Missing test ticket');
  target.promisedAt = '2030-03-10T10:35:00.000Z';
  target.timeZone = 'Asia/Tokyo';
  await open();
  expect(screen.getByText(/Promised.*7:35 PM/)).toBeTruthy();
});

it('uses configurable aging thresholds with text and clamps clock skew', () => {
  expect(age(0, -1, 10, 20)).toEqual({ minutes: 0, tone: 'fresh', label: 'Fresh' });
  expect(age(0, 10 * 60000, 10, 20).label).toBe('Waiting');
  expect(age(0, 20 * 60000, 10, 20).label).toBe('Late');
  expect(age(0, 3 * 60000, 2, 4).label).toBe('Waiting');
});
it('shows station-only instructions, removals, notes, modifiers and hub all-day counts', async () => {
  await open();
  expect(screen.getByText('Changed')).toBeTruthy();
  expect(screen.queryByText(/revision/)).toBeNull();
  // Each word once: "LEFT · NO NO ONION" was on screen before (found by hand).
  expect(screen.getByText('Left half: NO ONION')).toBeTruthy();
  expect(screen.getByText('XTRA Pepperoni')).toBeTruthy();
  expect(screen.getByText('Remove · 1 × Bread sticks')).toBeTruthy();
  expect(screen.getByText('ALLERGY: dairy')).toBeTruthy();
  expect(screen.getByText('⚠ Late · 21 min')).toBeTruthy();
  expect(screen.getByLabelText('All-day counts').textContent).toContain('2 × Large pepperoni');
});
it('bumps with expected version and does not hide the ticket until the hub confirms', async () => {
  let resolve!: (value: unknown) => void;
  await open();
  request.mockImplementationOnce(
    () =>
      new Promise((r) => {
        resolve = r;
      }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Bump #42' }));
  await waitFor(() => {
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/v1/kitchen/events',
      { ticketId: ticket, expectedVersion: 1, action: 'BUMP' },
      expect.any(String),
    );
  });
  expect(screen.getByRole('heading', { name: 'Order #42' })).toBeTruthy();
  firstTicket().status = 'DONE';
  await act(() => {
    resolve({});
    return Promise.resolve();
  });
  await screen.findByText('No active tickets.');
  fireEvent.click(screen.getByRole('button', { name: /Finished/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Recall #42' }));
  await waitFor(() => {
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/v1/kitchen/events',
      expect.objectContaining({ action: 'RECALL' }),
      expect.any(String),
    );
  });
});
it('keeps the original command/key across a lost response and remount', async () => {
  const view = render(<KitchenBoard session={session} />);
  await screen.findByRole('button', { name: 'Bump #42' });
  request.mockRejectedValueOnce(new api.HubError(0, 'NETWORK', 'Hub unreachable'));
  fireEvent.click(screen.getByRole('button', { name: 'Bump #42' }));
  await screen.findByRole('button', { name: /Retry pending/ });
  const first = request.mock.calls.find(([method]) => method === 'POST');
  view.unmount();
  render(<KitchenBoard session={session} />);
  fireEvent.click(await screen.findByRole('button', { name: /Retry pending/ }));
  await waitFor(() => {
    expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(2);
  });
  expect(request.mock.calls.filter(([method]) => method === 'POST')[1]).toEqual(first);
});
it('handles stale version without retaining a rejected command', async () => {
  await open();
  request.mockRejectedValueOnce(
    new api.HubError(409, 'KITCHEN_CONFLICT', 'Ticket version changed'),
  );
  fireEvent.click(screen.getByRole('button', { name: 'Bump #42' }));
  await screen.findByText('Ticket version changed');
  expect(screen.queryByRole('button', { name: /Retry pending/ })).toBeNull();
});
it('preserves an unconfirmed action through authorization expiry', async () => {
  await open();
  request.mockRejectedValueOnce(new api.HubError(401, 'SESSION_EXPIRED', 'Sign in again'));
  fireEvent.click(screen.getByRole('button', { name: 'Bump #42' }));
  await screen.findByText('Sign in again');
  expect(localStorage.getItem('cassidys.kds.pending.owner')).toContain('BUMP');
});
it('refuses to send when pending-action persistence fails', async () => {
  await open();
  const storage = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error('Storage unavailable');
  });
  try {
    fireEvent.click(screen.getByRole('button', { name: 'Bump #42' }));
    await screen.findByText('Storage unavailable');
    expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(0);
  } finally {
    storage.mockRestore();
  }
});
it('handles bump-bar keys and ignores editable controls and repeated keys', async () => {
  await open();
  await act(() => Promise.resolve());
  fireEvent.keyDown(screen.getByLabelText('Station'), { key: 'Enter' });
  fireEvent.keyDown(window, { key: 'Enter', repeat: true });
  expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(0);
  fireEvent.keyDown(window, { key: 'Enter' });
  await waitFor(() => {
    expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(1);
  });
});
// Risk R-08 (playbook KT-05): a change after the kitchen started is acknowledged before bump.
it('asks a cook to acknowledge a changed ticket ("Got it") before it can be bumped', async () => {
  firstTicket().status = 'QUEUED';
  await open();
  const gotIt = await screen.findByRole('button', { name: 'Got it #42' });
  expect(screen.getByRole('button', { name: 'Bump #42' })).toHaveProperty('disabled', true);
  expect(screen.getByText('Read the changes, then tap Got it')).toBeTruthy();
  fireEvent.click(gotIt);
  await waitFor(() => {
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/v1/kitchen/events',
      { ticketId: ticket, expectedVersion: 1, action: 'START' },
      expect.any(String),
    );
  });
});
it('makes the bump bar acknowledge a changed ticket instead of bumping it', async () => {
  firstTicket().status = 'QUEUED';
  await open();
  await act(() => Promise.resolve());
  fireEvent.keyDown(window, { key: 'Enter' });
  await waitFor(() => {
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/v1/kitchen/events',
      expect.objectContaining({ action: 'START' }),
      expect.any(String),
    );
  });
  expect(
    request.mock.calls.some(
      ([method, , body]) => method === 'POST' && (body as { action?: string }).action === 'BUMP',
    ),
  ).toBe(false);
});
it('keeps cancellation visible and disables action for read-only staff', async () => {
  firstTicket().status = 'CANCELLED';
  firstTicket().kind = 'CANCELLED';
  queue.truncated = true;
  render(<KitchenBoard session={{ ...session, permissions: [] }} />);
  await screen.findByText('Cancelled');
  expect(screen.getByText(/Partial queue/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bump #42' })).toBeNull();
  expect(screen.getByText(/Read only/)).toBeTruthy();
});
it('arrows select another ticket from a focused button and Enter bumps that ticket', async () => {
  const second = structuredClone(firstTicket());
  second.id = '00000000-0000-7000-8000-000000000003';
  second.order.displayNumber = 43;
  queue.tickets.push(second);
  await open();
  await act(() => Promise.resolve());
  fireEvent.keyDown(screen.getByRole('button', { name: 'Select #42' }), { key: 'ArrowRight' });
  expect(document.activeElement?.id).toBe(`kds-${second.id}`);
  fireEvent.keyDown(document.activeElement ?? window, { key: 'Enter' });
  await waitFor(() => {
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/v1/kitchen/events',
      expect.objectContaining({ ticketId: second.id, action: 'BUMP' }),
      expect.any(String),
    );
  });
});
it('shows an actionable empty/error state and retains the last queue on hub loss', async () => {
  await open();
  request.mockRejectedValueOnce(new api.HubError(0, 'NETWORK', 'Hub unreachable'));
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByText(/Hub unavailable/);
  expect(screen.getByRole('heading', { name: 'Order #42' })).toBeTruthy();
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Bump #42' }).disabled).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await waitFor(() => {
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Bump #42' }).disabled).toBe(
      false,
    );
  });
  expect(screen.queryByText('Hub unreachable')).toBeNull();
});
it('refreshes newly configured stations from the empty state without calling the hub down', async () => {
  request.mockResolvedValueOnce({ stations: [] });
  render(<KitchenBoard session={session} />);
  await screen.findByText('No enabled kitchen stations. Ask a manager to configure routing.');
  expect(screen.queryByText(/Hub unavailable/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  await screen.findByRole('button', { name: 'Bump #42' });
});

// A3-01: an order changed while in the kitchen keeps its place and its real age.
it('orders cards by first send and ages a changed ticket from its first send', async () => {
  const now = Date.parse(queue.serverTime);
  const edited = firstTicket();
  edited.firedAt = new Date(now - 60000).toISOString();
  edited.firstFiredAt = new Date(now - 21 * 60000).toISOString();
  const newer = structuredClone(edited);
  newer.id = '00000000-0000-7000-8000-000000000003';
  newer.order.displayNumber = 43;
  newer.kind = 'ORIGINAL';
  newer.firedAt = new Date(now - 5 * 60000).toISOString();
  newer.firstFiredAt = newer.firedAt;
  // Even if the hub listed the newer order first, the older one is made first.
  queue.tickets = [newer, edited];
  await open();
  const cards = screen.getAllByRole('article').map((a) => a.getAttribute('aria-label'));
  expect(cards).toEqual(['Order #42', 'Order #43']);
  const card = screen.getByRole('article', { name: 'Order #42' });
  expect(card.textContent).toContain('⚠ Late · 21 min');
  expect(card.textContent).toMatch(/Changed at \d/);
});

// A3-07: a cancelled card stays in place, says STOP, and "Got it" moves it to Finished.
function cancelled() {
  firstTicket().status = 'CANCELLED';
  firstTicket().kind = 'CANCELLED';
  firstTicket().acknowledgedAt = null;
}
it('shows a cancelled ticket as STOP with one action, Got it', async () => {
  cancelled();
  render(<KitchenBoard session={session} />);
  const gotIt = await screen.findByRole('button', { name: 'Got it #42' });
  expect(screen.getByText('STOP — CANCELLED')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bump #42' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Start #42' })).toBeNull();
  fireEvent.click(gotIt);
  await waitFor(() => {
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/v1/kitchen/events',
      { ticketId: ticket, expectedVersion: 1, action: 'START' },
      expect.any(String),
    );
  });
});
it('makes the bump bar acknowledge a cancelled ticket', async () => {
  cancelled();
  render(<KitchenBoard session={session} />);
  await screen.findByRole('button', { name: 'Got it #42' });
  await act(() => Promise.resolve());
  fireEvent.keyDown(window, { key: 'Enter' });
  await waitFor(() => {
    expect(request).toHaveBeenCalledWith(
      'POST',
      '/v1/kitchen/events',
      expect.objectContaining({ action: 'START' }),
      expect.any(String),
    );
  });
});
it('moves an acknowledged cancelled ticket to Finished, with no action there', async () => {
  cancelled();
  firstTicket().acknowledgedAt = new Date().toISOString();
  render(<KitchenBoard session={session} />);
  await screen.findByText('No active tickets.');
  fireEvent.click(screen.getByRole('button', { name: /Finished/ }));
  await screen.findByRole('heading', { name: 'Order #42' });
  expect(screen.getByText('Cancelled')).toBeTruthy();
  expect(screen.queryByText('STOP — CANCELLED')).toBeNull();
  expect(screen.queryByRole('button', { name: /Recall #42|Got it #42/ })).toBeNull();
  await act(() => Promise.resolve());
  fireEvent.keyDown(window, { key: 'r' });
  expect(request.mock.calls.filter(([method]) => method === 'POST')).toHaveLength(0);
});
