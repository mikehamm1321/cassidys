import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToastProvider } from '@cassidys/ui';
import { Shell } from '../src/shell/Shell';
import { HubDownStart, waitingOrdersText } from '../src/shell/HubDownStart';
import { memoryOutbox } from '../src/outbox';
import type { NewOutboxEntry, OutboxStore } from '../src/outbox/types';
import { HUB_POLL_MS } from '../src/shell/useHubStatus';
import { DEVICE_TOKEN, DOWN, FakeHub, STAFF_TOKEN, draftSnapshot } from './fake-hub';

/**
 * Backlog 3: the POS opened from the terminal's saved copy with the hub down (a reboot or a
 * reload during an outage). It says what it holds, keeps the sign-in (which needs the hub),
 * and gives nobody a session without the hub.
 */
const DEVICE_KEY = 'cassidys.pos.deviceToken';
const STAFF_KEY = 'cassidys.pos.staffToken';
const HUB_UP = { status: 200, body: { status: 'ok' } };
const ORDER_A = '019a4b2c-0000-7000-8000-0000000000a1';
const ORDER_B = '019a4b2c-0000-7000-8000-0000000000b1';
const HEADLINE =
  'The hub cannot be reached. Orders already taken on this terminal are safe and will be sent when it is back.';

const entry = (id: string, orderId: string, kind: 'create' | 'revise'): NewOutboxEntry => ({
  id,
  orderId,
  kind,
  path: kind === 'create' ? '/v1/orders' : `/v1/orders/${orderId}/revise`,
  body: kind === 'create' ? { id: orderId } : { expectedRevision: 1, events: [] },
  idempotencyKey: `k-${id}`,
  createdAt: '2026-11-15T23:40:00.000Z',
});

/** What a terminal holds after taking two orders with the hub away, then rebooting. */
async function terminalWithTwoOrders(): Promise<OutboxStore> {
  const store = memoryOutbox();
  await store.enqueue(entry('e1', ORDER_A, 'create'));
  await store.enqueue(entry('e2', ORDER_A, 'revise'));
  await store.enqueue(entry('e3', ORDER_B, 'create'));
  return store;
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().withAuth();
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function open(outbox: OutboxStore) {
  hub.install();
  render(
    <ToastProvider>
      <Shell outbox={outbox} />
    </ToastProvider>,
  );
}

describe('the POS opened with the hub down (backlog 3)', () => {
  it('after a reboot: says the orders are safe, with how many, and keeps the sign-in', async () => {
    hub.on('GET', '/v1/health', DOWN).on('POST', '/v1/auth/pin', DOWN);
    open(await terminalWithTwoOrders());

    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toContain(HEADLINE);
    expect(notice.textContent).toContain('2 orders are waiting on this terminal.');
    expect(notice.textContent).toContain('Sign in when the Hub light turns green.');
    const header = screen.getByRole('banner');
    expect(header.querySelector('[data-light="hub"]')?.getAttribute('data-state')).toBe('down');
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
  });

  it('sign-in still needs the hub: a PIN typed while it is down opens nothing', async () => {
    hub.on('GET', '/v1/health', DOWN).on('POST', '/v1/auth/pin', DOWN);
    open(await terminalWithTwoOrders());
    await screen.findByRole('alert');
    for (const digit of '1234') fireEvent.click(screen.getByRole('button', { name: digit }));
    await act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      return Promise.resolve();
    });
    await waitFor(() => {
      expect(hub.callsTo('POST', '/v1/auth/pin')).toHaveLength(1);
    });
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Main menu' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });

  it('after a reload with someone signed in: not "session ended", the same notice, and no session', async () => {
    sessionStorage.setItem(STAFF_KEY, STAFF_TOKEN);
    hub.on('GET', '/v1/health', DOWN).on('GET', '/v1/auth/session', DOWN);
    open(memoryOutbox());

    await screen.findByRole('heading', { name: 'Sign in' });
    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toContain(HEADLINE);
    expect(notice.textContent).toContain('No orders are waiting on this terminal.');
    expect(screen.queryByText(/Your session ended/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
  });

  it('a session the hub turned down is still "ended"', async () => {
    sessionStorage.setItem(STAFF_KEY, STAFF_TOKEN);
    hub.on('GET', '/v1/auth/session', {
      status: 500,
      body: { error: { code: 'INTERNAL_ERROR', message: 'x', retryable: false } },
    });
    open(memoryOutbox());
    expect(await screen.findByText('Your session ended. Sign in again.')).toBeTruthy();
    expect(screen.queryByText(HEADLINE)).toBeNull();
  });

  it('the hub comes back: the notice goes, sign-in works, and the queued orders are sent in order', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hub.on('GET', '/v1/health', DOWN);
    const store = await terminalWithTwoOrders();
    open(store);
    await screen.findByRole('alert');

    const sent: string[] = [];
    const answer = (orderId: string, revision: number) => () => {
      sent.push(`${orderId}:${String(revision)}`);
      return { status: 200, body: { ...draftSnapshot({ type: 'PICKUP' }, revision), id: orderId } };
    };
    hub
      .on('GET', '/v1/health', HUB_UP)
      .on('POST', '/v1/orders', (call) => answer((call.body as { id: string }).id, 1)())
      .on('POST', `/v1/orders/${ORDER_A}/revise`, answer(ORDER_A, 2));
    act(() => {
      vi.advanceTimersByTime(HUB_POLL_MS);
    });
    await waitFor(() => {
      expect(screen.queryByText(HEADLINE)).toBeNull();
    });

    for (const digit of '1234') fireEvent.click(screen.getByRole('button', { name: digit }));
    await act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      return Promise.resolve();
    });
    await screen.findByRole('heading', { name: 'Main menu' });
    act(() => {
      vi.advanceTimersByTime(HUB_POLL_MS);
    });
    await waitFor(async () => {
      expect(await store.count()).toBe(0);
    });
    expect(sent).toEqual([`${ORDER_A}:1`, `${ORDER_A}:2`, `${ORDER_B}:1`]);
  });
});

describe('the hub-down notice wording', () => {
  it('counts orders, not changes', () => {
    expect(waitingOrdersText(0)).toBe('No orders are waiting on this terminal.');
    expect(waitingOrdersText(1)).toBe('1 order is waiting on this terminal.');
    expect(waitingOrdersText(3)).toBe('3 orders are waiting on this terminal.');
  });

  it('leaves the count out while the terminal storage is still opening', () => {
    render(<HubDownStart waitingOrders={undefined} />);
    expect(screen.getByRole('alert').textContent).toContain(HEADLINE);
    expect(screen.queryByText(/waiting on this terminal/)).toBeNull();
  });
});
