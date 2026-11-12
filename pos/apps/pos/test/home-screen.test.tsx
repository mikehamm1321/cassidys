import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ToastProvider } from '@cassidys/ui';
import { HomeScreen } from '../src/home/HomeScreen';
import { backOfficeLinks } from '../src/home/backOffice';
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

  it('back office permissions follow the admin tabs', () => {
    expect(backOfficeLinks(['ORDER_CREATE', 'CUSTOMER_VIEW'], '/admin/')).toEqual([]);
    expect(backOfficeLinks(['REPORTS_VIEW'], 'http://localhost:5174').map((l) => l.href)).toEqual([
      'http://localhost:5174/#reports',
    ]);
    expect(backOfficeLinks(['CUSTOMER_PRIVACY'], '/admin/').map((l) => l.id)).toEqual(['settings']);
  });
});
