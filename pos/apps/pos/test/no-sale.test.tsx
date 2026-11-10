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
    expect(await screen.findByText('No sale logged')).toBeTruthy();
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
    await screen.findByText('No sale logged');
    expect(hub.callsTo('POST', NO_SALE)).toHaveLength(1);
    // Afterwards it can be pressed again: a new press, a new key.
    await waitFor(() => {
      expect(button().disabled).toBe(false);
    });
    fireEvent.click(button());
    await waitFor(() => {
      expect(hub.callsTo('POST', NO_SALE)).toHaveLength(2);
    });
    const [first, second] = hub.callsTo('POST', NO_SALE);
    expect(second?.headers['idempotency-key']).not.toBe(first?.headers['idempotency-key']);
  });

  it('staff who may not open it get a cashier or manager PIN, for this opening only', async () => {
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
    expect(await screen.findByText('Approval needed')).toBeTruthy();
    expect(
      screen.getByText(/A cashier's or manager's PIN is needed to open the register/),
    ).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Cashier or manager PIN' })).toBeTruthy();
    for (const digit of ['2', '2', '2', '2'])
      fireEvent.click(screen.getByRole('button', { name: digit }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(await screen.findByText('No sale logged')).toBeTruthy();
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
    expect(await screen.findByText('The register did not open')).toBeTruthy();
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
      expect(await screen.findByText('Check the register')).toBeTruthy();
      expect(screen.getByText(/The hub could not confirm whether it opened/)).toBeTruthy();
      expect(screen.getByText(/press No sale again/)).toBeTruthy();
      expect(screen.queryByText('No sale logged')).toBeNull();
      await waitFor(() => {
        expect(button().disabled).toBe(false);
      });
    },
  );
});
