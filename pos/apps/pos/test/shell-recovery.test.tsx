import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { OrderSnapshot } from '@cassidys/contracts';
import { ToastProvider } from '@cassidys/ui';
import { Shell, type OrdersFeedOpener, type ShellProps } from '../src/shell/Shell';
import { memoryOutbox } from '../src/outbox';
import type { LocalOrder, OutboxStore } from '../src/outbox/types';
import { localFromSnapshot, startedLocally } from '../src/sync';
import type { OrdersFeedOptions } from '../src/api/realtime';
import { NEW_BUILD_CHECK_MS } from '../src/shell/useNewBuild';
import {
  DEVICE_TOKEN,
  DOWN,
  FakeHub,
  ORDER_ID,
  draftSnapshot,
  envelope,
  loginResponse,
} from './fake-hub';

/**
 * w84: the cashier terminal when things go wrong. Storage that will not open (job 5),
 * removing a stuck order (job 4), a live feed that missed events (job 3), and a new build
 * on the hub (job 2).
 */
const DEVICE_KEY = 'cassidys.pos.deviceToken';
const LOCAL_ID = '019a4b2c-0000-7000-8000-0000000000f1';
const TAKEN_AT = '2026-11-15T23:42:00.000Z';
const BREADSTICKS = {
  lineId: 'l-1',
  itemId: 'breadsticks',
  variantId: 'regular',
  quantity: 2,
  modifiers: [],
};

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().withAuth().withOrders();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  document.head.querySelectorAll('script[data-test-build]').forEach((s) => {
    s.remove();
  });
});

function pressDigits(digits: string) {
  for (const digit of digits) fireEvent.click(screen.getByRole('button', { name: digit }));
}

async function signIn(props: ShellProps, landing: RegExp | string = 'Main menu'): Promise<void> {
  localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
  hub.install();
  render(
    <ToastProvider>
      <Shell {...props} />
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

const snapshot = (revision: number, extra: Partial<OrderSnapshot> = {}): OrderSnapshot => ({
  ...(draftSnapshot({ type: 'PICKUP' }, revision) as unknown as OrderSnapshot),
  ...extra,
});

describe('the terminal storage does not open (job 5)', () => {
  it('says what happened, and Try again opens it', async () => {
    const opened = memoryOutbox();
    const openStore = vi
      .fn<() => Promise<OutboxStore>>()
      .mockRejectedValueOnce(new DOMException('QuotaExceededError'))
      .mockResolvedValue(opened);
    await signIn({ openStore }, '');
    const problem = await screen.findByRole('alert');
    expect(
      within(problem).getByText('This terminal could not open the storage it keeps orders in.'),
    ).toBeTruthy();
    expect(screen.queryByText('Starting…')).toBeNull();
    fireEvent.click(within(problem).getByRole('button', { name: 'Try again' }));
    await screen.findByRole('heading', { name: 'Main menu' });
    expect(openStore).toHaveBeenCalledTimes(2);
    expect(screen.queryByText(/Not saving on this terminal/)).toBeNull();
  });

  it('can carry on in memory, under a warning that stays', async () => {
    const openStore = vi.fn().mockRejectedValue(new Error('broken profile'));
    await signIn({ openStore }, '');
    fireEvent.click(
      await screen.findByRole('button', { name: 'Carry on without saving on this terminal' }),
    );
    await screen.findByRole('heading', { name: 'Main menu' });
    expect(
      screen.getByText(
        /Not saving on this terminal\. If the hub goes away, orders taken here cannot be kept\./,
      ),
    ).toBeTruthy();
    // Orders work: F6 starts one on the hub.
    await act(() => Promise.resolve());
    fireEvent.keyDown(window, { key: 'F6' });
    await screen.findByRole('button', { name: /Finish & pay/ });
    expect(screen.getByText(/Not saving on this terminal/)).toBeTruthy();
  });

  it('a storage that never answers is reported after 10 seconds', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const openStore = vi.fn(() => new Promise<OutboxStore>(() => undefined));
    await signIn({ openStore }, '');
    expect(screen.queryByText(/could not open the storage/)).toBeNull();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(await screen.findByText(/could not open the storage/)).toBeTruthy();
  });
});

describe('removing a stuck order from this terminal (job 4)', () => {
  async function stuckOrder(order: LocalOrder, kind: 'create' | 'revise'): Promise<OutboxStore> {
    const outbox = memoryOutbox();
    await outbox.enqueue({
      id: 'e-1',
      orderId: order.id,
      kind,
      path: kind === 'create' ? '/v1/orders' : `/v1/orders/${order.id}/revise`,
      body: {},
      idempotencyKey: 'k-1',
      createdAt: TAKEN_AT,
    });
    await outbox.recordAttempt('e-1', {
      status: 422,
      code: 'VALIDATION_FAILED',
      message: 'That order is not valid',
      at: TAKEN_AT,
    });
    await outbox.saveOpenOrder(order);
    return outbox;
  }

  it('asks first, naming what is lost, with Keep it focused; Keep it keeps everything', async () => {
    const order = {
      ...startedLocally(LOCAL_ID, { type: 'PICKUP' }, TAKEN_AT),
      cart: { lines: [BREADSTICKS], couponCodes: [], declinedComplimentary: [] },
    };
    const outbox = await stuckOrder(order, 'create');
    await signIn({ outbox }, '');
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from this terminal' }));
    const sheet = await screen.findByRole('dialog', {
      name: 'Remove this order from this terminal?',
    });
    expect(
      within(sheet).getByText(
        /^An order taken at \d{1,2}:\d{2}.* with 1 item: 2 × Bread Sticks\.$/,
      ),
    ).toBeTruthy();
    expect(within(sheet).getByText(/lost for good/)).toBeTruthy();
    expect(document.activeElement?.textContent).toBe('Keep it');
    const remove = within(sheet).getByRole('button', { name: 'Remove it' });
    expect(remove.className).toContain('ui-button-danger');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Keep it' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /Remove this order/ })).toBeNull();
    });
    expect(await outbox.count()).toBe(1);
    expect(screen.getByRole('button', { name: 'Remove from this terminal' })).toBeTruthy();
  });

  it('an order the hub never had: removed, and a fresh order of the same kind is on screen', async () => {
    const order = {
      ...startedLocally(LOCAL_ID, { type: 'PICKUP' }, TAKEN_AT),
      cart: { lines: [BREADSTICKS], couponCodes: [], declinedComplimentary: [] },
    };
    const outbox = await stuckOrder(order, 'create');
    await signIn({ outbox }, '');
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from this terminal' }));
    const sheet = await screen.findByRole('dialog', { name: /Remove this order/ });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Remove it' }));
    await waitFor(async () => {
      expect((await outbox.loadOpenOrder())?.id).toBe(ORDER_ID);
    });
    expect(await outbox.count()).toBe(0);
    const open = await outbox.loadOpenOrder();
    expect([open?.queued, open?.fulfillment.type]).toEqual([0, 'PICKUP']);
    expect(screen.queryByText('Bread Sticks')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove from this terminal' })).toBeNull();
    expect(screen.queryByText(/not yet sent/)).toBeNull();
  });

  it('an order the hub has: removed, and the hub copy is on screen with nothing queued', async () => {
    const order: LocalOrder = {
      ...localFromSnapshot(snapshot(2)),
      cart: { lines: [BREADSTICKS], couponCodes: [], declinedComplimentary: [] },
      nextExpectedRevision: 3,
      queued: 1,
    };
    hub.on('GET', `/v1/orders/${ORDER_ID}`, { status: 200, body: snapshot(2) });
    const outbox = await stuckOrder(order, 'revise');
    await signIn({ outbox }, '');
    await screen.findByText('Bread Sticks');
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from this terminal' }));
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: /Remove this order/ })).getByRole('button', {
        name: 'Remove it',
      }),
    );
    await waitFor(() => {
      expect(screen.queryByText('Bread Sticks')).toBeNull();
    });
    const open = await outbox.loadOpenOrder();
    expect([open?.id, open?.queued, open?.nextExpectedRevision]).toEqual([ORDER_ID, 0, 2]);
    expect(hub.callsTo('POST', '/v1/orders')).toHaveLength(0);
  });

  it('an order the hub no longer knows: a fresh order instead', async () => {
    const order: LocalOrder = {
      ...localFromSnapshot(snapshot(2)),
      nextExpectedRevision: 3,
      queued: 1,
    };
    hub.on('GET', `/v1/orders/${ORDER_ID}`, envelope(404, 'ORDER_NOT_FOUND', 'No such order'));
    const outbox = await stuckOrder(order, 'revise');
    await signIn({ outbox }, '');
    fireEvent.click(await screen.findByRole('button', { name: 'Remove from this terminal' }));
    fireEvent.click(
      within(await screen.findByRole('dialog', { name: /Remove this order/ })).getByRole('button', {
        name: 'Remove it',
      }),
    );
    await waitFor(() => {
      expect(hub.callsTo('POST', '/v1/orders')).toHaveLength(1);
    });
    await waitFor(async () => {
      expect((await outbox.loadOpenOrder())?.queued).toBe(0);
    });
  });
});

describe('the live order feed after a blip (job 3)', () => {
  function captureFeed() {
    const opened: Pick<OrdersFeedOptions, 'onEvent' | 'onResync'>[] = [];
    const ordersFeed: OrdersFeedOpener = (options) => {
      opened.push(options);
      return { close: vi.fn() };
    };
    return { opened, ordersFeed };
  }
  const startOrder = async () => {
    await act(() => Promise.resolve());
    fireEvent.keyDown(window, { key: 'F6' });
    await screen.findByRole('button', { name: /Finish & pay/ });
  };

  it('refetches the open order on a resync and shows what changed elsewhere', async () => {
    const { opened, ordersFeed } = captureFeed();
    await signIn({ ordersFeed });
    await startOrder();
    await waitFor(() => {
      expect(opened.length).toBeGreaterThan(0);
    });
    hub.on('GET', `/v1/orders/${ORDER_ID}`, {
      status: 200,
      body: snapshot(3, {
        cart: { lines: [BREADSTICKS], couponCodes: [], declinedComplimentary: [] },
      }),
    });
    act(() => {
      opened.at(-1)?.onResync?.();
    });
    expect(await screen.findByText('Bread Sticks')).toBeTruthy();
  });

  it('a refetch that fails marks the ticket "Not up to date"', async () => {
    const { opened, ordersFeed } = captureFeed();
    await signIn({ ordersFeed });
    await startOrder();
    await waitFor(() => {
      expect(opened.length).toBeGreaterThan(0);
    });
    hub.on('GET', `/v1/orders/${ORDER_ID}`, DOWN);
    act(() => {
      opened.at(-1)?.onResync?.();
    });
    expect(await screen.findByText(/^Not up to date\./)).toBeTruthy();
  });

  it('leaves an order with changes waiting on this terminal alone', async () => {
    const { opened, ordersFeed } = captureFeed();
    hub.on('POST', `/v1/orders/${ORDER_ID}/revise`, DOWN);
    await signIn({ ordersFeed });
    await startOrder();
    fireEvent.click(screen.getByRole('button', { name: /Appetizers/ }));
    fireEvent.click(screen.getByRole('button', { name: /Bread Sticks/ }));
    await screen.findByLabelText('price pending');
    const before = hub.callsTo('GET', `/v1/orders/${ORDER_ID}`).length;
    act(() => {
      opened.at(-1)?.onResync?.();
    });
    await act(() => Promise.resolve());
    expect(hub.callsTo('GET', `/v1/orders/${ORDER_ID}`)).toHaveLength(before);
    expect(screen.getByLabelText('price pending')).toBeTruthy();
  });
});

describe('a new build on the hub (job 2)', () => {
  /** The running app's script, and a hub serving a page with another one. */
  function serveBuild(script: string) {
    const running = document.createElement('script');
    running.type = 'module';
    running.src = '/assets/index-OLD1.js';
    running.dataset['testBuild'] = '';
    document.head.append(running);
    const hubFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (new URL(url, window.location.href).pathname === '/')
          return Promise.resolve(
            new Response(
              `<html><head><script type="module" src="${script}"></script></head></html>`,
            ),
          );
        return hubFetch(input, init);
      }),
    );
  }

  it('signed in: a quiet notice, Update now is off during an order, and sign-out reloads', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hub.on('POST', '/v1/auth/pin', loginResponse(3600)); // no idle lock in the 5 minutes
    const reloadPage = vi.fn();
    await signIn({ reloadPage });
    serveBuild('/assets/index-NEW2.js');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NEW_BUILD_CHECK_MS);
    });
    expect(
      await screen.findByText('An update is ready. It installs when you sign out.'),
    ).toBeTruthy();
    const updateNow = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Update now' });
    expect(updateNow().disabled).toBe(false);
    await act(() => Promise.resolve());
    fireEvent.keyDown(window, { key: 'F6' });
    await screen.findByRole('button', { name: /Finish & pay/ });
    expect(updateNow().disabled).toBe(true);
    expect(reloadPage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('heading', { name: 'Sign in' });
    await waitFor(() => {
      expect(reloadPage).toHaveBeenCalledTimes(1);
    });
  });

  it('the same build served: nothing happens', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hub.on('POST', '/v1/auth/pin', loginResponse(3600));
    const reloadPage = vi.fn();
    await signIn({ reloadPage });
    serveBuild('/assets/index-OLD1.js');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(NEW_BUILD_CHECK_MS);
    });
    expect(screen.queryByText(/An update is ready/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(reloadPage).not.toHaveBeenCalled();
  });
});
