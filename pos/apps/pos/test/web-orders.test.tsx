import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToastProvider } from '@cassidys/ui';
import { OnlineOrderingSwitch } from '../src/online/OnlineOrderingSwitch';
import { AiCallerCard } from '../src/order/AiCallerCard';
import { OrdersBoard } from '../src/board/OrdersBoard';
import { envelope, FakeHub } from './fake-hub';

/**
 * M8-T02b: orders from the shop's website on the POS. They wait in their own list until a
 * person sends them; staff can pause the website from a terminal; the customer's name and
 * phone show to staff who may see customers, never on a ticket.
 */
const STATE = '/v1/online-ordering';
const NOW = '2026-11-11T19:00:00.000Z';
const state = (over: Record<string, unknown> = {}) => ({
  status: 200,
  body: { configured: true, paused: false, lastReachedAt: NOW, ...over },
});

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
  sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

describe('the website switch (M8-T02b)', () => {
  it('says the website is taking orders and pauses it in one tap', async () => {
    let paused = false;
    hub
      .on('GET', STATE, () => state({ paused }))
      .on('PUT', STATE, (call) => {
        paused = (call.body as { paused: boolean }).paused;
        return state({ paused });
      })
      .install();
    render(<OnlineOrderingSwitch canChange />);
    expect(await screen.findByText('The website is taking orders.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pause website orders' }));
    expect(await screen.findByText(/Website orders are PAUSED/)).toBeTruthy();
    expect(hub.callsTo('PUT', STATE)[0]?.body).toEqual({ paused: true });
    fireEvent.click(screen.getByRole('button', { name: 'Resume website orders' }));
    expect(await screen.findByText('The website is taking orders.')).toBeTruthy();
    expect(hub.callsTo('PUT', STATE)[1]?.body).toEqual({ paused: false });
  });

  it('a manager switches website delivery on and off; an older hub shows no such line (M8-T06a)', async () => {
    let delivery = false;
    hub
      .on('GET', STATE, () => state({ delivery }))
      .on('PUT', STATE, (call) => {
        delivery = (call.body as { delivery: boolean }).delivery;
        return state({ delivery });
      })
      .install();
    // Whoever takes orders may pause the website; only a manager sees the delivery switch.
    const cashier = render(<OnlineOrderingSwitch canChange />);
    expect(await screen.findByText(/Delivery orders from the website: off/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Take website delivery' })).toBeNull();
    cashier.unmount();
    const page = render(<OnlineOrderingSwitch canChange canChangeDelivery />);
    expect(await screen.findByText(/Delivery orders from the website: off/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Take website delivery' }));
    expect(await screen.findByText('Delivery orders from the website: ON.')).toBeTruthy();
    expect(hub.callsTo('PUT', STATE)[0]?.body).toEqual({ delivery: true });
    fireEvent.click(screen.getByRole('button', { name: 'Stop website delivery' }));
    expect(await screen.findByText(/Delivery orders from the website: off/)).toBeTruthy();
    page.unmount();
    hub = new FakeHub();
    hub.on('GET', STATE, state()).install();
    render(<OnlineOrderingSwitch canChange />);
    expect(await screen.findByText('The website is taking orders.')).toBeTruthy();
    expect(screen.queryByText(/Delivery orders from the website/)).toBeNull();
  });

  it('staff who cannot change it see the state without a button', async () => {
    hub.on('GET', STATE, state({ paused: true })).install();
    render(<OnlineOrderingSwitch canChange={false} />);
    expect(await screen.findByText(/Website orders are PAUSED/)).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('says so when the hub has lost touch with the ordering website', async () => {
    hub.on('GET', STATE, state({ lastReachedAt: '2026-11-11T18:58:00.000Z' })).install();
    render(<OnlineOrderingSwitch canChange />);
    expect(await screen.findByText(/cannot reach the ordering website/)).toBeTruthy();
  });

  it('on the start screen it stays quiet while all is well, and shows nothing on a hub without a website', async () => {
    hub.on('GET', STATE, state()).install();
    const quiet = render(<OnlineOrderingSwitch canChange compact />);
    await waitFor(() => {
      expect(hub.callsTo('GET', STATE)).toHaveLength(1);
    });
    expect(quiet.container.textContent).toBe('');
    quiet.unmount();
    hub.on('GET', STATE, state({ configured: false, paused: true }));
    const off = render(<OnlineOrderingSwitch canChange />);
    await waitFor(() => {
      expect(hub.callsTo('GET', STATE)).toHaveLength(2);
    });
    expect(off.container.textContent).toBe('');
  });

  it('says plainly when the change did not go through', async () => {
    hub
      .on('GET', STATE, state())
      .on('PUT', STATE, () => envelope(403, 'PERMISSION_DENIED', 'Not allowed'))
      .install();
    render(<OnlineOrderingSwitch canChange />);
    fireEvent.click(await screen.findByRole('button', { name: 'Pause website orders' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/was not changed/);
    expect(screen.getByText('The website is taking orders.')).toBeTruthy();
  });
});

describe('a web order in front of staff (M8-T02b)', () => {
  const ORDER = '019a4b2c-0000-7000-8000-0000000000aa';
  it('shows who ordered, that it is not paid, and what sending or cancelling tells the customer', async () => {
    hub
      .on('GET', `/v1/orders/${ORDER}/ai-request`, {
        status: 200,
        body: {
          externalOrderId: ORDER,
          callerName: 'Pat Example',
          callerPhone: '+15035550100',
          customerMatch: { status: 'NONE', names: [] },
        },
      })
      .install();
    render(<AiCallerCard orderId={ORDER} source="WEB" />);
    const card = await screen.findByRole('region', { name: 'Web order customer' });
    expect(card.textContent).toMatch(/Web order · NOT PAID/);
    expect(card.textContent).toMatch(/Pat Example · \(503\) 555-0100/);
    expect(card.textContent).toMatch(/Send it to the kitchen to accept it/);
    expect(card.textContent).toMatch(/cancel it \(the website tells them to call\)/);
    expect(card.textContent).not.toMatch(/AI phone/);
  });

  it('the board has a Web orders tab only on a hub with a website, and asks the hub for web drafts', async () => {
    hub.on('GET', '/v1/orders', { status: 200, body: { orders: [] } }).on('GET', STATE, state());
    hub.install();
    const without = render(
      <ToastProvider>
        <OrdersBoard refreshKey={0} onOpenOrder={vi.fn()} onBack={vi.fn()} />
      </ToastProvider>,
    );
    await screen.findByText('No orders match.');
    expect(screen.queryByRole('button', { name: 'Web orders' })).toBeNull();
    without.unmount();
    render(
      <ToastProvider>
        <OrdersBoard
          refreshKey={0}
          initialFilter="WEB"
          onlineOrdering
          canPauseOnline
          onOpenOrder={vi.fn()}
          onBack={vi.fn()}
        />
      </ToastProvider>,
    );
    expect(await screen.findByRole('button', { name: 'Web orders' })).toBeTruthy();
    expect(await screen.findByText('The website is taking orders.')).toBeTruthy();
    await waitFor(() => {
      const asked = hub.calls.filter((c) => c.method === 'GET' && c.url.startsWith('/v1/orders?'));
      expect(asked.some((c) => c.url.includes('channel=WEB') && c.url.includes('DRAFT'))).toBe(
        true,
      );
    });
  });
});
