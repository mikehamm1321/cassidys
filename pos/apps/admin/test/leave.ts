import { expect } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { navItem } from './render';

/**
 * Try to leave through the side menu (`to`), expect the shared question naming `what`, and
 * answer Stay. The view is still there afterwards.
 */
export async function expectAskedAndStay(to: string, what: string): Promise<void> {
  fireEvent.click(await navItem(to));
  const ask = await screen.findByRole('alertdialog', { name: 'Leave without saving?' });
  expect(ask.textContent).toContain(`Your changes to ${what} will be lost.`);
  fireEvent.click(within(ask).getByRole('button', { name: 'Stay' }));
  await waitFor(() => {
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });
}

/** Leave through the side menu (`to`) and expect no question: nothing was unsaved. */
export async function expectLeavesFreely(to: string, heading: string | RegExp): Promise<void> {
  fireEvent.click(await navItem(to));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  await screen.findByRole('heading', { name: heading });
}
