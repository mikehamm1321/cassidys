import { fireEvent, screen, within } from '@testing-library/react';

/**
 * Open one of the Reports view's tabs (Overview, Sales, Menu, Labor, Delivery, Kitchen, Loss
 * prevention, Customers, Money & exports) and return the Sales reports page.
 */
export async function openReportTab(name: string): Promise<HTMLElement> {
  const page = await screen.findByRole('region', { name: 'Sales reports' });
  fireEvent.click(await within(page).findByRole('tab', { name }));
  return page;
}

/**
 * The tab and dates live in the address bar, which jsdom keeps from one test to the next
 * inside a file: every test starts from a clean address.
 */
export function resetReportAddress(): void {
  window.history.replaceState(null, '', '/');
}
