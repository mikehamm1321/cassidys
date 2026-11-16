import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { MinimalWebSocket } from '@cassidys/realtime';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { openMenuFeed } from '../src/api/realtime';
import { memoryOutbox } from '../src/outbox';
import { Shell, type MenuFeedOpener } from '../src/shell/Shell';
import { DEVICE_TOKEN, FakeHub } from './fake-hub';

type Listener = (ev: unknown) => void;

/** Just enough of a WebSocket for the client: messages are driven by hand. */
class FakeSocket implements MinimalWebSocket {
  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, Set<Listener>>();
  constructor(readonly url: string) {}
  addEventListener(type: 'open' | 'error', listener: () => void): void;
  addEventListener(type: 'close', listener: (ev: { code: number; reason: string }) => void): void;
  addEventListener(type: 'message', listener: (ev: { data: unknown }) => void): void;
  addEventListener(type: string, listener: (ev: never) => void): void {
    const set = this.listeners.get(type) ?? new Set<Listener>();
    set.add(listener as Listener);
    this.listeners.set(type, set);
  }
  send(data: string): void {
    this.sent.push(data);
  }
  close(code?: number, reason?: string): void {
    this.readyState = 3;
    this.emit('close', { code: code ?? 1000, reason: reason ?? '' });
  }
  open(): void {
    this.readyState = 1;
    this.emit('open', {});
  }
  message(payload: unknown): void {
    this.emit('message', { data: JSON.stringify(payload) });
  }
  private emit(type: string, ev: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
  }
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().withAuth().withOrders();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe('menu feed client (M8-T08c)', () => {
  it('subscribes to its location’s menu topic and asks for a refresh on a change or a resync only', async () => {
    localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
    hub.on('POST', '/v1/auth/ws-ticket', {
      status: 201,
      body: { ticket: 'menu-ticket', path: '/v1/ws' },
    });
    hub.install();
    const sockets: FakeSocket[] = [];
    const onChanged = vi.fn();
    const feed = openMenuFeed({
      locationId: 'loc_hub',
      onChanged,
      createSocket: (url) => {
        const socket = new FakeSocket(url);
        sockets.push(socket);
        return socket;
      },
    });
    await vi.waitFor(() => {
      expect(sockets).toHaveLength(1);
    });
    const socket = sockets[0];
    if (socket === undefined) throw new Error('no socket');
    socket.open();
    socket.message({ type: 'hello', epoch: 'e1', serverTime: '2026-11-11T20:00:00Z' });
    expect(JSON.parse(socket.sent[0] ?? '{}')).toMatchObject({
      type: 'subscribe',
      topics: ['menu.loc_hub'],
    });
    // The shell loaded the menu at sign-in: subscribing alone fetches nothing more.
    socket.message({ type: 'subscribed', topic: 'menu.loc_hub', epoch: 'e1', seq: 4 });
    expect(onChanged).not.toHaveBeenCalled();
    socket.message({
      type: 'event',
      topic: 'menu.loc_hub',
      epoch: 'e1',
      seq: 5,
      eventType: 'menu.changed',
      payload: { menuVersionId: 'v5', version: 5 },
      ts: '2026-11-11T20:00:01Z',
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    socket.message({
      type: 'resync',
      topic: 'menu.loc_hub',
      epoch: 'e1',
      seq: 9,
      reason: 'buffer_overflow',
    });
    expect(onChanged).toHaveBeenCalledTimes(2);
    feed.close();
  });
});

const SANDWICH = 'Pastrami Sandwich';
const OTHER = 'Ham Sandwich';

function menuWith(itemId: string, available: boolean) {
  const document = cassidysMenu('loc_hub');
  return {
    menuVersionId: '00000000-0000-7000-8000-000000000003',
    version: 3,
    document: {
      ...document,
      items: document.items.map((i) => (i.id === itemId ? { ...i, available } : i)),
    },
  };
}

const tile = (name: string) =>
  screen.getByRole<HTMLButtonElement>('button', { name: new RegExp(`^${name}`) });

/** A paired terminal signed in as the owner with a pickup order open on the sandwiches. */
async function openOrder(): Promise<{ changed: () => void; opened: string[]; closed: number[] }> {
  const state: { changed: () => void; opened: string[]; closed: number[] } = {
    changed: () => undefined,
    opened: [],
    closed: [],
  };
  const menuFeed: MenuFeedOpener = ({ locationId, onChanged }) => {
    state.opened.push(locationId);
    state.changed = onChanged;
    return {
      close: () => {
        state.closed.push(1);
      },
    };
  };
  localStorage.setItem('cassidys.pos.deviceToken', DEVICE_TOKEN);
  hub.install();
  render(
    <ToastProvider>
      <Shell outbox={memoryOutbox()} menuFeed={menuFeed} />
    </ToastProvider>,
  );
  await screen.findByRole('heading', { name: 'Sign in' });
  for (const digit of '1234') fireEvent.click(screen.getByRole('button', { name: digit }));
  await act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    return Promise.resolve();
  });
  // Q-67: an order starts from the main menu on the pizzas; the sandwiches are one tab away.
  fireEvent.click(await screen.findByRole('button', { name: 'Take an order' }));
  await screen.findByRole('button', { name: /Finish & pay/ });
  fireEvent.click(
    within(screen.getByRole('navigation', { name: 'Categories' })).getByRole('button', {
      name: /Sandwiches/,
    }),
  );
  await waitFor(() => {
    expect(state.opened).toEqual(['loc_hub']);
  });
  return {
    changed: () => {
      state.changed();
    },
    opened: state.opened,
    closed: state.closed,
  };
}

describe('the shell on a menu change (M8-T08c)', () => {
  it('shows an item marked sold out elsewhere at once, keeping the order on screen', async () => {
    const feed = await openOrder();
    expect(tile(SANDWICH).disabled).toBe(false);
    const menuCalls = hub.callsTo('GET', '/v1/menu').length;

    hub.on('GET', '/v1/menu', { status: 200, body: menuWith('sandwich_pastrami', false) });
    act(() => {
      feed.changed();
    });
    await waitFor(() => {
      expect(tile(SANDWICH).disabled).toBe(true);
    });
    expect(hub.callsTo('GET', '/v1/menu')).toHaveLength(menuCalls + 1);
    // Same order, still open: no new order was started and nothing was lost.
    expect(screen.getByRole('button', { name: /Finish & pay/ })).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/orders')).toHaveLength(1);
    expect(tile(OTHER).disabled).toBe(false);
  });

  it('keeps the menu it has when the refresh fails, with no error over the order', async () => {
    const feed = await openOrder();
    hub.on('GET', '/v1/menu', { status: 0 });
    act(() => {
      feed.changed();
    });
    await waitFor(() => {
      expect(hub.callsTo('GET', '/v1/menu').length).toBeGreaterThan(1);
    });
    await act(() => Promise.resolve());
    expect(tile(SANDWICH).disabled).toBe(false);
    expect(tile(OTHER).disabled).toBe(false);
    expect(screen.queryByText('Menu not loaded')).toBeNull();
    expect(screen.queryByText('Using the menu saved on this terminal')).toBeNull();
    expect(screen.getByRole('button', { name: /Finish & pay/ })).toBeTruthy();

    // The hub answers again: the next change comes through.
    hub.on('GET', '/v1/menu', { status: 200, body: menuWith('sandwich_pastrami', false) });
    act(() => {
      feed.changed();
    });
    await waitFor(() => {
      expect(tile(SANDWICH).disabled).toBe(true);
    });
  });

  it('closes the feed on sign out', async () => {
    const feed = await openOrder();
    expect(feed.closed).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: /Sign out/ }));
    // Under a loaded machine (the full check) the sign-in screen can take longer than the
    // default second, and the feed is closed by an effect cleanup that may run just after.
    await screen.findByRole('heading', { name: 'Sign in' }, { timeout: 5000 });
    await waitFor(() => {
      expect(feed.closed).toHaveLength(1);
    });
  });
});
