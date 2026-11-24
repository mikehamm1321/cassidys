import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TypedCustomerSheet } from '../src/customers/TypedCustomerSheet';

/**
 * Q-94 (owner, 2026-11-23): with the hub away a cashier was stuck at the customer sheet for
 * anyone not already on an order. Now a name and a phone are typed and the order goes on.
 */
afterEach(cleanup);

const type = (label: string, value: string) => {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
};
const show = (props: Partial<Parameters<typeof TypedCustomerSheet>[0]> = {}) => {
  const onUse = vi.fn(() => Promise.resolve(true));
  const onClose = vi.fn();
  render(<TypedCustomerSheet canEdit onUse={onUse} onClose={onClose} {...props} />);
  return { onUse, onClose };
};

describe('typing a customer while the hub is away (Q-94)', () => {
  it('says why, and puts the typed name and phone on the order, trimmed', async () => {
    const { onUse, onClose } = show();
    expect(screen.getByRole('status').textContent).toMatch(/The hub is not answering/);
    type('Name for the order', '  Riley Example ');
    type('Phone', ' (831) 555-0177 ');
    fireEvent.click(screen.getByRole('button', { name: 'Use for this order' }));
    await waitFor(() => {
      expect(onUse).toHaveBeenCalledWith({ name: 'Riley Example', phone: '(831) 555-0177' });
    });
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('asks for what is missing before anything is put on the order', () => {
    const { onUse } = show();
    fireEvent.click(screen.getByRole('button', { name: 'Use for this order' }));
    expect(screen.getByRole('alert').textContent).toBe(
      'Enter the name for the order' + 'Enter a complete phone number with its area code',
    );
    // A phone the hub would refuse later is refused now, while the customer is still there.
    type('Name for the order', 'Riley');
    type('Phone', '555-01');
    fireEvent.click(screen.getByRole('button', { name: 'Use for this order' }));
    expect(screen.getByRole('alert').textContent).toBe(
      'Enter a complete phone number with its area code',
    );
    expect(onUse).not.toHaveBeenCalled();
    type('Phone', '8315550177');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('stays open when the order could not take it, so nothing typed is lost', async () => {
    const onUse = vi.fn(() => Promise.resolve(false));
    const { onClose } = show({ onUse });
    type('Name for the order', 'Riley');
    type('Phone', '8315550177');
    fireEvent.click(screen.getByRole('button', { name: 'Use for this order' }));
    await waitFor(() => {
      expect(onUse).toHaveBeenCalledTimes(1);
    });
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText<HTMLInputElement>('Name for the order').value).toBe('Riley');
  });

  it('opens on what was typed before, to change it; Enter in the phone box uses it', async () => {
    const { onUse } = show({ typed: { name: 'Riley Example', phone: '8315550177' } });
    // N-2: the phone box shows the printed pattern, and puts that form on the order.
    expect(screen.getByLabelText<HTMLInputElement>('Phone').value).toBe('(831) 555-0177');
    type('Phone', '8315550188');
    fireEvent.keyDown(screen.getByLabelText('Phone'), { key: 'Enter' });
    await waitFor(() => {
      expect(onUse).toHaveBeenCalledWith({ name: 'Riley Example', phone: '(831) 555-0188' });
    });
  });

  it('someone who may not save customers is told so and cannot use it', () => {
    const { onUse } = show({ canEdit: false });
    expect(screen.getByRole('alert').textContent).toMatch(/may save customers/);
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: 'Use for this order' }).disabled,
    ).toBe(true);
    expect(onUse).not.toHaveBeenCalled();
  });
});
