import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToastProvider } from '@cassidys/ui';
import { NoSaleButton } from '../src/register/NoSaleButton';
import { FakeHub, envelope } from './fake-hub';

/**
 * M6-T11: "No sale" on the start screen opens the register and is logged with who pressed
 * it. One tap, as on SP-1; staff who may not open it get the manager PIN sheet.
 */
const NO_SALE = '/v1/register/no-sale';
const OVERRIDE = '/v1/auth/override';
const opened = {
  status: 201,
  body: {
    drawerOpenId: '0190a000-0000-7000-8000-00000000d001',
    requestedAt: '2026-11-10T20:00:00.000Z',
    printerName: 'Receipt',
  },
};
const CHALLENGE = 'c'.repeat(64);
/**
 * Backlog 17: the PIN test failed now and then (once in 20 runs alone). It raced the sheet
 * opening (see the test). Its waits are also longer than the testing library's 1 s default,
 * which the 20 s test limit does not lengthen, as menu-feed's are.
 */
const WAIT = { timeout: 5000 };
const needsManager = () =>
  envelope(403, 'PERMISSION_DENIED', 'A manager needs to open the register', {
    details: { permission: 'NO_SALE', overridable: true, challenge: CHALLENGE },
  });

describe('the No sale button (M6-T11)', () => {
  let hub: FakeHub;
  const onUnavailable = vi.fn();
  const mount = () =>
    render(
      <ToastProvider>
        <NoSaleButton onUnavailable={onUnavailable} />
      </ToastProvider>,
    );
  const button = () => screen.getByRole<HTMLButtonElement>('button', { name: 'No sale' });

  beforeEach(() => {
    hub = new FakeHub();
    onUnavailable.mockClear();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('one tap opens the register and says it was logged', async () => {
    hub.on('POST', NO_SALE, () => opened).install();
    mount();
    fireEvent.click(button());
    expect(await screen.findByText('No sale logged', {}, WAIT)).toBeTruthy();
    expect(screen.getByText(/The register should open now/)).toBeTruthy();
    const calls = hub.callsTo('POST', NO_SALE);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({});
    expect(calls[0]?.headers['idempotency-key']).toMatch(/\S{8,}/);
  });

  it('a second tap while the first is on its way sends nothing more', async () => {
    hub.on('POST', NO_SALE, () => opened).install();
    mount();
    fireEvent.click(button());
    fireEvent.click(button());
    await screen.findByText('No sale logged', {}, WAIT);
    expect(hub.callsTo('POST', NO_SALE)).toHaveLength(1);
    // Afterwards it can be pressed again: a new press, a new key.
    await waitFor(() => {
      expect(button().disabled).toBe(false);
    }, WAIT);
    fireEvent.click(button());
    await waitFor(() => {
      expect(hub.callsTo('POST', NO_SALE)).toHaveLength(2);
    }, WAIT);
    const [first, second] = hub.callsTo('POST', NO_SALE);
    expect(second?.headers['idempotency-key']).not.toBe(first?.headers['idempotency-key']);
  });

  it('a cashier gets the manager PIN sheet, for this opening only', async () => {
    let approved = false;
    hub
      .on('POST', NO_SALE, (call) => {
        if ((call.body as { overrideId?: string }).overrideId === undefined) return needsManager();
        approved = true;
        return opened;
      })
      .on('POST', OVERRIDE, () => ({
        status: 201,
        body: {
          overrideId: '0190a000-0000-7000-8000-00000000d002',
          approvedBy: { id: '0190a000-0000-7000-8000-00000000e001', displayName: 'Riley' },
          permission: 'NO_SALE',
          expiresAt: '2026-11-10T20:02:00.000Z',
        },
      }))
      .install();
    mount();
    fireEvent.click(button());
    // The sheet's <dialog> opens in an effect after its text is on the page: until then the
    // pad cannot be found by role. Wait for the open pad, not the title (backlog 17).
    expect(await screen.findByRole('group', { name: 'Manager PIN' }, WAIT)).toBeTruthy();
    expect(screen.getByText('Manager approval needed')).toBeTruthy();
    expect(screen.getByText(/A manager's PIN is needed to open the register/)).toBeTruthy();
    for (const digit of ['2', '2', '2', '2'])
      fireEvent.click(screen.getByRole('button', { name: digit }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('No sale logged', {}, WAIT)).toBeTruthy();
    expect(approved).toBe(true);
    expect(hub.callsTo('POST', OVERRIDE)[0]?.body).toMatchObject({
      permission: 'NO_SALE',
      challenge: CHALLENGE,
    });
    const calls = hub.callsTo('POST', NO_SALE);
    expect(calls[1]?.body).toEqual({ overrideId: '0190a000-0000-7000-8000-00000000d002' });
    expect(calls[1]?.headers['idempotency-key']).not.toBe(calls[0]?.headers['idempotency-key']);
  });

  it('says plainly when this terminal has no drawer any more, and tells the screen', async () => {
    hub
      .on('POST', NO_SALE, () =>
        envelope(409, 'REGISTER_NO_DRAWER', 'This terminal has no cash drawer set up'),
      )
      .install();
    mount();
    fireEvent.click(button());
    expect(await screen.findByText('The register did not open', {}, WAIT)).toBeTruthy();
    expect(screen.getByText(/no cash drawer set up/)).toBeTruthy();
    expect(onUnavailable).toHaveBeenCalledTimes(1);
  });

  it.each([0, 503])(
    'an uncertain hub reply (%s) does not claim whether the register opened',
    async (status) => {
      hub
        .on('POST', NO_SALE, () =>
          status === 0 ? { status: 0 } : envelope(503, 'HUB_UNAVAILABLE', 'No reply'),
        )
        .install();
      mount();
      fireEvent.click(button());
      expect(await screen.findByText('Check the register', {}, WAIT)).toBeTruthy();
      expect(screen.getByText(/The hub could not confirm whether it opened/)).toBeTruthy();
      expect(screen.getByText(/press No sale again/)).toBeTruthy();
      expect(screen.queryByText('No sale logged')).toBeNull();
      await waitFor(() => {
        expect(button().disabled).toBe(false);
      }, WAIT);
    },
  );
});
