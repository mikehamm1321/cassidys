import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App';
import {
  DEVICE_TOKEN,
  DOWN,
  EMPLOYEE,
  FakeHub,
  ORDER_ID,
  STAFF_TOKEN,
  envelope,
  loginResponse,
} from './fake-hub';

const DEVICE_KEY = 'cassidys.pos.deviceToken';
const STAFF_KEY = 'cassidys.pos.staffToken';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

let hub: FakeHub;

beforeEach(() => {
  hub = new FakeHub().withAuth().withOrders();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

/** Presses the on-screen keys of whichever pad is showing. */
function pressDigits(digits: string, scope: Pick<typeof screen, 'getByRole'> = screen) {
  for (const digit of digits) fireEvent.click(scope.getByRole('button', { name: digit }));
}

async function textShown(text: string | RegExp): Promise<void> {
  expect((await screen.findAllByText(text)).length).toBeGreaterThan(0);
}

/** A paired terminal, signed in as the owner, on the order-type screen. */
async function signIn(): Promise<void> {
  localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
  hub.install();
  render(<App />);
  await screen.findByRole('heading', { name: 'Sign in' });
  pressDigits('1234');
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByRole('heading', { name: 'What kind of order?' });
}

describe('pairing', () => {
  it('rejects a bad code, pairs with a good one, then shows the PIN screen', async () => {
    hub
      .on('POST', '/v1/devices/register', (call) =>
        (call.body as { pairingCode: string }).pairingCode === '123456'
          ? {
              status: 201,
              body: {
                deviceToken: DEVICE_TOKEN,
                device: { id: 'd1', name: 'Terminal', kind: 'TERMINAL' },
              },
            }
          : envelope(401, 'PAIRING_CODE_INVALID', 'That pairing code is wrong, used or expired'),
      )
      .install();
    render(<App />);
    await screen.findByRole('heading', { name: 'Pair this terminal with the hub' });

    pressDigits('000000');
    fireEvent.click(screen.getByRole('button', { name: 'Pair terminal' }));
    await textShown('That pairing code is wrong, used or expired. Ask for a new one.');
    expect(localStorage.getItem(DEVICE_KEY)).toBeNull();

    pressDigits('123456');
    fireEvent.click(screen.getByRole('button', { name: 'Pair' })); // the pad's Enter key
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(localStorage.getItem(DEVICE_KEY)).toBe(DEVICE_TOKEN);
    const register = hub.callsTo('POST', '/v1/devices/register').at(-1);
    expect(register?.body).toEqual({ pairingCode: '123456', name: 'Terminal', kind: 'TERMINAL' });
  });
});

describe('PIN login', () => {
  it('shows the error and clears the pad after a wrong PIN', async () => {
    localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
    hub.install();
    render(<App />);
    await screen.findByRole('heading', { name: 'Sign in' });
    pressDigits('9999');
    expect(screen.getByText('4 of 6 digits entered')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await textShown('Wrong PIN. Try again.');
    expect(screen.getByText('0 of 6 digits entered')).toBeTruthy();
    expect(sessionStorage.getItem(STAFF_KEY)).toBeNull();
  });

  it('explains a lockout with the retry time', async () => {
    localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
    hub
      .on(
        'POST',
        '/v1/auth/pin',
        envelope(423, 'DEVICE_LOCKED', 'Too many wrong PINs', {
          details: { retryAfterSeconds: 300 },
          retryable: true,
        }),
      )
      .install();
    render(<App />);
    await screen.findByRole('heading', { name: 'Sign in' });
    pressDigits('1234');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await textShown('Too many wrong PINs. Try again in 300 seconds.');
  });

  it('signs in from the pad (with the staff picker) and names the employee in the header', async () => {
    localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
    hub.install();
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cashier (dev)' }));
    pressDigits('1234');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    await screen.findByRole('heading', { name: 'What kind of order?' });
    const header = screen.getByRole('banner');
    expect(within(header).getByText(EMPLOYEE.displayName)).toBeTruthy();
    expect(within(header).getByText("Cassidy's Pizza · Test St")).toBeTruthy();
    expect(within(header).getByRole('button', { name: 'Sign out' })).toBeTruthy();
    await waitFor(() => {
      expect(header.querySelector('[data-light="hub"]')?.getAttribute('data-state')).toBe('ok');
    });
    const login = hub.callsTo('POST', '/v1/auth/pin').at(-1);
    expect(login?.headers['x-device-token']).toBe(DEVICE_TOKEN);
    expect(login?.body).toEqual({ pin: '1234', employeeId: 'e-cashier' });
    expect(sessionStorage.getItem(STAFF_KEY)).toBe(STAFF_TOKEN);
  });

  it('locks back to the PIN screen after the idle timeout, keeping the device paired', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hub.on('POST', '/v1/auth/pin', loginResponse(60));
    await signIn();

    act(() => {
      vi.advanceTimersByTime(45_000);
    });
    fireEvent.pointerDown(document.body); // activity re-arms the timer
    act(() => {
      vi.advanceTimersByTime(45_000);
    });
    expect(screen.getByRole('heading', { name: 'What kind of order?' })).toBeTruthy();

    act(() => {
      vi.advanceTimersByTime(20_000);
    });
    expect(screen.getByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(screen.getByText('Locked after inactivity. Sign in again.')).toBeTruthy();
    expect(sessionStorage.getItem(STAFF_KEY)).toBeNull();
    expect(localStorage.getItem(DEVICE_KEY)).toBe(DEVICE_TOKEN);
  });

  it('returns to the PIN screen on Sign out', async () => {
    await signIn();
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    await screen.findByRole('heading', { name: 'Sign in' });
    const logout = hub.callsTo('POST', '/v1/auth/logout')[0];
    expect(logout?.headers['authorization']).toBe(`Bearer ${STAFF_TOKEN}`);
    // No body, so no JSON content-type: the hub answers 400 to an empty JSON body.
    expect(logout?.headers['content-type']).toBeUndefined();
    expect(sessionStorage.getItem(STAFF_KEY)).toBeNull();
  });
});

describe('order type', () => {
  it('F6 creates a PICKUP draft carrying both tokens and an Idempotency-Key', async () => {
    await signIn();
    fireEvent.keyDown(window, { key: 'F6' });
    await screen.findByRole('button', { name: /Send to kitchen/ });
    expect(screen.getByText('Pickup', { selector: 'strong' })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Categories' })).toBeTruthy();

    const create = hub.callsTo('POST', '/v1/orders')[0];
    expect(create?.headers['x-device-token']).toBe(DEVICE_TOKEN);
    expect(create?.headers['authorization']).toBe(`Bearer ${STAFF_TOKEN}`);
    expect(create?.headers['idempotency-key']).toMatch(UUID);
    expect(create?.body).toEqual({
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [], couponCodes: [] },
    });
  });

  it('Dine-in asks for a table and sends tableNumber', async () => {
    await signIn();
    fireEvent.click(screen.getByRole('button', { name: 'Dine-in' }));
    const sheet = within(await screen.findByRole('dialog'));
    expect(sheet.getByRole('heading', { name: 'Table number' })).toBeTruthy();
    pressDigits('12', sheet);
    fireEvent.click(sheet.getByRole('button', { name: 'Start dine-in order' }));

    await screen.findByRole('button', { name: /Send to kitchen/ });
    expect(screen.getByText(/table 12/)).toBeTruthy();
    const create = hub.callsTo('POST', '/v1/orders')[0];
    expect(create?.body).toMatchObject({ fulfillment: { type: 'DINE_IN', tableNumber: '12' } });
  });

  it('Future asks for a time and sends scheduledAt with the browser offset', async () => {
    await signIn();
    fireEvent.keyDown(window, { key: 'F8' });
    const sheet = within(await screen.findByRole('dialog'));
    fireEvent.click(sheet.getByRole('button', { name: 'Start future order' }));
    expect(sheet.getByRole('alert').textContent).toBe('Pick a date and time.');
    fireEvent.change(sheet.getByLabelText('Date and time'), {
      target: { value: '2026-11-07T17:30' },
    });
    fireEvent.click(sheet.getByRole('button', { name: 'Start future order' }));

    await screen.findByRole('button', { name: /Send to kitchen/ });
    const body = hub.callsTo('POST', '/v1/orders')[0]?.body as {
      fulfillment: { type: string; scheduledAt: string };
    };
    expect(body.fulfillment.type).toBe('PICKUP');
    expect(body.fulfillment.scheduledAt).toMatch(/^2026-11-07T17:30:00[+-]\d{2}:\d{2}$/);
  });

  it('Delivery without a zone shows the hub error in a toast and stays', async () => {
    hub.on(
      'POST',
      '/v1/orders',
      envelope(422, 'DELIVERY_ZONE_REQUIRED', 'Choose a delivery zone before pricing'),
    );
    await signIn();
    fireEvent.click(screen.getByRole('button', { name: 'Delivery' }));
    await textShown('Choose a delivery zone before pricing');
    expect(screen.getByRole('heading', { name: 'What kind of order?' })).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/orders')[0]?.body).toMatchObject({
      fulfillment: { type: 'DELIVERY' },
    });
  });

  it('disables the tiles behind a banner while the hub is down', async () => {
    hub.on('GET', '/v1/health', DOWN);
    await signIn();
    await textShown(/Hub unreachable — orders cannot start/);
    for (const name of ['Delivery', 'Pickup', 'Dine-in', 'Future']) {
      expect(screen.getByRole('button', { name })).toHaveProperty('disabled', true);
    }
    const header = screen.getByRole('banner');
    expect(header.querySelector('[data-light="hub"]')?.getAttribute('data-state')).toBe('down');
    fireEvent.keyDown(window, { key: 'F6' });
    expect(hub.callsTo('POST', '/v1/orders')).toEqual([]);
  });

  it('returns to the PIN screen when creating an order answers 401', async () => {
    hub.on(
      'POST',
      '/v1/orders',
      envelope(401, 'SESSION_EXPIRED', 'Your session timed out; sign in again'),
    );
    await signIn();
    fireEvent.click(screen.getByRole('button', { name: 'Pickup' }));
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(screen.getByText('Your session timed out; sign in again')).toBeTruthy();
    expect(sessionStorage.getItem(STAFF_KEY)).toBeNull();
  });
});

describe('pizza builder over the shell', () => {
  it('is cancelled by the idle lock and does not reappear over the next order', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hub.on('POST', '/v1/auth/pin', loginResponse(60));
    await signIn();
    fireEvent.keyDown(window, { key: 'F6' });
    await screen.findByRole('button', { name: /Send to kitchen/ });
    fireEvent.click(await screen.findByRole('button', { name: /Cheese Pizza/ }));
    await screen.findByRole('heading', { name: /Large Cheese Pizza/ });

    act(() => {
      vi.advanceTimersByTime(65_000);
    });
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(screen.queryByRole('heading', { name: /Large Cheese Pizza/ })).toBeNull();

    pressDigits('1234');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByRole('heading', { name: 'What kind of order?' });
    fireEvent.keyDown(window, { key: 'F6' });
    await screen.findByRole('button', { name: /Send to kitchen/ });
    expect(screen.queryByRole('heading', { name: /Large Cheese Pizza/ })).toBeNull();
    // The old builder's promise resolved as cancelled: nothing was added to the abandoned draft.
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/revise`)).toHaveLength(0);
  });
});

describe('order placeholder', () => {
  it('Discard cancels the draft with a reason and returns to the order-type screen', async () => {
    await signIn();
    fireEvent.keyDown(window, { key: 'F6' });
    await screen.findByRole('button', { name: /Send to kitchen/ });
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await screen.findByRole('heading', { name: 'What kind of order?' });

    const cancel = hub.callsTo('POST', `/v1/orders/${ORDER_ID}/cancel`)[0];
    expect(cancel?.body).toEqual({ expectedRevision: 1, reason: 'discarded' });
    expect(cancel?.headers['idempotency-key']).toMatch(UUID);
    expect(cancel?.headers['authorization']).toBe(`Bearer ${STAFF_TOKEN}`);
  });
});
