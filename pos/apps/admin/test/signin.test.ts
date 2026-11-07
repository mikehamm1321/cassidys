import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import { envelope, FakeHub, PRINCIPAL } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp } from './render';

let hub: FakeHub;

beforeEach(() => {
  hub = new FakeHub();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

describe('sign-in gate (M3-T02)', () => {
  it('pairs the computer once, then signs in with a PIN and sends both tokens afterwards', async () => {
    hub
      .on('POST', '/v1/devices/register', (call) =>
        (call.body as { pairingCode: string }).pairingCode === '123456'
          ? {
              status: 201,
              body: {
                deviceToken: 'dev-token-1', // secret-scan: allow
                device: { id: 'd1', name: 'Office PC', kind: 'TERMINAL' },
              },
            }
          : envelope(401, 'PAIRING_CODE_INVALID', 'That pairing code is wrong, used or expired'),
      )
      .on('GET', '/v1/auth/employees', {
        status: 200,
        body: { employees: [{ id: 'e1', displayName: 'Owner (dev)', roleId: 'OWNER' }] },
      })
      .on('POST', '/v1/auth/pin', (call) =>
        (call.body as { pin: string }).pin === '1234'
          ? {
              status: 201,
              body: {
                token: 'staff-token-1', // secret-scan: allow
                session: {
                  id: 's1',
                  employee: PRINCIPAL.employee,
                  permissions: PRINCIPAL.permissions,
                  deviceId: 'd1',
                  expiresAt: '2026-11-08T07:00:00.000Z',
                  idleTimeoutSeconds: 120,
                },
              },
            }
          : envelope(401, 'PIN_INVALID', 'Wrong PIN'),
      )
      .withDraft(smallMenu(), 7)
      .withPublished(smallMenu())
      .install();
    renderApp();

    // Pairing first (no device token yet).
    expect(
      await screen.findByRole('heading', { name: 'Pair this computer with the hub' }),
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: '000000' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    expect(await screen.findByText('That pairing code is wrong, used or expired.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Pairing code'), { target: { value: '123456' } });
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));

    // Then the PIN.
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(localStorage.getItem('cassidys.admin.deviceToken')).toBe('dev-token-1');
    const picker = await screen.findByLabelText('Who are you? (optional)');
    fireEvent.change(picker, { target: { value: 'e1' } });
    fireEvent.change(screen.getByLabelText('PIN'), { target: { value: '9999' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(await screen.findByText('Wrong PIN.')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('PIN').value).toBe('');
    fireEvent.change(screen.getByLabelText('PIN'), { target: { value: '1234' } });
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));

    // The editor loads with both tokens on every hub call.
    expect(await screen.findByText('Editing draft revision 7')).toBeTruthy();
    expect(screen.getByText('Owner (dev)')).toBeTruthy();
    const login = hub.callsTo('POST', '/v1/auth/pin').at(-1);
    expect(login?.headers['x-device-token']).toBe('dev-token-1');
    expect(login?.body).toEqual({ pin: '1234', employeeId: 'e1' });
    const draft = hub.callsTo('GET', '/v1/admin/menu/draft')[0];
    expect(draft?.headers['authorization']).toBe('Bearer staff-token-1');
    expect(draft?.headers['x-device-token']).toBe('dev-token-1');
  });

  it('drops back to the PIN screen when the hub says the session ended', async () => {
    localStorage.setItem('cassidys.admin.deviceToken', 'dev-token-1');
    sessionStorage.setItem('cassidys.admin.staffToken', 'stale');
    hub
      .on(
        'GET',
        '/v1/auth/session',
        envelope(401, 'SESSION_EXPIRED', 'Your session timed out; sign in again'),
      )
      .on('GET', '/v1/auth/employees', { status: 200, body: { employees: [] } })
      .install();
    renderApp();
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(screen.getByText('Your session ended. Sign in again.')).toBeTruthy();
    await waitFor(() => {
      expect(sessionStorage.getItem('cassidys.admin.staffToken')).toBeNull();
    });
    // No editor calls were made while signed out.
    expect(hub.callsTo('GET', '/v1/admin/menu/draft')).toEqual([]);
  });
});
