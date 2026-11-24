import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToastProvider } from '@cassidys/ui';
import { Shell } from '../src/shell/Shell';
import { memoryOutbox } from '../src/outbox';
import type { OutboxStore } from '../src/outbox/types';
import { DEVICE_TOKEN, FakeHub, ORDER_ID, envelope } from './fake-hub';

/**
 * Audit A7-02: an answer that arrives after Sign out (or the idle lock) must not take the
 * terminal off the PIN screen, and no order can be started with nobody signed in.
 */
const DEVICE_KEY = 'cassidys.pos.deviceToken';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().withAuth().withOrders();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

function pressDigits(digits: string) {
  for (const digit of digits) fireEvent.click(screen.getByRole('button', { name: digit }));
}

async function signIn(outbox: OutboxStore, landing = 'Main menu'): Promise<void> {
  localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
  render(
    <ToastProvider>
      <Shell outbox={outbox} />
    </ToastProvider>,
  );
  await screen.findByRole('heading', { name: 'Sign in' });
  pressDigits('1234');
  await act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    return Promise.resolve();
  });
  if (landing !== '') await screen.findByRole('heading', { name: landing });
}

/** Holds every call to `suffix` until `release` is called. */
function holdCalls(suffix: string): { release: () => void; held: () => boolean } {
  hub.install();
  const real = globalThis.fetch;
  let release: (() => void) | undefined;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.endsWith(suffix)) {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    }
    return real(input, init);
  });
  return {
    release: () => release?.(),
    held: () => release !== undefined,
  };
}

describe('after Sign out', () => {
  it('a discard answered late stays on the PIN screen, and F6 starts no order', async () => {
    const gate = holdCalls('/cancel');
    const outbox = memoryOutbox();
    await signIn(outbox);
    await act(() => Promise.resolve());
    fireEvent.keyDown(window, { key: 'F6' });
    await screen.findByRole('button', { name: /Finish & pay/ });
    fireEvent.click(screen.getByRole('button', { name: 'Discard order' }));
    await vi.waitFor(() => {
      expect(gate.held()).toBe(true);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('heading', { name: 'Sign in' });
    await act(async () => {
      gate.release();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Main menu' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sign out' })).toBeNull();
    // The discarded order is not reopened for the next person.
    expect((await outbox.loadOpenOrder())?.id).not.toBe(ORDER_ID);

    const before = hub.callsTo('POST', '/v1/orders').length;
    fireEvent.keyDown(window, { key: 'F6' });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    expect(screen.queryByRole('button', { name: /Finish & pay/ })).toBeNull();
    expect(hub.callsTo('POST', '/v1/orders')).toHaveLength(before);
  });
});

/** Audit A7-01: a replay answered 401/403 waits for a sign-in instead of being stuck. */
describe('a replay the hub will not take from this session', () => {
  async function queuedCreate(): Promise<OutboxStore> {
    const outbox = memoryOutbox();
    await outbox.enqueue({
      id: 'e-1',
      orderId: ORDER_ID,
      kind: 'create',
      path: '/v1/orders',
      body: { id: ORDER_ID, channel: 'COUNTER', fulfillment: { type: 'PICKUP' } },
      idempotencyKey: 'k-1',
      createdAt: '2026-11-19T18:00:00.000Z',
    });
    return outbox;
  }

  it('a 401 returns to the PIN screen and leaves the order waiting, not stuck', async () => {
    hub.on('POST', '/v1/orders', envelope(401, 'SESSION_EXPIRED', 'Your session timed out'));
    hub.install();
    const outbox = await queuedCreate();
    await signIn(outbox, '');
    await waitFor(() => {
      expect(hub.callsTo('POST', '/v1/orders').length).toBeGreaterThan(0);
    });
    await screen.findByText('Your session timed out');
    expect(hub.callsTo('POST', '/v1/orders').length).toBeGreaterThan(0);
    expect((await outbox.get('e-1'))?.lastError).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Remove from this terminal' })).toBeNull();
  });

  it('a 403 keeps the person signed in, says the orders wait, and marks nothing stuck', async () => {
    hub.on('POST', '/v1/orders', envelope(403, 'PERMISSION_DENIED', 'Not allowed'));
    hub.install();
    const outbox = await queuedCreate();
    await signIn(outbox);
    expect(await screen.findByText('Orders on this terminal are waiting')).toBeTruthy();
    expect((await outbox.get('e-1'))?.lastError).toBeUndefined();
    expect(screen.queryByRole('button', { name: 'Remove from this terminal' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeTruthy();
  });
});
