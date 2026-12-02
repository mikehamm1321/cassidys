import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { CartLine, OrderSnapshot } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { Shell } from '../src/shell/Shell';
import { memoryOutbox } from '../src/outbox';
import type { OutboxStore } from '../src/outbox/types';
import { localFromSnapshot } from '../src/sync';
import { DEVICE_TOKEN, DOWN, FakeHub, ORDER_ID, draftSnapshot, pricedLine } from './fake-hub';

/**
 * Audit A7-03: a change queued while the outbox drains re-runs the drain effect. The
 * snapshots the hub confirmed during the first run must still reach the ticket, or its
 * next expected revision is stale and the next change is refused as a conflict.
 */
const DEVICE_KEY = 'cassidys.pos.deviceToken';
const menu = cassidysMenu('loc_hub');
const BREADSTICKS: CartLine = {
  lineId: 'l-1',
  itemId: 'breadsticks',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};

/** The hub's order at `revision`, with `quantity` bread sticks priced at `unitCents`. */
function hubOrder(revision: number, quantity: number, unitCents: number): OrderSnapshot {
  const line = { ...BREADSTICKS, quantity };
  const base = draftSnapshot({ type: 'PICKUP' }, revision) as unknown as OrderSnapshot;
  const priced = pricedLine(menu, line, unitCents);
  const total = priced.extendedCents;
  return {
    ...base,
    cart: { lines: [line], couponCodes: [], declinedComplimentary: [] },
    quote: {
      ...base.quote,
      lines: [priced],
      subtotalCents: total,
      totalCents: total,
    },
  } as OrderSnapshot;
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().withAuth().withOrders();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function savedOrderWithTwoQueued(): Promise<OutboxStore> {
  const outbox = memoryOutbox();
  const atThree = localFromSnapshot(hubOrder(3, 1, 500));
  for (const expectedRevision of [3, 4]) {
    await outbox.enqueue({
      id: `e-${String(expectedRevision)}`,
      orderId: ORDER_ID,
      kind: 'revise',
      path: `/v1/orders/${ORDER_ID}/revise`,
      body: { expectedRevision, events: [] },
      idempotencyKey: `k-${String(expectedRevision)}`,
      createdAt: '2026-11-19T18:00:00.000Z',
    });
  }
  await outbox.saveOpenOrder({
    ...atThree,
    cart: { ...atThree.cart, lines: [{ ...BREADSTICKS, quantity: 3 }] },
    nextExpectedRevision: 5,
    queued: 2,
  });
  return outbox;
}

describe('the drain effect re-runs while a drain is running', () => {
  it('keeps what the hub confirmed: next expected revision 6 and the hub latest totals', async () => {
    const outbox = await savedOrderWithTwoQueued();
    hub.on('POST', `/v1/orders/${ORDER_ID}/revise`, (call) => {
      const { expectedRevision } = call.body as { expectedRevision: number };
      if (expectedRevision === 3) return { status: 200, body: hubOrder(4, 2, 500) };
      if (expectedRevision === 4) return { status: 200, body: hubOrder(5, 3, 617) };
      return DOWN; // the change queued mid-drain waits
    });
    hub.install();
    const real = globalThis.fetch;
    let release: (() => void) | undefined;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith('/revise') && typeof init?.body === 'string') {
        const body = JSON.parse(init.body) as { expectedRevision: number };
        if (body.expectedRevision === 3) {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
        }
      }
      return real(input, init);
    });

    localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
    render(
      <ToastProvider>
        <Shell outbox={outbox} />
      </ToastProvider>,
    );
    await screen.findByRole('heading', { name: 'Sign in' });
    for (const digit of '1234') fireEvent.click(screen.getByRole('button', { name: digit }));
    await act(() => {
      fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
      return Promise.resolve();
    });
    await screen.findByRole('button', { name: /Finish & pay/ });
    await vi.waitFor(() => {
      expect(release).toBeDefined();
    });

    // A third change, made while the first two are on their way: it is queued behind them.
    fireEvent.click(screen.getByRole('button', { name: /Appetizers/ }));
    const tile = screen
      .getAllByRole('button', { name: /Bread Sticks/ })
      .find((button) => button.classList.contains('ui-tile'));
    if (tile === undefined) throw new Error('no Bread Sticks tile');
    fireEvent.click(tile);
    await waitFor(async () => {
      expect(await outbox.count()).toBe(3);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });

    await act(async () => {
      release?.();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });

    await waitFor(async () => {
      expect((await outbox.list()).map((e) => e.body)).toEqual([
        expect.objectContaining({ expectedRevision: 5 }),
      ]);
      const open = await outbox.loadOpenOrder();
      expect(open?.snapshot?.revision).toBe(5);
      expect(open?.nextExpectedRevision).toBe(6);
      expect(open?.queued).toBe(1);
      const quote = open?.snapshot?.quote;
      expect(quote?.ok === true ? quote.totalCents : undefined).toBe(3 * 617);
    });
  });
});
