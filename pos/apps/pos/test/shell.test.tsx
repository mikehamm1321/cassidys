import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { App } from '../src/App';
import { Sheet } from '@cassidys/ui';
import { memoryOutbox } from '../src/outbox';
import type { OutboxStore } from '../src/outbox/types';
import {
  DEVICE_TOKEN,
  DOWN,
  EMPLOYEE,
  FakeHub,
  ORDER_ID,
  STAFF_TOKEN,
  draftSnapshot,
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

/** Wave 17: on the Finish & pay sheet, send the order unpaid (On hold), then Done. */
async function holdAndDone(): Promise<void> {
  const sheet = within(await screen.findByRole('dialog', { name: 'Finish & pay' }));
  fireEvent.click(sheet.getByRole('button', { name: /^On hold/ }));
  fireEvent.click(sheet.getByRole('button', { name: /^Done/ }));
}

/** A paired terminal, signed in as the owner, on the order-type screen. */
/**
 * Presses a key on the window once React has run pending effects. Screens attach their
 * key listeners in passive effects; under a loaded full gate a key fired right after an
 * async render could arrive before the listener exists and be lost.
 */
async function press(key: string): Promise<void> {
  await act(() => Promise.resolve());
  fireEvent.keyDown(window, { key });
}

async function signIn(outbox: OutboxStore = memoryOutbox()): Promise<OutboxStore> {
  localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
  hub.install();
  render(<App outbox={outbox} />);
  await screen.findByRole('heading', { name: 'Sign in' });
  pressDigits('1234');
  // Finish the asynchronous login render and its effects before sending keys or ticking.
  await act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    return Promise.resolve();
  });
  await screen.findByRole('heading', { name: 'Main menu' });
  return outbox;
}

const HUB_UP = { status: 200, body: { status: 'ok' } };
it('opens dispatch with F3 only for management with customer access', async () => {
  const login = loginResponse();
  const session = (login.body as { session: { permissions: string[] } }).session;
  session.permissions = [
    ...session.permissions,
    'DELIVERY_DISPATCH',
    'DELIVERY_RUN_MANAGE',
    'CUSTOMER_VIEW',
  ];
  hub.on('POST', '/v1/auth/pin', () => login);
  hub.on('GET', '/v1/drivers/roster', { status: 200, body: { drivers: [], truncated: false } });
  hub.on('GET', '/v1/dispatch/board', {
    status: 200,
    body: {
      asOf: '2026-11-08T20:00:00Z',
      readyOrders: [],
      runs: [],
      truncated: { orders: false, runs: false },
    },
  });
  await signIn();
  await press('F3');
  await screen.findByRole('heading', { name: 'Dispatch' });
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  await screen.findByRole('heading', { name: 'Main menu' });
});
it('opens driver shifts with F4 for authorized staff and returns to order entry', async () => {
  const login = loginResponse();
  const session = (login.body as { session: { permissions: string[] } }).session;
  session.permissions = [...session.permissions, 'DELIVERY_DISPATCH', 'DRIVER_SHIFT_MANAGE'];
  hub.on('POST', '/v1/auth/pin', () => login);
  hub.on('GET', '/v1/drivers/roster', { status: 200, body: { drivers: [], truncated: false } });
  await signIn();
  await press('F4');
  await screen.findByRole('heading', { name: 'Driver shifts' });
  fireEvent.click(screen.getByRole('button', { name: 'Back' }));
  await screen.findByRole('heading', { name: 'Main menu' });
});
it('lands a driver without order-create access directly on the driver roster', async () => {
  const login = loginResponse();
  const session = (
    login.body as { session: { permissions: string[]; employee: { roleId: string } } }
  ).session;
  session.permissions = ['MENU_VIEW', 'DELIVERY_DISPATCH'];
  session.employee = { ...session.employee, roleId: 'DRIVER' };
  hub.on('POST', '/v1/auth/pin', () => login);
  hub.on('GET', '/v1/drivers/roster', { status: 200, body: { drivers: [], truncated: false } });
  localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
  hub.install();
  render(<App outbox={memoryOutbox()} />);
  await screen.findByRole('heading', { name: 'Sign in' });
  pressDigits('1234');
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
  await screen.findByRole('heading', { name: 'Driver shifts' });
  expect(screen.queryByRole('heading', { name: 'Main menu' })).toBeNull();
  expect(hub.callsTo('POST', '/v1/orders')).toHaveLength(0);
});

it('shows paper faults in the header and gives managers a direct recovery path', async () => {
  const login = loginResponse();
  const printSession = (login.body as { session: { permissions: string[] } }).session;
  // A copy: the fixture's permission list is shared between tests.
  printSession.permissions = [...printSession.permissions, 'PRINT_MANAGE'];
  hub.on('POST', '/v1/auth/pin', () => login);
  hub.on('GET', '/v1/printing/health', () => ({
    status: 200,
    body: {
      state: 'down',
      message: 'Kitchen: Out of paper or cover open',
      queued: 2,
      attention: 2,
      serverTime: new Date().toISOString(),
      printers: [],
    },
  }));
  hub.on('GET', '/v1/printing', () => ({ status: 200, body: { printers: [], jobs: [] } }));
  await signIn();
  expect(await screen.findByText('Kitchen: Out of paper or cover open')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /Printer: Down/ }));
  expect(await screen.findByRole('heading', { name: 'Print manager' })).toBeTruthy();
});

it.each([
  { review: true, opens: true },
  { review: false, opens: false },
])(
  'opens card payments from the Reader light only for payment review (%o)',
  async ({ review, opens }) => {
    const login = loginResponse();
    const session = (login.body as { session: { permissions: string[] } }).session;
    // A copy: the fixture's permission list is shared between tests.
    if (review) session.permissions = [...session.permissions, 'PAYMENT_REVIEW'];
    hub
      .on('POST', '/v1/auth/pin', () => login)
      .on('GET', '/v1/health', {
        status: 200,
        body: {
          status: 'ok',
          location: { id: 'loc_hub', name: "Cassidy's Pizza · Test St" },
          cardPayments: true,
        },
      })
      .on('GET', '/v1/card-reader', {
        status: 200,
        body: { state: 'BUSY', checkedAt: '2026-11-11T19:00:00.000Z' },
      })
      .on('GET', '/v1/card-attention', {
        status: 200,
        body: { items: [], truncated: false, unreadable: 0 },
      });
    await signIn();
    await screen.findByText(/Card reader is busy/);
    // The light is always shown; only reviewers get a button that says where it goes.
    expect(document.querySelector('[data-light="reader"]')).not.toBeNull();
    const light = screen.queryByRole('button', { name: /Reader: OK.*press for card payments/ });
    expect(light !== null).toBe(opens);
    if (light) {
      fireEvent.click(light);
      expect(await screen.findByRole('heading', { name: 'Card payments' })).toBeTruthy();
      expect(
        await screen.findByText('No card payments or refunds are open or need attention.'),
      ).toBeTruthy();
    }
  },
);

it('shows no Reader light when the hub drives no card reader, as at the shop (ADR-0014)', async () => {
  hub.on('GET', '/v1/health', {
    status: 200,
    body: {
      status: 'ok',
      location: { id: 'loc_hub', name: "Cassidy's Pizza · Test St" },
      cardPayments: false,
    },
  });
  await signIn();
  expect(document.querySelector('[data-light="hub"]')).not.toBeNull();
  expect(document.querySelector('[data-light="reader"]')).toBeNull();
  expect(hub.callsTo('GET', '/v1/card-reader')).toHaveLength(0);
});

it('shows no No sale button when the hub names no cash drawer for this terminal (M6-T11)', async () => {
  hub.on('GET', '/v1/register', { status: 200, body: { drawer: null } });
  await signIn();
  await waitFor(() => {
    expect(hub.callsTo('GET', '/v1/register').length).toBeGreaterThan(0);
  });
  expect(screen.queryByRole('button', { name: 'No sale' })).toBeNull();
});

it('No sale on the start screen opens the register and starts no order (M6-T11)', async () => {
  const printerId = '0190a000-0000-7000-8000-00000000f001';
  hub
    .on('GET', '/v1/register', {
      status: 200,
      body: { drawer: { printerId, printerName: 'Receipt', usable: true } },
    })
    .on('POST', '/v1/register/no-sale', {
      status: 201,
      body: {
        drawerOpenId: '0190a000-0000-7000-8000-00000000f002',
        requestedAt: '2026-11-10T20:00:00.000Z',
        printerName: 'Receipt',
      },
    });
  await signIn();
  fireEvent.click(await screen.findByRole('button', { name: 'No sale' }));
  await textShown('No sale logged');
  expect(hub.callsTo('POST', '/v1/register/no-sale')).toHaveLength(1);
  // It started no order: the start screen is still there.
  expect(screen.getByRole('heading', { name: 'Main menu' })).toBeTruthy();
  expect(hub.callsTo('POST', '/v1/orders')).toHaveLength(0);
});

it('hides No sale while the register`s printer is turned off (M6-T11)', async () => {
  hub.on('GET', '/v1/register', {
    status: 200,
    body: {
      drawer: {
        printerId: '0190a000-0000-7000-8000-00000000f001',
        printerName: 'Receipt',
        usable: false,
      },
    },
  });
  await signIn();
  await waitFor(() => {
    expect(hub.callsTo('GET', '/v1/register').length).toBeGreaterThan(0);
  });
  expect(screen.queryByRole('button', { name: 'No sale' })).toBeNull();
});

it('tells staff when AI phone orders wait for a check and opens them (M7-T05)', async () => {
  const aiDraft = {
    id: '019a4b2c-0000-7000-8000-0000000000a1',
    revision: 1,
    channel: 'AI_PHONE',
    fulfillmentStatus: 'DRAFT',
    paymentStatus: 'UNPAID',
    displayNumber: null,
    businessDate: null,
    createdAt: '2026-11-07T18:00:00.000Z',
    updatedAt: '2026-11-07T18:00:00.000Z',
    fulfillmentType: 'PICKUP',
    scheduledAt: null,
    totalCents: 849,
    lineCount: 1,
  };
  // A counter draft too: only AI phone drafts count, even from a hub that ignores the filter.
  const counterDraft = {
    ...aiDraft,
    id: '019a4b2c-0000-7000-8000-0000000000c1',
    channel: 'COUNTER',
  };
  hub.on('GET', '/v1/orders', { status: 200, body: { orders: [aiDraft, counterDraft] } });
  await signIn();
  expect(await screen.findByText('1 AI phone order is waiting for a check.')).toBeTruthy();
  const asked = hub.calls
    .filter((c) => c.method === 'GET' && c.url.startsWith('/v1/orders?'))
    .map((c) => new URL(c.url, 'http://hub').searchParams);
  expect(asked.some((q) => q.get('channel') === 'AI_PHONE' && q.get('status') === 'DRAFT')).toBe(
    true,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Open AI orders' }));
  expect(await screen.findByRole('heading', { name: 'Open orders' })).toBeTruthy();
  const status = within(screen.getByRole('group', { name: 'Status' }));
  expect(status.getByRole('button', { name: 'AI orders' }).getAttribute('aria-pressed')).toBe(
    'true',
  );
  expect(await screen.findByRole('button', { name: /AI phone order, Pickup/ })).toBeTruthy();
});

it('tells staff when web orders wait to be accepted, only on a hub with a website (M8-T02b)', async () => {
  const webDraft = {
    id: '019a4b2c-0000-7000-8000-0000000000b1',
    revision: 1,
    channel: 'WEB',
    fulfillmentStatus: 'DRAFT',
    paymentStatus: 'UNPAID',
    displayNumber: null,
    businessDate: null,
    createdAt: '2026-11-07T18:00:00.000Z',
    updatedAt: '2026-11-07T18:00:00.000Z',
    fulfillmentType: 'PICKUP',
    scheduledAt: null,
    totalCents: 849,
    lineCount: 1,
  };
  hub
    .on('GET', '/v1/orders', { status: 200, body: { orders: [webDraft] } })
    .on('GET', '/v1/health', {
      status: 200,
      body: {
        status: 'ok',
        location: { id: 'loc_hub', name: "Cassidy's Pizza · Test St" },
        cardPayments: false,
        onlineOrdering: true,
      },
    })
    .on('GET', '/v1/online-ordering', {
      status: 200,
      body: { configured: true, paused: true, lastReachedAt: new Date().toISOString() },
    });
  await signIn();
  expect(await screen.findByText('1 web order is waiting to be accepted.')).toBeTruthy();
  // A paused website is said on the start screen, where it can be resumed.
  expect(await screen.findByText(/Website orders are PAUSED/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open web orders' }));
  const status = within(await screen.findByRole('group', { name: 'Status' }));
  expect(status.getByRole('button', { name: 'Web orders' }).getAttribute('aria-pressed')).toBe(
    'true',
  );
  expect(await screen.findByRole('button', { name: /Web order, Pickup/ })).toBeTruthy();
});

it('a hub without a website never asks for web orders', async () => {
  hub.on('GET', '/v1/orders', { status: 200, body: { orders: [] } });
  await signIn();
  await waitFor(() => {
    expect(hub.calls.some((c) => c.url.startsWith('/v1/orders?'))).toBe(true);
  });
  expect(hub.calls.some((c) => c.url.includes('channel=WEB'))).toBe(false);
  expect(hub.callsTo('GET', '/v1/online-ordering')).toHaveLength(0);
});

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

  // The owner: "I can't type anything" on this screen (the code pad only heard keys
  // while it had focus, and nothing focused it).
  it('takes the code typed on a keyboard, while the name field keeps its own typing', async () => {
    hub
      .on('POST', '/v1/devices/register', {
        status: 201,
        body: { deviceToken: DEVICE_TOKEN, device: { id: 'd1', name: 'Front', kind: 'TERMINAL' } },
      })
      .install();
    render(<App />);
    await screen.findByRole('heading', { name: 'Pair this terminal with the hub' });
    const name = screen.getByRole('textbox', { name: 'Name for this terminal' });
    fireEvent.keyDown(name, { key: '7' });
    expect(screen.getByRole('status', { name: 'Pairing code' }).textContent).toBe('······');
    for (const key of '123456') fireEvent.keyDown(document.body, { key });
    await act(() => {
      fireEvent.keyDown(document.body, { key: 'Enter' });
      return Promise.resolve();
    });
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(hub.callsTo('POST', '/v1/devices/register').at(-1)?.body).toMatchObject({
      pairingCode: '123456',
    });
  });
});

// The owner: the home shortcut must "not ask for anything, just launch". The launcher opens
// the POS with a one-time pairing code after the # (never sent to a server by the browser).
describe('pairing from the launcher link', () => {
  const registerOk = {
    status: 201,
    body: { deviceToken: DEVICE_TOKEN, device: { id: 'd1', name: 'Terminal', kind: 'TERMINAL' } },
  };
  afterEach(() => {
    window.location.hash = '';
  });

  it('pairs by itself with the code in the link and goes straight to the PIN screen', async () => {
    hub.on('POST', '/v1/devices/register', registerOk).install();
    window.location.hash = '#pair=123456';
    render(<App />);
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(localStorage.getItem(DEVICE_KEY)).toBe(DEVICE_TOKEN);
    expect(hub.callsTo('POST', '/v1/devices/register')).toHaveLength(1);
    expect(hub.callsTo('POST', '/v1/devices/register')[0]?.body).toEqual({
      pairingCode: '123456',
      name: 'Terminal',
      kind: 'TERMINAL',
    });
    // The code does not stay in the address bar or the history.
    expect(window.location.hash).toBe('');
  });

  it('ignores the code on a terminal that is already paired, and takes it out of the address', async () => {
    localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
    hub.on('POST', '/v1/devices/register', registerOk).install();
    window.location.hash = '#pair=123456';
    render(<App />);
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(hub.callsTo('POST', '/v1/devices/register')).toHaveLength(0);
    expect(window.location.hash).toBe('');
  });

  it('falls back to the typed code when the link’s code is refused', async () => {
    hub
      .on(
        'POST',
        '/v1/devices/register',
        envelope(401, 'PAIRING_CODE_INVALID', 'That pairing code is wrong, used or expired'),
      )
      .install();
    window.location.hash = '#pair=654321';
    render(<App />);
    await screen.findByRole('heading', { name: 'Pair this terminal with the hub' });
    await textShown('That pairing code is wrong, used or expired. Ask for a new one.');
    // On the screen itself, not only in a toast that goes away.
    await waitFor(() => {
      expect(document.querySelector('.pos-banner-error')?.textContent).toContain(
        'That pairing code is wrong',
      );
    });
    expect(localStorage.getItem(DEVICE_KEY)).toBeNull();
    expect(window.location.hash).toBe('');
    // Not tried again on its own.
    expect(hub.callsTo('POST', '/v1/devices/register')).toHaveLength(1);
  });

  it('takes nothing but six digits from the link', async () => {
    hub.on('POST', '/v1/devices/register', registerOk).install();
    for (const hash of ['#pair=12345', '#pair=1234567', '#pair=12345a', '#other=123456']) {
      window.location.hash = hash;
      const view = render(<App />);
      await screen.findByRole('heading', { name: 'Pair this terminal with the hub' });
      view.unmount();
    }
    expect(hub.callsTo('POST', '/v1/devices/register')).toHaveLength(0);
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

  // Found by hand: after tapping a name, a PIN typed on a keyboard went nowhere.
  it('takes a keyboard PIN after a name is tapped', async () => {
    localStorage.setItem(DEVICE_KEY, DEVICE_TOKEN);
    hub.install();
    render(<App />);
    await screen.findByRole('heading', { name: 'Sign in' });
    const owner = await screen.findByRole('button', { name: /Owner \(dev\)/ });
    fireEvent.click(owner);
    owner.focus();
    for (const key of '1234') fireEvent.keyDown(owner, { key });
    expect(screen.getByText('4 of 6 digits entered')).toBeTruthy();
    await act(() => {
      fireEvent.keyDown(owner, { key: 'Enter' });
      return Promise.resolve();
    });
    await screen.findByRole('heading', { name: 'Main menu' });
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

    await screen.findByRole('heading', { name: 'Main menu' });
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
    expect(screen.getByRole('heading', { name: 'Main menu' })).toBeTruthy();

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
  it('F5 asks the hub for delivery and F7 opens the table picker', async () => {
    hub.on(
      'POST',
      '/v1/orders',
      envelope(422, 'DELIVERY_ZONE_REQUIRED', 'Choose a delivery zone before pricing'),
    );
    await signIn();
    await press('F5');
    await textShown('Choose a delivery zone before pricing');
    expect(hub.callsTo('POST', '/v1/orders')[0]?.body).toMatchObject({
      fulfillment: { type: 'DELIVERY' },
    });
    await press('F7');
    expect(await screen.findByRole('dialog', { name: 'Table number' })).toBeTruthy();
  });
  // Q-67 replaced the menu group tiles: the main menu's "Take an order" opens on the pizzas.
  it('Take an order opens order entry on the pizzas, the type left for Finish order', async () => {
    await signIn();
    const tiles = within(screen.getByRole('group', { name: 'Main menu' }));
    expect(tiles.getByRole('button', { name: 'Take an order' })).toBeTruthy();
    expect(tiles.getByRole('button', { name: 'Open orders' })).toBeTruthy();
    fireEvent.click(tiles.getByRole('button', { name: 'Take an order' }));
    await screen.findByRole('button', { name: /Finish & pay/ });
    // The draft still has a type in its data: pickup, exactly as before.
    expect(hub.callsTo('POST', '/v1/orders')[0]?.body).toMatchObject({
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
    });
    const groups = within(screen.getByRole('navigation', { name: 'Categories' }));
    expect(groups.getByRole('button', { name: /^Pizza/ }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks the type at Send after Take an order, but not after a quick start key', async () => {
    const withLine = () => {
      const base = draftSnapshot({ type: 'PICKUP' }, 2);
      const line = {
        lineId: 'l1',
        itemId: 'breadsticks',
        variantId: 'regular',
        quantity: 1,
        modifiers: [],
      };
      return { ...base, cart: { ...base.cart, lines: [line] } };
    };
    hub
      .on('POST', `/v1/orders/${ORDER_ID}/revise`, () => ({ status: 200, body: withLine() }))
      .on('POST', `/v1/orders/${ORDER_ID}/submit`, () => ({
        status: 200,
        body: { ...withLine(), revision: 3, fulfillmentStatus: 'ACCEPTED', displayNumber: 4 },
      }))
      .on('POST', `/v1/orders/${ORDER_ID}/fulfillment`, () => ({
        status: 200,
        body: { ...withLine(), revision: 4, fulfillmentStatus: 'IN_PRODUCTION', displayNumber: 4 },
      }));
    const addSticks = async () => {
      fireEvent.click(
        within(screen.getByRole('navigation', { name: 'Categories' })).getByRole('button', {
          name: /^Appetizers/,
        }),
      );
      fireEvent.click(await screen.findByRole('button', { name: /Bread Sticks/ }));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: /Finish & pay/ }).hasAttribute('disabled')).toBe(
          false,
        );
      });
    };
    await signIn();
    fireEvent.click(screen.getByRole('button', { name: 'Take an order' }));
    await screen.findByRole('button', { name: /Finish & pay/ });
    await addSticks();
    fireEvent.click(screen.getByRole('button', { name: /Finish & pay/ }));
    const finish = await screen.findByRole('dialog', { name: 'Finish order' });
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)).toHaveLength(0);
    // This principal has no customer access: the hub decides, as it does for every order.
    fireEvent.click(within(finish).getByRole('button', { name: 'Pickup' }));
    // Then the order and how it is paid; nothing is sent before Done.
    await screen.findByRole('dialog', { name: 'Finish & pay' });
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)).toHaveLength(0);
    await holdAndDone();
    await screen.findByRole('heading', { name: 'Main menu' });
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)).toHaveLength(1);

    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    await addSticks();
    fireEvent.click(screen.getByRole('button', { name: /Finish & pay/ }));
    // A quick start key chose the type: straight to Finish & pay, no type question.
    expect(screen.queryByRole('dialog', { name: 'Finish order' })).toBeNull();
    await holdAndDone();
    await screen.findByRole('heading', { name: 'Main menu' });
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)).toHaveLength(2);
  });

  it('the main menu shows no back office tiles to staff without those permissions', async () => {
    await signIn();
    expect(screen.queryByRole('navigation', { name: 'Back office' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'Main menu' })).toBeTruthy();
  });

  it('F6 creates a PICKUP draft carrying both tokens and an Idempotency-Key', async () => {
    await signIn();
    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    expect(screen.getByText('Pickup', { selector: 'strong' })).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Categories' })).toBeTruthy();

    const create = hub.callsTo('POST', '/v1/orders')[0];
    expect(create?.headers['x-device-token']).toBe(DEVICE_TOKEN);
    expect(create?.headers['authorization']).toBe(`Bearer ${STAFF_TOKEN}`);
    expect(create?.headers['idempotency-key']).toMatch(UUID);
    expect(create?.body).toMatchObject({
      channel: 'COUNTER',
      fulfillment: { type: 'PICKUP' },
      cart: { lines: [], couponCodes: [] },
    });
    // The id is made on the device (local-first), so an order started offline keeps it.
    expect((create?.body as { id: string }).id).toMatch(UUID);
  });
  it('does not create an order behind a shell-owned caller dialog', async () => {
    await signIn();
    render(
      <Sheet open title="Incoming calls" onClose={vi.fn()}>
        <button>Review caller</button>
      </Sheet>,
    );
    fireEvent.keyDown(screen.getByRole('button', { name: 'Review caller' }), { key: 'F6' });
    expect(hub.callsTo('POST', '/v1/orders')).toHaveLength(0);
    expect(screen.getByRole('heading', { name: 'Main menu' })).toBeTruthy();
  });

  it('Dine-in asks for a table and sends tableNumber', async () => {
    await signIn();
    fireEvent.click(screen.getByRole('button', { name: 'Dine-in' }));
    const sheet = within(await screen.findByRole('dialog'));
    expect(sheet.getByRole('heading', { name: 'Table number' })).toBeTruthy();
    pressDigits('12', sheet);
    fireEvent.click(sheet.getByRole('button', { name: 'Start dine-in order' }));

    await screen.findByRole('button', { name: /Finish & pay/ });
    expect(screen.getByText(/table 12/)).toBeTruthy();
    const create = hub.callsTo('POST', '/v1/orders')[0];
    expect(create?.body).toMatchObject({ fulfillment: { type: 'DINE_IN', tableNumber: '12' } });
  });

  it('Future asks for a time and sends scheduledAt with the browser offset', async () => {
    await signIn();
    await press('F8');
    const sheet = within(await screen.findByRole('dialog'));
    fireEvent.click(sheet.getByRole('button', { name: 'Start future order' }));
    expect(sheet.getByRole('alert').textContent).toBe('Pick a date and time.');
    fireEvent.change(sheet.getByLabelText('Date and time'), {
      target: { value: '2026-11-07T17:30' },
    });
    fireEvent.click(sheet.getByRole('button', { name: 'Start future order' }));

    await screen.findByRole('button', { name: /Finish & pay/ });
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
    expect(screen.getByRole('heading', { name: 'Main menu' })).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/orders')[0]?.body).toMatchObject({
      fulfillment: { type: 'DELIVERY' },
    });
  });

  it('with the hub down, starts the order on this terminal, queues every step, and replays them in order when the hub is back', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hub.on('GET', '/v1/health', DOWN).on('POST', '/v1/orders', DOWN);
    const outbox = await signIn();
    await textShown(
      'The hub is not answering. Orders are saved on this terminal and sent when it is back.',
    );
    expect(document.body.textContent).not.toMatch(/Store server/);
    const header = screen.getByRole('banner');
    expect(header.querySelector('[data-light="hub"]')?.getAttribute('data-state')).toBe('down');

    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    await textShown(/1 change on this terminal not yet sent/);
    const id = (await outbox.list())[0]?.orderId ?? '';
    expect(id).toMatch(UUID);

    fireEvent.click(screen.getByRole('button', { name: /Appetizers/ }));
    fireEvent.click(screen.getByRole('button', { name: /Bread Sticks/ }));
    await screen.findByText('Bread Sticks');
    expect(screen.getByLabelText('price pending')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Finish & pay/ }));
    // The hub does not have the order yet: only On hold can be chosen.
    const pay = within(await screen.findByRole('dialog', { name: 'Finish & pay' }));
    expect(pay.queryByRole('button', { name: /^Cash/ })).toBeNull();
    await holdAndDone();
    await screen.findByRole('heading', { name: 'Main menu' });
    await textShown(/4 changes on this terminal not yet sent/);
    const queued = await outbox.list();
    expect(queued.map((e) => e.kind)).toEqual(['create', 'revise', 'submit', 'fire']);
    // Only the first create was ever tried while the hub was away.
    expect(hub.callsTo('POST', '/v1/orders')).toHaveLength(1);

    // The hub comes back: the next probe drains the queue in order, same keys as first issued.
    const base = draftSnapshot({ type: 'PICKUP' });
    const at = (revision: number, extra: Record<string, unknown> = {}) => ({
      status: 200,
      body: { ...base, id, revision, ...extra },
    });
    hub
      .on('GET', '/v1/health', HUB_UP)
      .on('POST', '/v1/orders', { status: 201, body: { ...base, id } })
      .on('POST', `/v1/orders/${id}/revise`, at(2))
      .on(
        'POST',
        `/v1/orders/${id}/submit`,
        at(3, { fulfillmentStatus: 'ACCEPTED', displayNumber: 9 }),
      )
      .on(
        'POST',
        `/v1/orders/${id}/fulfillment`,
        at(4, { fulfillmentStatus: 'IN_PRODUCTION', displayNumber: 9 }),
      )
      .install();
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    await textShown('Order #9 sent to the kitchen');
    await waitFor(() => {
      expect(screen.queryByText(/not yet sent/)).toBeNull();
    });
    expect(await outbox.count()).toBe(0);
    const replayed = hub.calls.filter((c) => c.method === 'POST' && c.url.includes('/v1/orders'));
    expect(replayed.slice(-4).map((c) => c.url)).toEqual([
      '/v1/orders',
      `/v1/orders/${id}/revise`,
      `/v1/orders/${id}/submit`,
      `/v1/orders/${id}/fulfillment`,
    ]);
    expect(replayed.slice(-4).map((c) => c.headers['idempotency-key'])).toEqual(
      queued.map((e) => e.idempotencyKey),
    );
    expect(
      replayed.slice(-3).map((c) => (c.body as { expectedRevision: number }).expectedRevision),
    ).toEqual([1, 2, 3]);
  });

  it('comes back to the open order after a lock, with its lines, without starting a new one', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hub.on('POST', '/v1/auth/pin', loginResponse(60));
    hub.on('POST', `/v1/orders/${ORDER_ID}/revise`, {
      status: 200,
      body: {
        ...draftSnapshot({ type: 'PICKUP' }, 2),
        cart: {
          lines: [
            {
              lineId: 'l-1',
              itemId: 'breadsticks',
              variantId: 'regular',
              quantity: 1,
              modifiers: [],
            },
          ],
          couponCodes: [],
          declinedComplimentary: [],
        },
      },
    });
    await signIn();
    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    fireEvent.click(screen.getByRole('button', { name: /Appetizers/ }));
    fireEvent.click(screen.getByRole('button', { name: /Bread Sticks/ }));
    await screen.findByText('Bread Sticks');

    act(() => {
      vi.advanceTimersByTime(65_000);
    });
    await screen.findByRole('heading', { name: 'Sign in' });
    pressDigits('1234');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    await screen.findByRole('button', { name: /Finish & pay/ });
    expect(screen.getByText('Bread Sticks')).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/orders')).toHaveLength(1);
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

describe('open orders board (M3-T14)', () => {
  it('opens from the header button or F9, lists the hub orders, and F9 or Esc returns', async () => {
    hub.on('GET', '/v1/orders', {
      status: 200,
      body: {
        orders: [
          {
            id: ORDER_ID,
            revision: 3,
            channel: 'COUNTER',
            fulfillmentStatus: 'READY',
            paymentStatus: 'UNPAID',
            displayNumber: 21,
            businessDate: '2026-11-07',
            createdAt: '2026-11-07T18:00:00.000Z',
            updatedAt: '2026-11-07T18:05:00.000Z',
            fulfillmentType: 'PICKUP',
            scheduledAt: null,
            totalCents: 3763,
            lineCount: 1,
          },
        ],
      },
    });
    await signIn();
    fireEvent.click(screen.getByRole('button', { name: /Orders/ }));
    await screen.findByRole('heading', { name: 'Open orders' });
    expect(await screen.findByRole('button', { name: /Order #21, Pickup, Ready/ })).toBeTruthy();
    await press('F9');
    await screen.findByRole('heading', { name: 'Main menu' });
    await press('F9');
    await screen.findByRole('heading', { name: 'Open orders' });
    await press('Escape');
    await screen.findByRole('heading', { name: 'Main menu' });
  });

  it('opens a sent order from the board for editing and comes back to the board on Done', async () => {
    const sentSnapshot = {
      ...draftSnapshot({ type: 'PICKUP' }, 3),
      fulfillmentStatus: 'IN_PRODUCTION',
      displayNumber: 21,
    };
    hub
      .on('GET', '/v1/orders', {
        status: 200,
        body: {
          orders: [
            {
              id: ORDER_ID,
              revision: 3,
              channel: 'COUNTER',
              fulfillmentStatus: 'IN_PRODUCTION',
              paymentStatus: 'UNPAID',
              displayNumber: 21,
              businessDate: '2026-11-07',
              createdAt: '2026-11-07T18:00:00.000Z',
              updatedAt: '2026-11-07T18:05:00.000Z',
              fulfillmentType: 'PICKUP',
              scheduledAt: null,
              totalCents: 0,
              lineCount: 0,
            },
          ],
        },
      })
      .on('GET', `/v1/orders/${ORDER_ID}`, { status: 200, body: sentSnapshot });
    await signIn();
    await press('F9');
    fireEvent.click(await screen.findByRole('button', { name: /Order #21/ }));
    const sheet = within(await screen.findByRole('dialog'));
    fireEvent.click(await sheet.findByRole('button', { name: 'Edit order' }));
    await screen.findByRole('button', { name: /Done/ });
    expect(screen.getByText(/in the kitchen/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Done/ }));
    await screen.findByRole('heading', { name: 'Open orders' });
  });

  it.each([
    { cardPayments: true, collect: true, shown: true },
    { cardPayments: true, collect: false, shown: false },
    { cardPayments: false, collect: true, shown: false },
  ])(
    'offers Pay by card on a sent order only when the hub takes cards and the cashier may collect (%o)',
    async ({ cardPayments, collect, shown }) => {
      const login = loginResponse();
      const session = (login.body as { session: { permissions: string[] } }).session;
      if (collect) session.permissions = [...session.permissions, 'CARD_COLLECT'];
      hub
        .on('POST', '/v1/auth/pin', () => login)
        .on('GET', '/v1/health', {
          status: 200,
          body: {
            status: 'ok',
            location: { id: 'loc_hub', name: "Cassidy's Pizza · Test St" },
            cardPayments,
          },
        })
        .on('GET', '/v1/orders', {
          status: 200,
          body: {
            orders: [
              {
                id: ORDER_ID,
                revision: 3,
                channel: 'COUNTER',
                fulfillmentStatus: 'IN_PRODUCTION',
                paymentStatus: 'UNPAID',
                displayNumber: 21,
                businessDate: '2026-11-07',
                createdAt: '2026-11-07T18:00:00.000Z',
                updatedAt: '2026-11-07T18:05:00.000Z',
                fulfillmentType: 'PICKUP',
                scheduledAt: null,
                totalCents: 0,
                lineCount: 0,
              },
            ],
          },
        })
        .on('GET', `/v1/orders/${ORDER_ID}`, {
          status: 200,
          body: {
            ...draftSnapshot({ type: 'PICKUP' }, 3),
            fulfillmentStatus: 'IN_PRODUCTION',
            displayNumber: 21,
          },
        });
      await signIn();
      // The shop's details (and card support) arrive with the health probe.
      await screen.findByText(/Test St/);
      await press('F9');
      fireEvent.click(await screen.findByRole('button', { name: /Order #21/ }));
      const sheet = within(await screen.findByRole('dialog'));
      fireEvent.click(await sheet.findByRole('button', { name: 'Edit order' }));
      await screen.findByRole('button', { name: /Done/ });
      expect(screen.queryByRole('button', { name: 'Pay by card' }) !== null).toBe(shown);
    },
  );

  it('with the internet down: the light and banner say cards are unavailable, and no card payment starts (ADR-0009)', async () => {
    const login = loginResponse();
    const session = (login.body as { session: { permissions: string[] } }).session;
    session.permissions = [...session.permissions, 'CARD_COLLECT'];
    hub
      .on('POST', '/v1/auth/pin', () => login)
      .on('GET', '/v1/health', {
        status: 200,
        body: {
          status: 'ok',
          location: { id: 'loc_hub', name: "Cassidy's Pizza · Test St" },
          cardPayments: true,
          internet: 'down',
        },
      })
      .on('GET', '/v1/orders', {
        status: 200,
        body: {
          orders: [
            {
              id: ORDER_ID,
              revision: 3,
              channel: 'COUNTER',
              fulfillmentStatus: 'IN_PRODUCTION',
              paymentStatus: 'UNPAID',
              displayNumber: 21,
              businessDate: '2026-11-07',
              createdAt: '2026-11-07T18:00:00.000Z',
              updatedAt: '2026-11-07T18:05:00.000Z',
              fulfillmentType: 'PICKUP',
              scheduledAt: null,
              totalCents: 0,
              lineCount: 0,
            },
          ],
        },
      })
      .on('GET', `/v1/orders/${ORDER_ID}`, {
        status: 200,
        body: {
          ...draftSnapshot({ type: 'PICKUP' }, 3),
          fulfillmentStatus: 'IN_PRODUCTION',
          displayNumber: 21,
        },
      });
    await signIn();
    expect(await screen.findByText('Internet offline: cards unavailable, cash only.')).toBeTruthy();
    expect(screen.getByText(/Offline: cards unavailable, cash only/)).toBeTruthy();
    await press('F9');
    fireEvent.click(await screen.findByRole('button', { name: /Order #21/ }));
    const sheet = within(await screen.findByRole('dialog'));
    fireEvent.click(await sheet.findByRole('button', { name: 'Edit order' }));
    await screen.findByRole('button', { name: /Done/ });
    // No Finish & pay on a sent order; Pay by card opens the sheet only to follow an open payment.
    expect(screen.queryByRole('button', { name: /Finish & pay/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Send & pay/ })).toBeNull();
    let open: unknown[] = [];
    hub.on('GET', `/v1/orders/${ORDER_ID}/card-checkouts`, () => ({
      status: 200,
      body: { checkouts: open },
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Pay by card' }));
    expect(
      await screen.findByText(
        'Internet offline: cards unavailable. No card payment is open on this order: take cash.',
      ),
    ).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/card-checkouts')).toHaveLength(0);
    const cardSheet = within(screen.getByRole('dialog', { name: 'Card payment' }));
    fireEvent.click(firstOf(cardSheet.getAllByRole('button', { name: /Close/ })));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Card payment' })).toBeNull();
    });
    // Review finding: a payment already open (the sheet was closed while it ran) must be
    // followed, never answered with "take cash".
    open = [
      {
        attemptId: '00000000-0000-7000-8000-0000000000a7',
        orderId: ORDER_ID,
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
        lastObservedAt: '2026-11-07T18:06:00.000Z',
      },
    ];
    hub.on('GET', '/v1/card-checkouts/00000000-0000-7000-8000-0000000000a7', {
      status: 200,
      body: open[0],
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Pay by card' }));
    expect(await screen.findByText(/Ask the customer to tap/)).toBeTruthy();
    expect(screen.queryByText(/take cash/)).toBeNull();
    expect(hub.callsTo('POST', '/v1/card-checkouts')).toHaveLength(0);
  });
});

/** The first of several matches (getAllBy already threw if there were none). */
function firstOf(elements: HTMLElement[]): HTMLElement {
  const first = elements[0];
  if (first === undefined) throw new Error('no element');
  return first;
}

describe('pizza builder beside the ticket (SP-1 flow, POS_LAYOUT.md)', () => {
  /** The regular (not pan) tile of a size: the first match, as the regular row comes first. */
  const sizeTile = (builder: HTMLElement, size: RegExp) =>
    firstOf(within(builder).getAllByRole('button', { name: size }));

  it('opens on the Pizza tab at once: size first, then specialties and toppings', async () => {
    await signIn();
    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    const groups = within(screen.getByRole('navigation', { name: 'Categories' }));
    expect(groups.getByRole('button', { name: /^Pizza/ }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    // One Pizza group: no separate specialty tab.
    expect(groups.queryByRole('button', { name: /Specialty Pizzas/ })).toBeNull();
    const builder = await screen.findByRole('region', { name: 'Pizza builder' });
    expect(within(builder).getByRole('heading', { name: 'Pizza' })).toBeTruthy();
    // The bands keep their places from the start (owner photos, 2026-11-09); they fill once
    // a size is chosen.
    const specialties = within(builder).getByRole('region', { name: 'Specialties' });
    expect(within(specialties).queryAllByRole('button')).toHaveLength(0);
    expect(within(specialties).getByText('Choose a size first.')).toBeTruthy();
    fireEvent.click(sizeTile(builder, /^Large/));
    expect(
      await within(builder).findByRole('heading', { name: /Large Cheese Pizza/ }),
    ).toBeTruthy();
    expect(within(specialties).getByRole('button', { name: /Combination/ })).toBeTruthy();
    const ingredients = within(builder).getByRole('region', { name: 'Ingredients' });
    expect(within(ingredients).getByRole('button', { name: /Pepperoni/ })).toBeTruthy();
    // D-3: two rows of seven touch-sized tiles at a time (the last is More), not three
    // squeezed rows.
    expect(within(ingredients).getAllByRole('button').length).toBeLessThanOrEqual(14);
    // The pan version of a size picks size and crust in one tap.
    fireEvent.click(within(builder).getByRole('button', { name: /^Large Pan/ }));
    expect(
      await within(builder).findByRole('heading', { name: /Large Pan Cheese Pizza/ }),
    ).toBeTruthy();
  });

  it('shows the pizza on the ticket as it is built, and Escape starts a fresh one', async () => {
    await signIn();
    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    let builder = await screen.findByRole('region', { name: 'Pizza builder' });
    fireEvent.click(sizeTile(builder, /^Large/));
    const ticket = screen.getByRole('complementary', { name: 'Ticket' });
    expect(await within(ticket).findByLabelText(/Being added: .*Cheese Pizza/)).toBeTruthy();
    fireEvent.keyDown(builder, { key: 'Escape' });
    await waitFor(() => {
      expect(within(ticket).queryByLabelText(/Being added/)).toBeNull();
    });
    // A fresh pizza waits on the Pizza tab, size first again; nothing was cancelled.
    builder = await screen.findByRole('region', { name: 'Pizza builder' });
    expect(within(builder).getByRole('heading', { name: 'Pizza' })).toBeTruthy();
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/cancel`)).toHaveLength(0);
  });

  it('shows a sandwich’s options under the sandwiches, beside the ticket, not over it', async () => {
    await signIn();
    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    fireEvent.click(screen.getByRole('button', { name: /Sandwiches/ }));
    fireEvent.click(await screen.findByRole('button', { name: /Pastrami Sandwich/ }));
    const panel = await screen.findByRole('region', { name: 'Pastrami Sandwich' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('complementary', { name: 'Ticket' })).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /Pastrami Sandwich/ }).getAttribute('aria-pressed'),
    ).toBe('true');
    // Owner, 2026-11-09 (as SP-1's forced modifier group): a forced choice comes first and
    // alone; nothing else shows until it is answered. Owner, 2026-11-13: in the order cheese,
    // chips or salad, dressing (salad only), then the extras.
    const names = (region: HTMLElement) =>
      within(region)
        .getAllByRole('button')
        .map((b) => b.textContent);
    const steps = () => names(within(panel).getByRole('list', { name: 'Steps' }));
    const next = within(panel).getByRole('button', { name: /^Next/ });
    let band = within(panel).getByRole('region', { name: 'Forced choice: Cheese' });
    expect(names(band)).toEqual(['American cheese', 'Swiss cheese', 'No cheese']);
    expect(next.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(band).getByRole('button', { name: 'Swiss cheese' }));
    band = within(panel).getByRole('region', { name: 'Forced choice: Side' });
    expect(names(band)).toEqual(['Chips', 'Side green salad']);
    expect(next.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(band).getByRole('button', { name: 'Chips' }));
    // Chips: no dressing is asked; the extras page comes next and the answers show above it.
    expect(within(panel).queryByRole('region', { name: 'Forced choice: Dressing' })).toBeNull();
    band = within(panel).getByRole('region', { name: 'Choices' });
    // Wave 18: the sandwich meats and pepperoni follow the first four extras.
    expect(names(band)).toEqual([
      'Extra cheese',
      'Onion',
      'Red onion',
      'Jalapeño',
      'Pastrami',
      'Salami',
      'Ham',
      'Turkey',
      'Pepperoni',
    ]);
    // Wave 19: the last page also shows what the sandwich comes with.
    expect(steps()).toEqual(['Cheese: Swiss cheese', 'Side: Chips', 'Extras · Comes with']);
    expect(next.hasAttribute('disabled')).toBe(false);
    // Another sandwich switches the options, as SP-1's specialty row does.
    fireEvent.click(screen.getByRole('button', { name: /Ham Sandwich/ }));
    expect(await screen.findByRole('region', { name: 'Ham Sandwich' })).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Pastrami Sandwich' })).toBeNull();
    fireEvent.keyDown(screen.getByRole('region', { name: 'Ham Sandwich' }), { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Ham Sandwich' })).toBeNull();
    });
  });

  it('asks a pizza’s forced choice first and alone (Pesto Chicken: Bacon or No bacon)', async () => {
    await signIn();
    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    const builder = await screen.findByRole('region', { name: 'Pizza builder' });
    fireEvent.click(sizeTile(builder, /^Medium/));
    await within(builder).findByRole('heading', { name: /Medium Cheese Pizza/ });
    const specialties = within(builder).getByRole('region', { name: 'Specialties' });
    while (within(specialties).queryByRole('button', { name: /^Pesto Chicken/ }) === null)
      fireEvent.click(within(specialties).getByRole('button', { name: /^More specialties/ }));
    fireEvent.click(within(specialties).getByRole('button', { name: /^Pesto Chicken/ }));
    await within(builder).findByRole('heading', { name: /Medium Pesto Chicken/ });
    // The chosen specialty stays in sight: its page does not start over.
    expect(
      within(specialties)
        .getByRole('button', { name: /^Pesto Chicken/ })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    const ingredients = within(builder).getByRole('region', { name: 'Ingredients' });
    expect(within(ingredients).getByText('Forced choice: Bacon, pick one')).toBeTruthy();
    expect(
      within(ingredients)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['BaconRequired', 'No baconRequired']);
    fireEvent.click(within(ingredients).getByRole('button', { name: /^No bacon/ }));
    expect(await within(ingredients).findByRole('button', { name: /^Pepperoni/ })).toBeTruthy();
    expect(within(ingredients).queryByText(/Forced choice/)).toBeNull();
    expect(
      within(ingredients)
        .getByRole('button', { name: /^No bacon/ })
        .getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('asks Pesto Chicken’s bacon on a half too, and keeps the answer with that half’s ingredients', async () => {
    // Owner, 2026-11-09: "The pesto needs to ask even if it's a half pizza."
    await signIn();
    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    const builder = await screen.findByRole('region', { name: 'Pizza builder' });
    fireEvent.click(sizeTile(builder, /^Large/));
    await within(builder).findByRole('heading', { name: /Large Cheese Pizza/ });
    fireEvent.click(within(builder).getByRole('button', { name: /^Split/ }));
    fireEvent.click(
      within(within(builder).getByRole('region', { name: 'Split' })).getByRole('button', {
        name: /^Halves/,
      }),
    );
    const pickPesto = () => {
      const specialties = within(builder).getByRole('region', { name: 'Specialties' });
      while (within(specialties).queryByRole('button', { name: /^Pesto Chicken/ }) === null)
        fireEvent.click(within(specialties).getByRole('button', { name: /^More specialties/ }));
      fireEvent.click(within(specialties).getByRole('button', { name: /^Pesto Chicken/ }));
    };
    const ingredients = () => within(builder).getByRole('region', { name: 'Ingredients' });
    const tiles = () =>
      within(ingredients())
        .getAllByRole('button')
        .map((b) => b.textContent);
    // D-3: the ingredients are two rows to a page. Count a name on every page, then turn
    // back to the first.
    const onEveryPage = (name: RegExp): number => {
      let count = within(ingredients()).queryAllByRole('button', { name }).length;
      let turned = 0;
      for (;;) {
        const more = within(ingredients()).queryByRole('button', { name: /^More ingredients/ });
        if (more === null) break;
        fireEvent.click(more);
        turned += 1;
        count += within(ingredients()).queryAllByRole('button', { name }).length;
      }
      for (; turned > 0; turned -= 1)
        fireEvent.click(
          within(ingredients()).getByRole('button', { name: /^Back to ingredients/ }),
        );
      return count;
    };
    pickPesto();
    await within(ingredients()).findByText('Forced choice: Bacon, pick one');
    expect(tiles()).toEqual(['BaconRequired', 'No baconRequired']);
    fireEvent.click(within(ingredients()).getByRole('button', { name: /^Bacon\s*Required/ }));
    // Answered: the half's ingredients return, the pesto recipe on, the answer kept in sight.
    expect(await within(ingredients()).findByText('Ingredients on the left half')).toBeTruthy();
    expect(
      within(ingredients())
        .getByRole('button', { name: /^Bacon\s*Required/ })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    expect(
      within(ingredients())
        .getByRole('button', { name: /^No bacon/ })
        .getAttribute('aria-pressed'),
    ).toBe('false');
    expect(onEveryPage(/^Chicken/)).toBe(1);
    // The half's own recipe shows as on it, its sauce included.
    expect(
      within(ingredients())
        .getByRole('button', { name: /^Pesto sauce\s*Included/ })
        .getAttribute('aria-pressed'),
    ).toBe('true');
    // The extra-topping Bacon is a tile of its own, told apart from the answer.
    expect(onEveryPage(/^Bacon/)).toBe(2);
    // The other half is asked on its own.
    fireEvent.click(within(builder).getByRole('button', { name: /^Right half/ }));
    pickPesto();
    await within(ingredients()).findByText('Forced choice: Bacon, pick one');
    fireEvent.click(within(ingredients()).getByRole('button', { name: /^No bacon/ }));
    expect(await within(ingredients()).findByText('Ingredients on the right half')).toBeTruthy();
    // Back on the left half, its own answer is still there.
    fireEvent.click(within(builder).getByRole('button', { name: /^Left half/ }));
    expect(
      within(ingredients())
        .getByRole('button', { name: /^Bacon\s*Required/ })
        .getAttribute('aria-pressed'),
    ).toBe('true');
  });

  it('lets another group take over while no size is chosen, and keeps a pizza the hub would not price', async () => {
    await signIn();
    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    const builder = await screen.findByRole('region', { name: 'Pizza builder' });
    fireEvent.click(sizeTile(builder, /^Large/));
    await within(builder).findByRole('heading', { name: /Large Cheese Pizza/ });
    // A pizza that cannot be added (here the hub refuses to price it) is never thrown away
    // by a tab: finish or cancel it first.
    fireEvent.click(screen.getByRole('button', { name: /Appetizers/ }));
    expect(await screen.findByText('Finish this pizza first')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Pizza builder' })).toBeTruthy();
    fireEvent.keyDown(builder, { key: 'Escape' });
    await within(await screen.findByRole('region', { name: 'Pizza builder' })).findByRole(
      'heading',
      { name: 'Pizza' },
    );
    fireEvent.click(screen.getByRole('button', { name: /Appetizers/ }));
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Pizza builder' })).toBeNull();
    });
    expect(screen.getByRole('button', { name: /Bread Sticks/ })).toBeTruthy();
  });
  it('adds a finished pizza when another group is tapped, as SP-1 does', async () => {
    // The hub is away: the pizza goes on unpriced, as Next would add it (M3-T13).
    hub.on('POST', '/v1/orders/quote', { status: 0 });
    hub.on('POST', `/v1/orders/${ORDER_ID}/revise`, {
      status: 200,
      body: draftSnapshot({ type: 'PICKUP' }, 2),
    });
    await signIn();
    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    const builder = await screen.findByRole('region', { name: 'Pizza builder' });
    fireEvent.click(sizeTile(builder, /^Large/));
    await within(builder).findByRole('heading', { name: /Large Cheese Pizza/ });
    await waitFor(() => {
      expect(within(builder).getByRole('button', { name: /^Next/ }).hasAttribute('disabled')).toBe(
        false,
      );
    });
    fireEvent.click(screen.getByRole('button', { name: /Appetizers/ }));
    expect(await screen.findByRole('button', { name: /Bread Sticks/ })).toBeTruthy();
    await waitFor(() => {
      expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/revise`)).toHaveLength(1);
    });
    const events = (
      hub.callsTo('POST', `/v1/orders/${ORDER_ID}/revise`)[0]?.body as {
        events: { type: string; line: { quantity: number } }[];
      }
    ).events;
    expect(events.map((e) => e.type)).toEqual(['LineAdded']);
    expect(events[0]?.line.quantity).toBe(1);
    expect(screen.queryByText('Finish this pizza first')).toBeNull();
    expect(screen.queryByRole('region', { name: 'Pizza builder' })).toBeNull();
  });

  it('keeps the order buttons in the corner beside the work area, not under the ticket', async () => {
    await signIn();
    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    const ticket = screen.getByRole('complementary', { name: 'Ticket' });
    expect(within(ticket).queryByRole('button', { name: /Finish & pay/ })).toBeNull();
    expect(within(ticket).queryByRole('button', { name: /Discard/ })).toBeNull();
    const corner = screen.getByRole('group', { name: 'Order actions' });
    expect(
      within(corner)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual([
      expect.stringMatching(/^Discard order/),
      // Wave 20 (owner, 2026-11-14): the Discounts button sits with the order's buttons.
      expect.stringMatching(/^Discounts/),
      // Wave 21 (owner, 2026-11-14): "then there should be a button for lunch specials".
      expect.stringMatching(/^Lunch specials/),
      // Note 11 (owner, 2026-11-25): "a button on the order taking screen that says 'on hold'".
      expect.stringMatching(/^On hold/),
      expect.stringMatching(/^Finish & pay/),
    ]);
    // The pizza's own buttons sit just above, the last of them Next.
    const pizza = await screen.findByRole('group', { name: 'Pizza actions' });
    expect(within(pizza).getAllByRole('button').at(-1)?.textContent).toMatch(/^Next/);
    // Away from the pizza, the next item's quantity takes the corner's left side.
    expect(screen.queryByRole('group', { name: 'Next item' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Appetizers/ }));
    const next = await screen.findByRole('group', { name: 'Next item' });
    fireEvent.click(within(next).getByRole('button', { name: 'One more' }));
    expect(within(next).getByLabelText('Next item quantity').textContent).toBe('2');
  });

  it('is cancelled by the idle lock and does not reappear over the next order', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hub.on('POST', '/v1/auth/pin', loginResponse(60));
    await signIn();
    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    const builder = await screen.findByRole('region', { name: 'Pizza builder' });
    fireEvent.click(firstOf(within(builder).getAllByRole('button', { name: /^Large/ })));
    await screen.findByRole('heading', { name: /Large Cheese Pizza/ });

    act(() => {
      vi.advanceTimersByTime(65_000);
    });
    await screen.findByRole('heading', { name: 'Sign in' });
    expect(screen.queryByRole('heading', { name: /Large Cheese Pizza/ })).toBeNull();

    pressDigits('1234');
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    // The terminal keeps its open order across the lock; the stale builder must not come back over it.
    await screen.findByRole('button', { name: /Finish & pay/ });
    expect(screen.queryByRole('heading', { name: /Large Cheese Pizza/ })).toBeNull();
    // The old builder's promise resolved as cancelled: nothing was added to the abandoned draft.
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/revise`)).toHaveLength(0);
  });
});

describe('order placeholder', () => {
  it('Discard order cancels the draft with a reason and returns to the order-type screen', async () => {
    await signIn();
    await press('F6');
    await screen.findByRole('button', { name: /Finish & pay/ });
    fireEvent.click(screen.getByRole('button', { name: 'Discard order' }));
    await screen.findByRole('heading', { name: 'Main menu' });

    const cancel = hub.callsTo('POST', `/v1/orders/${ORDER_ID}/cancel`)[0];
    expect(cancel?.body).toEqual({ expectedRevision: 1, reason: 'discarded' });
    expect(cancel?.headers['idempotency-key']).toMatch(UUID);
    expect(cancel?.headers['authorization']).toBe(`Bearer ${STAFF_TOKEN}`);
  });
});
