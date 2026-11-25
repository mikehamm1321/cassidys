import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { PricedOrderSnapshot as OrderSnapshot, OrderSummary } from '@cassidys/contracts';
import { ToastProvider } from '@cassidys/ui';
import { CompleteTicketSheet } from '../src/board/CompleteTicket';
import { OnHoldSheet } from '../src/order/OnHold';
import { FakeHub, draftSnapshot } from './fake-hub';

/**
 * Wave 20 screen check (2026-11-25): on the development build the On hold list stayed on
 * "Loading…" and Complete ticket on "Asking the hub what is due…" for ever. A development
 * build mounts each component, unmounts it and mounts it again (React's strict mode); both
 * sheets marked themselves unmounted on the first unmount and never mounted again, so every
 * answer from the hub was dropped. The second-computer screens run that build. Each sheet is
 * rendered here the same way.
 */
const HELD: OrderSummary = {
  id: 'o-held',
  revision: 3,
  channel: 'COUNTER',
  fulfillmentStatus: 'IN_PRODUCTION',
  paymentStatus: 'UNPAID',
  displayNumber: 12,
  businessDate: '2026-11-25',
  createdAt: '2026-11-25T18:00:00.000Z',
  updatedAt: '2026-11-25T18:05:00.000Z',
  fulfillmentType: 'PICKUP',
  scheduledAt: null,
  totalCents: 932,
  lineCount: 1,
};

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the new sheets load on a development build too (strict mode)', () => {
  it('On hold shows its list, not "Loading…" for ever', async () => {
    hub.on('GET', '/v1/orders', () => ({ status: 200, body: { orders: [HELD] } })).install();
    render(
      <StrictMode>
        <ToastProvider>
          <OnHoldSheet
            canComplete
            onOpen={vi.fn()}
            onClose={vi.fn()}
            now={() => new Date('2026-11-25T20:00:00Z')}
          />
        </ToastProvider>
      </StrictMode>,
    );
    expect(await screen.findByRole('list', { name: 'Orders on hold' })).toBeTruthy();
    expect(screen.queryByText('Loading…')).toBeNull();
  });

  it('Complete ticket learns what is due, not "Asking the hub…" for ever', async () => {
    const order = {
      ...(draftSnapshot({ type: 'PICKUP' }, 3) as unknown as OrderSnapshot),
      id: HELD.id,
      fulfillmentStatus: 'IN_PRODUCTION' as const,
      displayNumber: 12,
    };
    hub
      .on('GET', `/v1/orders/${HELD.id}/tenders`, {
        status: 200,
        body: { payments: [], dueCents: 932, orderRevision: 3 },
      })
      .install();
    render(
      <StrictMode>
        <ToastProvider>
          <CompleteTicketSheet order={order} onCompleted={vi.fn()} onClose={vi.fn()} />
        </ToastProvider>
      </StrictMode>,
    );
    await waitFor(() => {
      expect(screen.queryByText(/Asking the hub what is due/)).toBeNull();
    });
    expect(screen.getByRole('group', { name: 'How it is paid' })).toBeTruthy();
  });
});
