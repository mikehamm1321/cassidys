import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ToastProvider } from '@cassidys/ui';
import { HomeScreen } from '../src/home/HomeScreen';
import { backOfficeAddress, backOfficeLinks, carrySignIn } from '../src/home/backOffice';
import { memoryOutbox } from '../src/outbox';
import { createOrderClient } from '../src/sync';

/** Q-67: the POS opens on a main menu, as SelbySoft's first screen did. */
function renderHome(
  permissions: string[],
  extra: Partial<React.ComponentProps<typeof HomeScreen>> = {},
) {
  const props = {
    onOpenBoard: vi.fn(),
    onOpenDispatch: vi.fn(),
    onOpenDrivers: vi.fn(),
    onOpenPrinting: vi.fn(),
    onStarted: vi.fn(),
  };
  render(
    <ToastProvider>
      <HomeScreen
        client={createOrderClient(memoryOutbox())}
        permissions={permissions}
        adminUrl="/admin/"
        {...props}
        {...extra}
      />
    </ToastProvider>,
  );
  return props;
}

describe('the main menu', () => {
  it('puts order taking first, then the front-desk tools, each with its key', async () => {
    const props = renderHome(['ORDER_CREATE']);
    const tiles = within(screen.getByRole('group', { name: 'Main menu' }))
      .getAllByRole('button')
      .map((b) => b.getAttribute('aria-label'));
    expect(tiles).toEqual([
      'Take an order',
      'Open orders',
      'Dispatch',
      'Driver shifts',
      'Print manager',
    ]);
    await act(() => Promise.resolve());
    for (const key of ['F3', 'F4', 'F10']) fireEvent.keyDown(window, { key });
    expect(props.onOpenDispatch).toHaveBeenCalledTimes(1);
    expect(props.onOpenDrivers).toHaveBeenCalledTimes(1);
    expect(props.onOpenPrinting).toHaveBeenCalledTimes(1);
    // The four order types stay as quick starts with their keys (F5–F8).
    const quick = within(screen.getByRole('group', { name: 'Start as' }));
    expect(quick.getAllByRole('button').map((b) => b.getAttribute('aria-label'))).toEqual([
      'Delivery',
      'Pickup',
      'Dine-in',
      'Future',
    ]);
  });

  it('shows the AI orders tile only while some wait', () => {
    const onOpenAiOrders = vi.fn();
    renderHome([], { aiWaiting: 2, onOpenAiOrders });
    fireEvent.click(screen.getByRole('button', { name: 'AI orders: 2 waiting' }));
    expect(onOpenAiOrders).toHaveBeenCalled();
  });

  it('links the back office in this tab, only for the tabs the person may open', () => {
    renderHome(['MENU_EDIT', 'REPORTS_VIEW', 'TIME_MANAGE']);
    const office = within(screen.getByRole('navigation', { name: 'Back office' }));
    const links = office.getAllByRole('link');
    expect(
      links.map((l) => [l.textContent, l.getAttribute('href'), l.getAttribute('target')]),
    ).toEqual([
      ['Master filesMenu and prices', '/admin/#editor', null],
      ['ReportsSales and the day', '/admin/#reports', null],
      ['SettingsShop settings', '/admin/#settings', null],
    ]);
  });

  // The owner: "have the option for back office appear on the screen when logged in as owner".
  it('shows a Back office tile on the main menu, and names the shortcuts under it', async () => {
    const onOpenOffice = vi.fn();
    renderHome(['ORDER_CREATE', 'MENU_EDIT', 'REPORTS_VIEW'], {
      onOpenOffice,
      officeAddress: (href) => Promise.resolve(`${href}&pair=123456`),
    });
    const menu = within(screen.getByRole('group', { name: 'Main menu' }));
    const tile = menu.getByRole('button', { name: 'Back office' });
    expect(screen.getByRole('heading', { name: 'Back office' })).toBeTruthy();
    fireEvent.click(tile);
    await vi.waitFor(() => {
      expect(onOpenOffice).toHaveBeenCalledWith('/admin/&pair=123456');
    });
    // A shortcut goes the same way, to its own tab.
    fireEvent.click(screen.getByRole('link', { name: /Reports/ }));
    await vi.waitFor(() => {
      expect(onOpenOffice).toHaveBeenLastCalledWith('/admin/#reports&pair=123456');
    });
    expect(onOpenOffice).toHaveBeenCalledTimes(2);
  });

  it('shows no Back office tile to someone who may open none of it', () => {
    renderHome(['ORDER_CREATE', 'CUSTOMER_VIEW']);
    expect(screen.queryByRole('button', { name: 'Back office' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Back office' })).toBeNull();
    expect(screen.queryByRole('navigation', { name: 'Back office' })).toBeNull();
  });

  it('hands the back office a fresh pairing code only when it needs one and the person may make one', async () => {
    const mint = vi.fn(() => Promise.resolve('123456'));
    const owner = ['REPORTS_VIEW', 'DEVICE_REGISTER'];
    // Not paired yet, and the owner may pair devices: a code rides after the #.
    expect(
      await backOfficeAddress('/admin/#reports', { permissions: owner, paired: false, mint }),
    ).toBe('/admin/#reports&pair=123456');
    expect(await backOfficeAddress('/admin/', { permissions: owner, paired: false, mint })).toBe(
      '/admin/#pair=123456',
    );
    expect(mint).toHaveBeenCalledTimes(2);
    // Already paired: no code is made.
    expect(
      await backOfficeAddress('/admin/#reports', { permissions: owner, paired: true, mint }),
    ).toBe('/admin/#reports');
    // A manager without the permission: no code is asked for; the back office asks for one.
    expect(
      await backOfficeAddress('/admin/#reports', {
        permissions: ['REPORTS_VIEW'],
        paired: false,
        mint,
      }),
    ).toBe('/admin/#reports');
    expect(mint).toHaveBeenCalledTimes(2);
    // The hub cannot give a code: the back office still opens.
    const failing = vi.fn(() => Promise.reject(new Error('hub away')));
    expect(
      await backOfficeAddress('/admin/#reports', {
        permissions: owner,
        paired: false,
        mint: failing,
      }),
    ).toBe('/admin/#reports');
  });

  // One PIN: the sign-in goes along to the back office in this tab.
  it('takes the POS sign-in along when the back office is opened from the main menu', async () => {
    sessionStorage.clear();
    sessionStorage.setItem('cassidys.pos.staffToken', 'pos-staff-token'); // secret-scan: allow
    const onOpenOffice = vi.fn();
    renderHome(['REPORTS_VIEW'], { onOpenOffice, officeAddress: (href) => Promise.resolve(href) });
    expect(sessionStorage.getItem('cassidys.admin.staffToken')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back office' }));
    await vi.waitFor(() => {
      expect(onOpenOffice).toHaveBeenCalledWith('/admin/');
    });
    expect(sessionStorage.getItem('cassidys.admin.staffToken')).toBe('pos-staff-token');
    // The POS keeps its own: Back returns to a signed-in POS.
    expect(sessionStorage.getItem('cassidys.pos.staffToken')).toBe('pos-staff-token');
    sessionStorage.clear();
  });

  it('carries the sign-in only to a back office at this same address, and only when signed in', () => {
    const store = new Map<string, string>();
    const storage = {
      setItem: (key: string, value: string) => void store.set(key, value),
    };
    // Another address (the back office's own dev server): this tab's storage is not its.
    carrySignIn('http://localhost:5174/#reports', 'pos-staff-token', storage);
    carrySignIn('https://elsewhere.example/admin/', 'pos-staff-token', storage);
    expect(store.size).toBe(0);
    // Nobody signed in: nothing to carry.
    carrySignIn('/admin/', undefined, storage);
    expect(store.size).toBe(0);
    carrySignIn('/admin/#reports&pair=123456', 'pos-staff-token', storage);
    expect([...store]).toEqual([['cassidys.admin.staffToken', 'pos-staff-token']]);
    // Storage that refuses (a locked-down kiosk) does not stop the back office opening.
    expect(() => {
      carrySignIn('/admin/', 'pos-staff-token', {
        setItem: () => {
          throw new Error('refused');
        },
      });
    }).not.toThrow();
  });

  it('back office permissions follow the admin tabs', () => {
    expect(backOfficeLinks(['ORDER_CREATE', 'CUSTOMER_VIEW'], '/admin/')).toEqual([]);
    expect(backOfficeLinks(['REPORTS_VIEW'], 'http://localhost:5174').map((l) => l.href)).toEqual([
      'http://localhost:5174/#reports',
    ]);
    expect(backOfficeLinks(['CUSTOMER_PRIVACY'], '/admin/').map((l) => l.id)).toEqual(['settings']);
  });
});
