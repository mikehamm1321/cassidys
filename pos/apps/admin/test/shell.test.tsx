import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { PUBLISH_NOT_YOURS } from '../src/components/ChangesTab';
import { envelope, FakeHub, PRINCIPAL, type FakeResponse } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { getNavItem, navItem, queryNavItem, renderApp } from './render';

let hub: FakeHub;

beforeEach(() => {
  hub = new FakeHub()
    .withDraft(smallMenu(), 3)
    .withPublished(smallMenu())
    .on('GET', '/v1/admin/menu/versions', { status: 200, body: { versions: [] } })
    .on('GET', '/v1/auth/employees', { status: 200, body: { employees: [] } })
    .on('POST', '/v1/auth/logout', { status: 204 });
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { fetch?: unknown }).fetch;
});

const EXPIRED = envelope(401, 'SESSION_EXPIRED', 'Your session timed out; sign in again');
const MANNY = { id: 'e-manny', displayName: 'Manny', roleId: 'MANAGER' };

function pinAnswer(employee: typeof PRINCIPAL.employee, token: string): FakeResponse {
  return {
    status: 201,
    body: {
      token,
      session: {
        id: `s-${token}`,
        employee,
        permissions: PRINCIPAL.permissions,
        deviceId: 'd-test',
        expiresAt: '2026-11-15T23:00:00.000Z',
        idleTimeoutSeconds: 120,
      },
    },
  };
}

/** The first Save gets a 401 (the sign-in ran out), later ones are saved. */
function saveTimesOutOnce(): void {
  let first = true;
  hub.on('PUT', '/v1/admin/menu/draft', () => {
    if (first) {
      first = false;
      return EXPIRED;
    }
    return { status: 200, body: { revision: 4, updatedAt: '2026-11-15T11:00:00.000Z' } };
  });
}

async function editPepperoni(value: string) {
  fireEvent.click(await screen.findByRole('button', { name: /^Toppings & modifiers/ }));
  fireEvent.change(await screen.findByLabelText('Pepperoni large price'), { target: { value } });
}
const pepperoni = () => screen.getByLabelText<HTMLInputElement>('Pepperoni large price');
/** Inside an `inert` part of the page: no pointer, no keyboard, not read out. */
const isInert = (el: Element) => el.closest('[inert]') !== null;

async function enterPin(pin: string) {
  const dialog = await screen.findByRole('dialog', { name: 'Your sign-in timed out' });
  fireEvent.change(within(dialog).getByLabelText('PIN'), { target: { value: pin } });
  fireEvent.click(within(dialog).getByRole('button', { name: 'Sign in' }));
}

describe('the sign-in runs out while someone works (wave 25, job 1)', () => {
  it('keeps every unsaved edit behind a PIN dialog and carries on after the same PIN', async () => {
    saveTimesOutOnce();
    hub.on('POST', '/v1/auth/pin', pinAnswer(PRINCIPAL.employee, 'staff-2')); // secret-scan: allow
    hub.install();
    renderApp();
    await editPepperoni('2.25');
    const save = screen.getByRole('button', { name: 'Save draft' });
    save.focus();
    fireEvent.click(save);

    const dialog = await screen.findByRole('dialog', { name: 'Your sign-in timed out' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(
      within(dialog).getByText('Enter your PIN to carry on. Nothing you typed is lost.'),
    ).toBeTruthy();
    expect(within(dialog).getByText('Owner (dev) was signed in.')).toBeTruthy();
    // The back office stays mounted, unreachable behind the dialog; the PIN has the focus.
    expect(isInert(save)).toBe(true);
    expect(isInert(dialog)).toBe(false);
    await waitFor(() => {
      expect(document.activeElement).toBe(within(dialog).getByLabelText('PIN'));
    });
    expect(pepperoni().value).toBe('2.25');
    expect(sessionStorage.getItem('cassidys.admin.staffToken')).toBeNull();

    await enterPin('1234');
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(isInert(save)).toBe(false);
    expect(pepperoni().value).toBe('2.25');
    expect(screen.getByText('● Unsaved changes')).toBeTruthy();
    // Nothing is sent again by itself; focus is back on Save, which can simply be pressed.
    expect(hub.callsTo('PUT', '/v1/admin/menu/draft')).toHaveLength(1);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Save draft' }));
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Draft saved \(revision 4\)/);
    const put = hub.callsTo('PUT', '/v1/admin/menu/draft');
    expect(put).toHaveLength(2);
    expect(put[1]?.headers['authorization']).toBe('Bearer staff-2');
  });

  it('traps Tab inside the dialog', async () => {
    saveTimesOutOnce();
    hub.install();
    renderApp();
    await editPepperoni('2.25');
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    const dialog = await screen.findByRole('dialog', { name: 'Your sign-in timed out' });
    const signOut = within(dialog).getByRole('button', { name: 'Sign out' });
    signOut.focus();
    fireEvent.keyDown(signOut, { key: 'Tab' });
    const pin = within(dialog).getByLabelText('PIN');
    expect(document.activeElement).toBe(pin);
    fireEvent.keyDown(pin, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(signOut);
  });

  it('asks before a different person takes over: Stay keeps the work, Leave starts clean', async () => {
    saveTimesOutOnce();
    hub.on('POST', '/v1/auth/pin', pinAnswer(MANNY, 'staff-manny')); // secret-scan: allow
    hub.install();
    renderApp();
    await editPepperoni('2.25');
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByRole('dialog', { name: 'Your sign-in timed out' });

    await enterPin('5678');
    const ask = await screen.findByRole('alertdialog', { name: 'Leave without saving?' });
    expect(within(ask).getByText('Your changes to the menu draft will be lost.')).toBeTruthy();
    await waitFor(() => {
      expect(document.activeElement).toBe(within(ask).getByRole('button', { name: 'Stay' }));
    });
    // The timed-out dialog is behind the question now.
    expect(
      isInert(screen.getByRole('dialog', { name: 'Your sign-in timed out', hidden: true })),
    ).toBe(true);
    fireEvent.click(within(ask).getByRole('button', { name: 'Stay' }));
    // Manny's sign-in is ended again; the owner's work waits for the owner.
    await waitFor(() => {
      expect(hub.callsTo('POST', '/v1/auth/logout')).toHaveLength(1);
    });
    expect(hub.callsTo('POST', '/v1/auth/logout')[0]?.headers['authorization']).toBe(
      'Bearer staff-manny',
    );
    expect(screen.getByRole('dialog', { name: 'Your sign-in timed out' })).toBeTruthy();
    expect(pepperoni().value).toBe('2.25');

    await enterPin('5678');
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Leave without saving',
      }),
    );
    expect(await screen.findByText('Manny')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('● Unsaved changes')).toBeNull();
    await editPepperoni('2.00');
    expect(pepperoni().value).toBe('2.00');
  });

  it('signs out from the dialog after the same question', async () => {
    saveTimesOutOnce();
    hub.install();
    renderApp();
    await editPepperoni('2.25');
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    const dialog = await screen.findByRole('dialog', { name: 'Your sign-in timed out' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Sign out' }));
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Leave without saving',
      }),
    );
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
  });
});

describe('the hub idle clock follows the person (wave 25, job 1)', () => {
  it('warns 30 s before, Stay signed in tells the hub, typing reaches it once a minute, an untouched screen times out', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    hub.install();
    renderApp();
    await screen.findByText('Editing draft revision 3');
    const checks = () => hub.callsTo('GET', '/v1/auth/session').length;
    expect(checks()).toBe(1);
    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };

    await advance(70_000);
    expect(screen.queryByText('You will be signed out in 30 seconds.')).toBeNull();
    await advance(15_000);
    expect(screen.getByText('You will be signed out in 30 seconds.')).toBeTruthy();
    expect(checks()).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Stay signed in' }));
    expect(checks()).toBe(2);
    expect(screen.queryByText('You will be signed out in 30 seconds.')).toBeNull();

    // Typing: no request until a minute after the last one, then exactly one.
    fireEvent.keyDown(document.body, { key: 'a' });
    await advance(10_000);
    fireEvent.keyDown(document.body, { key: 'b' });
    await advance(40_000);
    expect(checks()).toBe(2);
    await advance(15_000);
    expect(checks()).toBe(3);

    // Then nobody touches it (last key at 95 s): the notice at 175 s, the lock at 205 s, and
    // no request of its own in between.
    await advance(30_000);
    expect(screen.getByText('You will be signed out in 30 seconds.')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    await advance(30_000);
    expect(await screen.findByRole('dialog', { name: 'Your sign-in timed out' })).toBeTruthy();
    expect(checks()).toBe(3);
    expect(sessionStorage.getItem('cassidys.admin.staffToken')).toBeNull();
  });
});

describe('the side menu follows the permissions (wave 25, job 2)', () => {
  it('a cashier sees the menu read only, with no Save and no Publish', async () => {
    hub.on('GET', '/v1/auth/session', {
      status: 200,
      body: {
        ...PRINCIPAL,
        employee: { id: 'e-cash', displayName: 'Casey', roleId: 'CASHIER' },
        permissions: ['MENU_VIEW', 'ORDER_CREATE', 'CUSTOMER_VIEW', 'PAYMENT_RECORD'],
      },
    });
    hub.install();
    renderApp();
    expect(
      await screen.findByText('You can look, but only a manager can change the menu.'),
    ).toBeTruthy();
    expect(getNavItem('Editor').getAttribute('aria-current')).toBe('page');
    expect(getNavItem('Versions')).toBeTruthy();
    expect(queryNavItem('Changes')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save draft' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^Publish/ })).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: /^Toppings & modifiers/ }));
    expect(
      (await screen.findByLabelText<HTMLInputElement>('Pepperoni large price')).closest('fieldset')
        ?.disabled,
    ).toBe(true);
  });

  // Wave 26: Changes is offered to an editor, to look over; only Publish needs MENU_PUBLISH.
  it('an editor without MENU_PUBLISH saves and sees Changes, but is not offered Publish', async () => {
    hub.on('GET', '/v1/auth/session', {
      status: 200,
      body: { ...PRINCIPAL, permissions: ['MENU_VIEW', 'MENU_EDIT'] },
    });
    hub.install();
    renderApp();
    await editPepperoni('2.25');
    expect(screen.getByRole('button', { name: 'Save draft' })).toBeTruthy();
    expect(screen.queryByText('You can look, but only a manager can change the menu.')).toBeNull();
    fireEvent.click(getNavItem('Changes'));
    expect(await screen.findByText(/^Changes versus/)).toBeTruthy();
    expect(screen.getByText(PUBLISH_NOT_YOURS)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Publish version/ })).toBeNull();
    expect(screen.queryByLabelText('I checked these prices')).toBeNull();
  });
});

describe('leaving with unsaved changes (wave 25, job 3)', () => {
  it('keeps the menu draft across views without asking, and asks on Sign out', async () => {
    hub.install();
    renderApp();
    await editPepperoni('2.25');
    fireEvent.click(getNavItem('Versions'));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(getNavItem('Versions').getAttribute('aria-current')).toBe('page');
    expect(screen.getByText('● Unsaved changes')).toBeTruthy();
    fireEvent.click(getNavItem('Editor'));
    expect(pepperoni().value).toBe('2.25');

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    const ask = await screen.findByRole('alertdialog', { name: 'Leave without saving?' });
    expect(within(ask).getByText('Your changes to the menu draft will be lost.')).toBeTruthy();
    expect(isInert(screen.getByRole('navigation', { name: 'Back office', hidden: true }))).toBe(
      true,
    );
    fireEvent.keyDown(within(ask).getByRole('button', { name: 'Stay' }), { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
    expect(hub.callsTo('POST', '/v1/auth/logout')).toHaveLength(0);
    expect(pepperoni().value).toBe('2.25');

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    fireEvent.click(
      within(await screen.findByRole('alertdialog')).getByRole('button', {
        name: 'Leave without saving',
      }),
    );
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/auth/logout')).toHaveLength(1);
  });

  it('signs out at once when nothing is unsaved', async () => {
    hub.install();
    renderApp();
    await screen.findByText('Editing draft revision 3');
    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByRole('heading', { name: 'Sign in' })).toBeTruthy();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('asks the browser to confirm closing the tab only while something is unsaved', async () => {
    hub
      .on('PUT', '/v1/admin/menu/draft', {
        status: 200,
        body: { revision: 4, updatedAt: '2026-11-15T11:00:00.000Z' },
      })
      .install();
    renderApp();
    const unload = () => {
      const event = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(event);
      return event.defaultPrevented;
    };
    await screen.findByText('Editing draft revision 3');
    expect(unload()).toBe(false);
    await editPepperoni('2.25');
    expect(unload()).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Save draft' }));
    await screen.findByText(/Draft saved \(revision 4\)/);
    await waitFor(() => {
      expect(unload()).toBe(false);
    });
  });
});

describe('the side menu is plain navigation (wave 25, job 4)', () => {
  it('marks the current view and moves focus to the new view heading', async () => {
    hub.install();
    renderApp();
    const editor = await navItem('Editor');
    expect(editor.getAttribute('aria-current')).toBe('page');
    expect(editor.getAttribute('role')).toBeNull();
    expect(screen.queryByRole('tab')).toBeNull();
    expect(screen.getByRole('main')).toBeTruthy();
    fireEvent.click(getNavItem('Versions'));
    expect(editor.getAttribute('aria-current')).toBeNull();
    expect(getNavItem('Versions').getAttribute('aria-current')).toBe('page');
    const heading = screen.getByRole('heading', { name: 'Menu: Versions' });
    await waitFor(() => {
      expect(document.activeElement).toBe(heading);
    });
    expect(within(screen.getByRole('main')).getByRole('heading', { name: 'Menu: Versions' })).toBe(
      heading,
    );
  });
});
