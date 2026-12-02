import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Customer } from '@cassidys/contracts';
import { CustomerSheet } from '../src/customers/CustomerSheet';
import { getCustomer, saveCustomer, searchCustomers } from '../src/api/customers';
import { ApiError } from '../src/api';

vi.mock('../src/api/customers', () => ({
  getCustomer: vi.fn(),
  saveCustomer: vi.fn(),
  searchCustomers: vi.fn(),
  // Wave 11: the editor's street suggestions (none configured, as on the shop's hub today).
  suggestAddresses: vi.fn().mockResolvedValue({ status: 'NOT_CONFIGURED' }),
}));
const id = '019a4b2c-0000-7000-8000-000000000101';
const phoneId = '019a4b2c-0000-7000-8000-000000000102';
const addressId = '019a4b2c-0000-7000-8000-000000000103';
const profile: Customer = {
  id,
  locationId: '019a4b2c-0000-7000-8000-000000000104',
  version: 1,
  createdAt: '2026-11-08T08:00:00Z',
  updatedAt: '2026-11-08T08:00:00Z',
  details: {
    name: 'Test Household',
    notes: 'Private profile note',
    flags: ['VIP'],
    phones: [{ id: phoneId, label: 'Home', number: '+18315550100', primary: true }],
    addresses: [
      {
        id: addressId,
        label: 'Home',
        line1: '100 Synthetic Street',
        line2: '',
        city: 'Testville',
        region: 'CA',
        postalCode: '95000',
        country: 'US',
        instructions: 'Side door',
        primary: true,
      },
    ],
  },
};
const summary = (customer: Customer) => ({
  id: customer.id,
  version: customer.version,
  name: customer.details.name,
  phones: customer.details.phones,
  flags: customer.details.flags,
});
beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.mocked(searchCustomers).mockResolvedValue({ customers: [summary(profile)], truncated: false });
  vi.mocked(getCustomer).mockResolvedValue(structuredClone(profile));
  vi.mocked(saveCustomer).mockResolvedValue({ customerId: id, version: 2 });
});
afterEach(() => vi.restoreAllMocks());
const mount = (extra: Partial<React.ComponentProps<typeof CustomerSheet>> = {}) => {
  const onSelect = vi.fn().mockResolvedValue(true),
    onClose = vi.fn();
  return {
    ...render(
      <CustomerSheet
        employeeId="employee"
        deviceId="device"
        canEdit
        onSelect={onSelect}
        onClose={onClose}
        {...extra}
      />,
    ),
    onSelect,
    onClose,
  };
};
const search = async () => {
  fireEvent.change(screen.getByLabelText('Phone lookup'), { target: { value: '8315550100' } });
  return screen.findByRole('button', { name: /Use Test Household/ });
};
describe('customer lookup and editing', () => {
  it('keeps an unknown caller lookup separate from the ticket’s previously attached customer', async () => {
    mount({
      initialPhone: '+18315550199',
      attached: { customerId: id, customerVersion: 1, name: 'Previous guest', flags: [] },
    });
    await waitFor(() => {
      expect(searchCustomers).toHaveBeenCalled();
    });
    expect(getCustomer).not.toHaveBeenCalled();
    // N-2: the caller's +18315550199 reads in the printed pattern.
    expect(screen.getByLabelText<HTMLInputElement>('Phone lookup').value).toBe('(831) 555-0199');
  });
  it('opens a caller match for review without attaching, and seeds an unknown phone lookup', async () => {
    const view = mount({ initialCustomerId: id, initialPhone: '+18315550100' });
    await screen.findByRole('button', { name: 'Use this customer' });
    expect(view.onSelect).not.toHaveBeenCalled();
    view.unmount();
    mount({ initialPhone: '+18315550199' });
    // N-2: the caller's +18315550199 reads in the printed pattern.
    expect(screen.getByLabelText<HTMLInputElement>('Phone lookup').value).toBe('(831) 555-0199');
  });
  it('keeps textarea labels stable when saved private notes and delivery instructions are loaded', async () => {
    mount();
    await search();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Test Household' }));
    await screen.findByLabelText('Customer name');
    const notes = screen.getByLabelText<HTMLTextAreaElement>('Private customer notes');
    const instructions = screen.getByLabelText<HTMLTextAreaElement>(
      'Address 1 delivery instructions',
    );
    expect(notes.labels[0]?.textContent).toBe('Private customer notes');
    expect(instructions.labels[0]?.textContent).toBe('Address 1 delivery instructions');
  });
  it('ignores a result lookup that finishes after the customer screen is abandoned', async () => {
    let finish: ((value: Customer) => void) | undefined;
    vi.mocked(getCustomer).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const view = mount();
    fireEvent.click(await search());
    expect(getCustomer).toHaveBeenCalledOnce();
    view.unmount();
    await act(() => {
      finish?.(profile);
      return Promise.resolve();
    });
    expect(view.onSelect).not.toHaveBeenCalled();
    expect(view.onClose).not.toHaveBeenCalled();
  });
  it('allows detaching the confirmed customer even when the profile cannot be fetched', async () => {
    vi.mocked(getCustomer).mockRejectedValue(new ApiError(0, 'NETWORK', 'Cannot reach the hub'));
    const view = mount({
      attached: { customerId: id, customerVersion: 1, name: profile.details.name, flags: [] },
    });
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: 'Remove from order' }));
    await waitFor(() => {
      expect(view.onSelect).toHaveBeenCalledWith(null);
    });
  });
  it('preserves the order contact choices when reopening a customer with different profile defaults', async () => {
    const multiple = structuredClone(profile);
    const primaryPhone = multiple.details.phones[0],
      primaryAddress = multiple.details.addresses[0];
    if (!primaryPhone || !primaryAddress) throw new Error('Missing fixture contacts');
    const workPhone = {
      ...primaryPhone,
      id: '019a4b2c-0000-7000-8000-000000000111',
      label: 'Work',
      number: '+18315550101',
      primary: false,
    };
    const workAddress = {
      ...primaryAddress,
      id: '019a4b2c-0000-7000-8000-000000000112',
      label: 'Work',
      line1: '200 Work Street',
      primary: false,
    };
    multiple.details.phones.push(workPhone);
    multiple.details.addresses.push(workAddress);
    vi.mocked(getCustomer).mockResolvedValue(multiple);
    const { onSelect } = mount({
      attached: {
        customerId: id,
        customerVersion: 1,
        name: profile.details.name,
        phone: workPhone,
        address: workAddress,
        flags: [],
      },
    });
    const use = await screen.findByRole('button', { name: 'Use this customer' });
    expect(screen.getByRole('radio', { name: /Work.*200 Work Street/ })).toHaveProperty(
      'checked',
      true,
    );
    fireEvent.click(use);
    await waitFor(() => {
      expect(onSelect).toHaveBeenCalledWith({
        customerId: id,
        customerVersion: 1,
        phoneId: workPhone.id,
        addressId: workAddress.id,
      });
    });
  });
  it('requires a deliberate shared-number choice and attaches a returning customer in one result tap', async () => {
    const second = structuredClone(profile);
    second.id = '019a4b2c-0000-7000-8000-000000000105';
    second.details.name = 'Other Household';
    vi.mocked(searchCustomers).mockResolvedValue({
      customers: [summary(profile), summary(second)],
      truncated: false,
    });
    const { onSelect, onClose } = mount();
    const choice = await search();
    expect(screen.getByRole('button', { name: /Use Other Household/ })).toBeTruthy();
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(choice);
    await waitFor(() => {
      expect(onSelect).toHaveBeenCalledWith({
        customerId: id,
        customerVersion: 1,
        phoneId,
        addressId,
      });
    });
    expect(onClose).toHaveBeenCalledOnce();
  });
  it('ignores late search replies after the phone changes', async () => {
    let finish: ((value: Awaited<ReturnType<typeof searchCustomers>>) => void) | undefined;
    vi.mocked(searchCustomers).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    mount();
    fireEvent.change(screen.getByLabelText('Phone lookup'), { target: { value: '831' } });
    await waitFor(() => {
      expect(searchCustomers).toHaveBeenCalledOnce();
    });
    fireEvent.change(screen.getByLabelText('Phone lookup'), { target: { value: '' } });
    await act(() => {
      finish?.({ customers: [summary(profile)], truncated: false });
      return Promise.resolve();
    });
    expect(screen.queryByRole('button', { name: /Use Test Household/ })).toBeNull();
  });
  it('asks for an address when several have no primary instead of choosing silently', async () => {
    const multiple = structuredClone(profile);
    const firstAddress = profile.details.addresses[0];
    if (!firstAddress) throw new Error('Missing fixture address');
    multiple.details.addresses = [
      { ...firstAddress, primary: false },
      {
        ...firstAddress,
        id: '019a4b2c-0000-7000-8000-000000000106',
        line1: '200 Other Street',
        label: 'Work',
        primary: false,
      },
    ];
    vi.mocked(getCustomer).mockResolvedValue(multiple);
    const { onSelect } = mount();
    fireEvent.click(await search());
    const use = await screen.findByRole('button', { name: 'Use this customer' });
    expect(use.hasAttribute('disabled')).toBe(true);
    fireEvent.click(screen.getByRole('radio', { name: /Work.*200 Other Street/ }));
    fireEvent.click(use);
    await waitFor(() => {
      expect(onSelect).toHaveBeenCalledWith(
        expect.objectContaining({ addressId: multiple.details.addresses[1]?.id }),
      );
    });
  });
  it('preserves every existing contact and private note when editing only the name', async () => {
    mount();
    await search();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Test Household' }));
    fireEvent.change(await screen.findByLabelText('Customer name'), {
      target: { value: 'Changed name' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledOnce();
    });
    expect(vi.mocked(saveCustomer).mock.calls[0]?.[0]).toMatchObject({
      id,
      expectedVersion: 1,
      details: { ...profile.details, name: 'Changed name' },
    });
  });
  it('retains an uncertain save across remount and retries identical content/key before allowing another edit', async () => {
    vi.mocked(saveCustomer).mockRejectedValueOnce(
      new ApiError(0, 'NETWORK', 'Cannot reach the hub'),
    );
    const first = mount();
    await search();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Test Household' }));
    fireEvent.change(await screen.findByLabelText('Customer name'), {
      target: { value: 'Changed name' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await screen.findByRole('button', { name: 'Retry saved request' });
    const command = vi.mocked(saveCustomer).mock.calls[0]?.[0];
    first.unmount();
    mount();
    expect(screen.queryByRole('button', { name: 'New customer' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry saved request' }));
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledTimes(2);
    });
    expect(vi.mocked(saveCustomer).mock.calls[1]?.[0]).toEqual(command);
    await screen.findByRole('button', { name: 'Use this customer' });
    expect(
      Object.keys(localStorage).filter((key) => key.startsWith('cassidys.customer.pending.')),
    ).toHaveLength(0);
  });
  it('does not send a profile save if durable request storage fails', async () => {
    mount();
    await search();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Test Household' }));
    await screen.findByLabelText('Customer name');
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      expect.stringMatching(/save.*this terminal/i),
    );
    expect(saveCustomer).not.toHaveBeenCalled();
  });
  it('leaves a conflicted edit visible and offers explicit reload without overwriting newer data', async () => {
    vi.mocked(saveCustomer).mockRejectedValueOnce(
      new ApiError(409, 'CUSTOMER_VERSION_CONFLICT', 'Customer changed on another terminal'),
    );
    mount();
    await search();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Test Household' }));
    fireEvent.change(await screen.findByLabelText('Customer name'), {
      target: { value: 'Unsaved draft' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await screen.findByRole('button', { name: 'Reload latest profile' });
    expect(screen.getByLabelText('Customer name')).toHaveProperty('value', 'Unsaved draft');
    expect(saveCustomer).toHaveBeenCalledOnce();
  });
  it('offers multiple contact rows and flags, and creates with a stable client ID', async () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'New customer' }));
    fireEvent.change(screen.getByLabelText('Customer name'), {
      target: { value: 'New synthetic' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Add phone' }));
    fireEvent.change(screen.getByLabelText('Phone 1'), { target: { value: '8315550199' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'No delivery' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledOnce();
    });
    expect(vi.mocked(saveCustomer).mock.calls[0]?.[0]).toMatchObject({
      expectedVersion: 0,
      details: {
        name: 'New synthetic',
        flags: ['NO_DELIVERY'],
        // N-2: typed digits are held in the printed pattern, which the hub accepts.
        phones: [{ number: '(831) 555-0199' }],
      },
    });
  });
  it('hides profile editing for view-only staff and keeps lookup errors actionable', async () => {
    vi.mocked(searchCustomers).mockRejectedValue(
      new ApiError(0, 'NETWORK', 'Cannot reach the hub'),
    );
    mount({ canEdit: false });
    expect(screen.queryByRole('button', { name: 'New customer' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Phone lookup'), { target: { value: '831' } });
    expect(await screen.findByRole('alert')).toHaveProperty(
      'textContent',
      expect.stringMatching(/Cannot reach/),
    );
    expect(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Try lookup again' }),
    ).toBeTruthy();
  });
});
