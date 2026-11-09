import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { CardAttentionItem, CheckoutStatus } from '@cassidys/contracts';
import { CardAttention } from '../src/payments/CardAttention';
import { DOWN, FakeHub } from './fake-hub';

const status = (over: Partial<CheckoutStatus> = {}): CheckoutStatus => ({
  attemptId: '019a4b2c-0000-7000-8000-0000000000b1',
  orderId: '019a4b2c-0000-7000-8000-0000000000a1',
  state: 'RESERVED',
  phase: 'WAITING',
  presentations: 1,
  generation: 1,
  baseCents: 2189,
  tipCents: 0,
  cancelRequested: false,
  readerHeld: true,
  canRetry: false,
  canCancel: true,
  exception: null,
  lastObservedAt: null,
  ...over,
});
const item = (over: Partial<CardAttentionItem>): CardAttentionItem => ({
  reason: 'OPEN',
  status: status(),
  displayNumber: 12,
  openedAt: '2026-11-11T19:00:00.000Z',
  ...over,
});

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
  sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe('card payments that need a manager (M6-T10a)', () => {
  it('lists each payment in the hub order with what to do, and offers no payment actions', async () => {
    hub
      .on('GET', '/v1/card-attention', {
        status: 200,
        body: {
          items: [
            item({
              reason: 'EXCEPTION',
              displayNumber: 7,
              status: status({
                attemptId: '019a4b2c-0000-7000-8000-0000000000b7',
                exception: 'RECONCILE_REQUIRED',
              }),
            }),
            item({
              reason: 'WAITING_LONG',
              displayNumber: null,
              status: status({
                attemptId: '019a4b2c-0000-7000-8000-0000000000b8',
                phase: 'DECLINED',
                presentations: 2,
              }),
            }),
          ],
          truncated: true,
          unreadable: 2,
        },
      })
      .install();
    render(<CardAttention onBack={vi.fn()} />);
    const list = await screen.findByRole('list', {
      name: 'Card payments open or needing attention',
    });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toMatch(/Needs a manager · order #7 · \$21\.89/);
    expect(rows[0]?.textContent).toMatch(/Do not charge the card again/);
    expect(rows[0]?.textContent).toMatch(/Stripe did not answer in time/);
    expect(rows[1]?.textContent).toMatch(/Waiting a long time · the order · \$21\.89/);
    expect(rows[1]?.textContent).toMatch(/after 3 minutes\. Open the order from Orders \(F9\)/);
    expect(screen.getByText(/2 card payments could not be read/)).toBeTruthy();
    expect(rows[1]?.textContent).toMatch(/declined · presented 2 times/);
    expect(screen.getByText(/Showing the 50 most urgent/)).toBeTruthy();
    // Read-only: only Refresh and Back.
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Refresh', 'Back']);
  });

  it('says so when nothing needs attention, and shows a hub error plainly', async () => {
    hub
      .on('GET', '/v1/card-attention', {
        status: 200,
        body: { items: [], truncated: false, unreadable: 0 },
      })
      .install();
    const first = render(<CardAttention onBack={vi.fn()} />);
    expect(await screen.findByText('No card payments are open or need attention.')).toBeTruthy();
    first.unmount();

    hub.on('GET', '/v1/card-attention', DOWN).install();
    render(<CardAttention onBack={vi.fn()} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
  });
});
