import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { AiCallerCard } from '../src/order/AiCallerCard';
import { envelope, FakeHub } from './fake-hub';

const ORDER = '019a4b2c-0000-7000-8000-0000000000a1';
const URL = `/v1/orders/${ORDER}/ai-request`;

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

describe('AI phone order caller on the ticket (M7-T05)', () => {
  it('shows who called so staff can check the order with them', async () => {
    hub
      .on('GET', URL, {
        status: 200,
        body: { externalOrderId: 'call-1', callerName: 'Dana', callerPhone: '+1 831 555 0100' },
      })
      .install();
    render(<AiCallerCard orderId={ORDER} />);
    const card = await screen.findByRole('region', { name: 'AI phone order caller' });
    expect(card.textContent).toMatch(/AI phone order · Dana · \+1 831 555 0100/);
    expect(card.textContent).toMatch(/then send it to the kitchen/);
  });

  it('shows nothing for an order without an AI request, and warns when the hub fails', async () => {
    hub.on('GET', URL, envelope(404, 'NOT_FOUND', 'AI order not found')).install();
    const first = render(<AiCallerCard orderId={ORDER} />);
    await waitFor(() => {
      expect(hub.callsTo('GET', URL)).toHaveLength(1);
    });
    expect(first.container.textContent).toBe('');
    first.unmount();

    hub.on('GET', URL, envelope(500, 'INTERNAL', 'boom')).install();
    render(<AiCallerCard orderId={ORDER} />);
    expect(await screen.findByText(/caller details unavailable/)).toBeTruthy();
  });
});
