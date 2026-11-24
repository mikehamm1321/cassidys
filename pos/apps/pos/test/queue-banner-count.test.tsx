import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ToastProvider } from '@cassidys/ui';
import { Shell } from '../src/shell/Shell';
import { memoryOutbox } from '../src/outbox';
import { DEVICE_TOKEN, DOWN, FakeHub } from './fake-hub';

/**
 * Audit A7-06: "not yet sent" counts the changes still on their way, so every refused
 * change is taken off it, not one per stuck order.
 */
const STUCK_ORDER = '019a4b2c-0000-7000-8000-0000000000a1';
const OTHER_ORDER = '019a4b2c-0000-7000-8000-0000000000b1';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().withAuth().withOrders();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('queue banner count', () => {
  it('takes every refused change off the "not yet sent" count', async () => {
    const outbox = memoryOutbox();
    const entry = (id: string, orderId: string) => ({
      id,
      orderId,
      kind: 'revise' as const,
      path: `/v1/orders/${orderId}/revise`,
      body: {},
      idempotencyKey: `k-${id}`,
      createdAt: '2026-11-19T18:00:00.000Z',
    });
    const refused = {
      status: 422,
      code: 'VALIDATION_FAILED',
      message: 'That order is not valid',
      at: '2026-11-19T18:01:00.000Z',
    };
    await outbox.enqueue(entry('e-1', STUCK_ORDER));
    await outbox.enqueue(entry('e-2', STUCK_ORDER));
    await outbox.enqueue(entry('e-3', OTHER_ORDER));
    await outbox.recordAttempt('e-1', refused);
    await outbox.recordAttempt('e-2', refused);
    hub.on('POST', `/v1/orders/${OTHER_ORDER}/revise`, DOWN);
    hub.install();

    localStorage.setItem('cassidys.pos.deviceToken', DEVICE_TOKEN);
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
    await screen.findByRole('heading', { name: 'Main menu' });

    expect(
      await screen.findByText(/^1 change on this terminal not yet sent to the kitchen\.$/),
    ).toBeTruthy();
    expect(screen.queryByText(/2 changes on this terminal not yet sent/)).toBeNull();
  });
});
