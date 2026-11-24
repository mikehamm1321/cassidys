import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { CustomerSheet } from '../src/customers/CustomerSheet';
import { saveCustomer, searchCustomers } from '../src/api/customers';

// The owner, 2026-11-24: "the phone number should have a hard field to enter when entering a
// customer profile". Seen by the lead in a browser the same night: a new profile opened with no
// phone box at all until "Add phone" was tapped, and the number just typed in the lookup had to
// be typed a second time. Synthetic data.
vi.mock('../src/api/customers', () => ({
  getCustomer: vi.fn(),
  saveCustomer: vi.fn(),
  searchCustomers: vi.fn(),
  suggestAddresses: vi.fn().mockResolvedValue({ status: 'NOT_CONFIGURED' }),
}));

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.mocked(searchCustomers).mockResolvedValue({ customers: [], truncated: false });
  vi.mocked(saveCustomer).mockResolvedValue({
    customerId: '019a4b2c-0000-7000-8000-000000000501',
    version: 1,
  });
});
afterEach(() => {
  vi.useRealTimers();
});

function open(extra: Partial<React.ComponentProps<typeof CustomerSheet>> = {}) {
  render(
    <CustomerSheet
      employeeId="employee"
      deviceId="device"
      canEdit
      onSelect={vi.fn().mockResolvedValue(true)}
      onClose={vi.fn()}
      {...extra}
    />,
  );
}
const newCustomer = () => {
  fireEvent.click(screen.getByRole('button', { name: 'New customer' }));
};
const phone1 = () => screen.getByLabelText<HTMLInputElement>('Phone 1');
const save = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
};
const sent = () => vi.mocked(saveCustomer).mock.calls[0]?.[0];

describe('a new customer profile has its phone box from the start', () => {
  it('shows one empty phone box in the pattern, with no tap on Add phone', () => {
    open();
    newCustomer();
    expect(phone1().value).toBe('');
    expect(phone1().placeholder).toBe('(___) ___-____');
    expect(screen.queryByLabelText('Phone 2')).toBeNull();
    // More numbers are still added the same way.
    fireEvent.click(screen.getByRole('button', { name: 'Add phone' }));
    expect(screen.getByLabelText('Phone 2')).toBeTruthy();
  });

  it('carries the number typed in the lookup into the new profile, and saves it', async () => {
    open();
    fireEvent.change(screen.getByLabelText('Phone lookup'), { target: { value: '8315550142' } });
    expect(screen.getByLabelText<HTMLInputElement>('Phone lookup').value).toBe('(831) 555-0142');
    newCustomer();
    expect(phone1().value).toBe('(831) 555-0142');
    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Dana Rivers' } });
    save();
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledTimes(1);
    });
    expect(sent()?.details.phones).toEqual([
      expect.objectContaining({ number: '(831) 555-0142', primary: true, label: '' }),
    ]);
  });

  it('a half-typed lookup number comes along and is asked for in full before saving', () => {
    open();
    fireEvent.change(screen.getByLabelText('Phone lookup'), { target: { value: '83155' } });
    newCustomer();
    expect(phone1().value).toBe('(831) 55');
    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Dana Rivers' } });
    save();
    expect(saveCustomer).not.toHaveBeenCalled();
    expect(screen.getAllByText(/Enter all ten digits of the phone number/).length).toBeGreaterThan(
      0,
    );
  });

  it('a caller`s number still wins over an empty lookup', () => {
    open({ initialPhone: '+18315550177' });
    newCustomer();
    expect(phone1().value).toBe('(831) 555-0177');
  });

  it('a name alone saves as before: the empty phone box is not sent', async () => {
    open();
    newCustomer();
    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Walk In' } });
    save();
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledTimes(1);
    });
    expect(sent()?.details.phones).toEqual([]);
  });
});
