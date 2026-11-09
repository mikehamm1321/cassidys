import { describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { QueueBanner } from '../src/shell/QueueBanner';
import type { OutboxEntry } from '../src/outbox/types';

function stuck(code: string, message: string): OutboxEntry {
  return {
    id: '019a4b2c-0000-7000-8000-0000000000e1',
    seq: 1,
    orderId: '019a4b2c-0000-7000-8000-0000000000e2',
    kind: 'revise',
    path: '/v1/orders/019a4b2c-0000-7000-8000-0000000000e2/revise',
    body: {},
    idempotencyKey: 'k-1',
    createdAt: '2026-11-11T19:00:00.000Z',
    attempts: 1,
    lastError: { status: 409, code, message, at: '2026-11-11T19:01:00.000Z' },
  };
}

describe('queue banner (M6-T05e)', () => {
  it('explains a queued change refused because a payment holds the price', () => {
    render(
      <QueueBanner
        hub="ok"
        count={1}
        stuck={[stuck('ORDER_PAYMENT_ADJUSTMENT_REQUIRED', 'Resolve the payment reservation')]}
        onRemoveOrder={vi.fn()}
      />,
    );
    expect(screen.getByText(/refused because a payment holds its price/)).toBeTruthy();
    expect(
      screen.getByText(/Finish or cancel an open card payment on that order, or ask a manager/),
    ).toBeTruthy();
    expect(screen.getByText(/remove this order's waiting changes/)).toBeTruthy();
    expect(screen.queryByText(/could not be sent/)).toBeNull();
  });

  it('keeps the hub message for other refusals', () => {
    render(
      <QueueBanner
        hub="ok"
        count={1}
        stuck={[stuck('ORDER_NOT_FOUND', 'No such order')]}
        onRemoveOrder={vi.fn()}
      />,
    );
    expect(screen.getByText(/could not be sent: No such order/)).toBeTruthy();
  });
});
