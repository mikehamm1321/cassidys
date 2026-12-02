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
        body: {
          externalOrderId: 'call-1',
          callerName: 'Dana',
          callerPhone: '+1 831 555 0100',
          customerMatch: { status: 'NONE', names: [] },
        },
      })
      .install();
    render(<AiCallerCard orderId={ORDER} />);
    const card = await screen.findByRole('region', { name: 'AI phone order caller' });
    expect(card.textContent).toMatch(/AI phone order · Dana · \+1 831 555 0100/);
    expect(card.textContent).toMatch(/then send it to the kitchen/);
    expect(card.textContent).not.toMatch(/customer/i);
  });

  it('a web delivery shows the typed address and what to do before sending (M8-T06a)', async () => {
    hub
      .on('GET', URL, {
        status: 200,
        body: {
          externalOrderId: ORDER,
          callerName: 'Dana',
          callerPhone: '+15035550177',
          quotedTotalCents: 4104,
          deliveryAddress: {
            line1: '42 Oak Street',
            line2: 'Apt 3',
            city: 'Portland',
            region: 'OR',
            postalCode: '97214',
            instructions: 'Side door',
          },
          customerMatch: { status: 'NONE', names: [] },
        },
      })
      .install();
    const waiting = render(<AiCallerCard orderId={ORDER} source="WEB" />);
    const card = await screen.findByRole('region', { name: 'Web order customer' });
    expect(card.textContent).toMatch(/Web order · DELIVERY · NOT PAID · Dana/);
    expect(card.textContent).toMatch(
      /Deliver to: 42 Oak Street, Apt 3, Portland, OR 97214 \(Side door\)/,
    );
    expect(card.textContent).toMatch(/Before sending: Add customer, choose or add this address/);
    expect(card.textContent).toMatch(/They pay the driver\./);
    // The website quoted less than the shop's total now: a person calls before sending.
    expect(card.textContent).not.toMatch(/The website quoted/);
    waiting.unmount();
    const dearer = render(<AiCallerCard orderId={ORDER} source="WEB" totalCents={4304} />);
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The website quoted $41.04. The total is now $43.04: call the customer before sending.',
    );
    dearer.unmount();
    const same = render(<AiCallerCard orderId={ORDER} source="WEB" totalCents={4104} />);
    await screen.findByRole('region', { name: 'Web order customer' });
    expect(screen.queryByRole('alert')).toBeNull();
    same.unmount();
    render(<AiCallerCard orderId={ORDER} source="WEB" sent />);
    const after = await screen.findByRole('region', { name: 'Web order customer' });
    expect(after.textContent).not.toMatch(/Before sending/);
  });

  it.each([
    ['ATTACHED', ['Dana Smith'], /Customer on file: Dana Smith \(attached\)/],
    ['POSSIBLE', ['Robert Jones'], /Possible customer on file: Robert Jones\. Not attached/],
    ['SEVERAL', ['Pat Lee', 'Sam Lee'], /Several customers have this phone \(Pat Lee, Sam Lee\)/],
  ] as const)(
    'tells staff about the customer on file: %s (M7-T06)',
    async (status, names, text) => {
      hub
        .on('GET', URL, {
          status: 200,
          body: {
            externalOrderId: 'call-1',
            callerName: 'Dana',
            callerPhone: '+1 831 555 0100',
            customerMatch: { status, names },
          },
        })
        .install();
      render(<AiCallerCard orderId={ORDER} />);
      const card = await screen.findByRole('region', { name: 'AI phone order caller' });
      expect(card.textContent).toMatch(text);
    },
  );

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
