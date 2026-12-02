import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Customer, CustomerSearch } from '@cassidys/contracts';
import { CustomerSheet } from '../src/customers/CustomerSheet';
import { getCustomer, saveCustomer, searchCustomers } from '../src/api/customers';
import { ApiError } from '../src/api';
import { PHONE_LOOKUP_DEBOUNCE_MS, onFileNotice } from '../src/customers/PhoneField';

// V-3 (owner, 2026-11-23): no phone label on the profile form; the phone box notices a number
// already on file and suggests existing customers as it is typed. Synthetic data only.
vi.mock('../src/api/customers', () => ({
  getCustomer: vi.fn(),
  saveCustomer: vi.fn(),
  searchCustomers: vi.fn(),
  suggestAddresses: vi.fn().mockResolvedValue({ status: 'NOT_CONFIGURED' }),
}));

const DANA = '019a4b2c-0000-7000-8000-000000000201';
const SAM = '019a4b2c-0000-7000-8000-000000000202';
const LEE = '019a4b2c-0000-7000-8000-000000000203';
const SHARED = '+18315550100';
const customer = (id: string, name: string, number: string, label = ''): Customer => ({
  id,
  locationId: '019a4b2c-0000-7000-8000-000000000104',
  version: 3,
  createdAt: '2026-11-20T08:00:00Z',
  updatedAt: '2026-11-20T08:00:00Z',
  details: {
    name,
    notes: '',
    flags: [],
    phones: [{ id: `${id.slice(0, -3)}9${id.slice(-2)}`, label, number, primary: true }],
    addresses: [],
  },
});
const people: Record<string, Customer> = {
  [DANA]: customer(DANA, 'Dana R.', SHARED, 'Home'),
  [SAM]: customer(SAM, 'Sam R.', SHARED),
  [LEE]: customer(LEE, 'Lee T.', '+18315559876'),
};
const answer = (...ids: string[]): CustomerSearch => ({
  customers: ids.map((id) => {
    const c = people[id];
    if (!c) throw new Error(id);
    return {
      id,
      name: c.details.name,
      version: c.version,
      phones: c.details.phones,
      flags: c.details.flags,
    };
  }),
  truncated: false,
});

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.mocked(searchCustomers).mockResolvedValue(answer());
  vi.mocked(getCustomer).mockImplementation((id) => {
    const c = people[id];
    return c ? Promise.resolve(structuredClone(c)) : Promise.reject(new Error('not found'));
  });
  vi.mocked(saveCustomer).mockResolvedValue({ customerId: DANA, version: 4 });
});
afterEach(() => {
  vi.useRealTimers();
});

function mount() {
  const onSelect = vi.fn().mockResolvedValue(true);
  const onClose = vi.fn();
  render(
    <CustomerSheet
      employeeId="employee"
      deviceId="device"
      canEdit
      onSelect={onSelect}
      onClose={onClose}
    />,
  );
  return { onSelect, onClose };
}
function openNew() {
  const view = mount();
  fireEvent.click(screen.getByRole('button', { name: 'New customer' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add phone' }));
  return view;
}
/** The lookup box's own searches (from the search screen) are cleared before each check. */
async function typePhone(text: string, field = 'Phone 1') {
  fireEvent.change(screen.getByLabelText(field), { target: { value: text } });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(PHONE_LOOKUP_DEBOUNCE_MS + 10);
  });
}
const suggestions = () => screen.queryByRole('list', { name: /Customers with this number/ });

describe('no phone label on the profile form (owner observation 3)', () => {
  it('asks for the number only, for a new customer', () => {
    openNew();
    expect(screen.getByLabelText('Phone 1')).toBeTruthy();
    expect(screen.queryByLabelText('Phone 1 label')).toBeNull();
    expect(screen.queryByText('Phone 1 label')).toBeNull();
  });

  it('keeps a stored label as it is when an existing customer is saved', async () => {
    vi.mocked(searchCustomers).mockResolvedValue(answer(DANA));
    mount();
    fireEvent.change(screen.getByLabelText('Phone lookup'), { target: { value: '8315550100' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Dana R.' }));
    await screen.findByLabelText('Customer name');
    expect(screen.queryByLabelText('Phone 1 label')).toBeNull();
    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Dana Rivera' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledOnce();
    });
    expect(vi.mocked(saveCustomer).mock.calls[0]?.[0].details.phones).toEqual([
      { id: people[DANA]?.details.phones[0]?.id, label: 'Home', number: SHARED, primary: true },
    ]);
  });
});

describe('the phone box notices numbers on file (owner observation 5)', () => {
  it('suggests existing customers from three digits on, with the sheet’s own lookup', async () => {
    openNew();
    vi.mocked(searchCustomers).mockClear();
    vi.mocked(searchCustomers).mockResolvedValue(answer(DANA, LEE));
    await typePhone('83');
    expect(searchCustomers).not.toHaveBeenCalled();
    expect(suggestions()).toBeNull();
    await typePhone('831');
    expect(searchCustomers).toHaveBeenCalledOnce();
    expect(vi.mocked(searchCustomers).mock.calls[0]?.[0]).toBe('831');
    expect(vi.mocked(searchCustomers).mock.calls[0]?.[1]).toBeInstanceOf(AbortSignal);
    const list = await screen.findByRole('list', { name: 'Customers with this number' });
    const buttons = within(list).getAllByRole('button');
    expect(buttons.map((b) => b.textContent)).toEqual([
      'Dana R.(831) 555-0100',
      'Lee T.(831) 555-9876',
    ]);
    // Not complete yet: nothing claims the number is on file.
    expect(screen.queryByText(/already on file/)).toBeNull();
  });

  it('keeps the list short and asks for more digits when the hub has more', async () => {
    openNew();
    vi.mocked(searchCustomers).mockResolvedValue({ ...answer(DANA, SAM, LEE), truncated: true });
    await typePhone('831');
    const list = await screen.findByRole('list', { name: 'Customers with this number' });
    expect(within(list).getAllByRole('button')).toHaveLength(3);
    expect(screen.getByText('More customers match. Keep typing to narrow the list.')).toBeTruthy();
  });

  it('names a customer whose name has no full stop with one', () => {
    expect(onFileNotice([{ id: DANA, name: 'Dana', version: 1, phones: [], flags: [] }])).toBe(
      'This number is already on file for Dana.',
    );
    expect(
      onFileNotice(
        ['Ann', 'Bo', 'Cy'].map((name) => ({ id: DANA, name, version: 1, phones: [], flags: [] })),
      ),
    ).toBe('This number is already on file for Ann, Bo and Cy.');
  });

  it('cancels a lookup the cashier has typed past', async () => {
    openNew();
    vi.mocked(searchCustomers).mockClear();
    let first: AbortSignal | undefined;
    vi.mocked(searchCustomers).mockImplementationOnce((_phone, signal) => {
      first = signal;
      return new Promise(() => undefined);
    });
    await typePhone('831');
    await typePhone('8315');
    expect(first?.aborted).toBe(true);
  });

  it('the owner’s case: a full number already on file says so and offers the customer', async () => {
    const { onSelect, onClose } = openNew();
    vi.mocked(searchCustomers).mockResolvedValue(answer(DANA));
    await typePhone('831-555-0100');
    const notice = await screen.findByText('This number is already on file for Dana R.');
    expect(notice.closest('[role="status"]')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Use this customer' }));
    await waitFor(() => {
      expect(onSelect).toHaveBeenCalledWith({
        customerId: DANA,
        customerVersion: 3,
        phoneId: people[DANA]?.details.phones[0]?.id,
      });
    });
    expect(onClose).toHaveBeenCalled();
    expect(saveCustomer).not.toHaveBeenCalled();
  });

  it('a tapped suggestion uses that customer by the lookup’s own path', async () => {
    const { onSelect } = openNew();
    vi.mocked(searchCustomers).mockResolvedValue(answer(LEE));
    await typePhone('831');
    fireEvent.click(await screen.findByRole('button', { name: 'Use Lee T., (831) 555-9876' }));
    await waitFor(() => {
      expect(getCustomer).toHaveBeenCalledWith(LEE);
    });
    await waitFor(() => {
      expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ customerId: LEE }));
    });
  });

  it('a shared household number names each customer and still lets a new one be saved', async () => {
    openNew();
    vi.mocked(searchCustomers).mockResolvedValue(answer(DANA, SAM));
    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Kim R.' } });
    await typePhone('(831) 555-0100');
    expect(
      await screen.findByText('This number is already on file for Dana R. and Sam R.'),
    ).toBeTruthy();
    const list = screen.getByRole('list', { name: 'Customers with this number' });
    expect(
      within(list)
        .getAllByRole('button')
        .map((b) => b.textContent),
    ).toEqual(['Dana R.(831) 555-0100', 'Sam R.(831) 555-0100']);
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledOnce();
    });
    expect(vi.mocked(saveCustomer).mock.calls[0]?.[0].details).toMatchObject({
      name: 'Kim R.',
      phones: [{ number: '(831) 555-0100' }],
    });
  });

  it('does not report the customer being edited as a duplicate of itself', async () => {
    vi.mocked(searchCustomers).mockResolvedValue(answer(DANA));
    mount();
    fireEvent.change(screen.getByLabelText('Phone lookup'), { target: { value: '8315550100' } });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Dana R.' }));
    await screen.findByLabelText('Phone 1');
    vi.mocked(searchCustomers).mockClear();
    vi.mocked(searchCustomers).mockResolvedValue(answer(DANA, SAM));
    // N-2: the box already shows the stored number as (831) 555-0100, so the same digits typed
    // over it change nothing; the cashier clears it and types the number again.
    await typePhone('');
    await typePhone('8315550100');
    expect(searchCustomers).toHaveBeenCalledOnce();
    expect(await screen.findByText('This number is already on file for Sam R.')).toBeTruthy();
    expect(screen.queryByText(/on file for Dana R/)).toBeNull();
    const list = screen.getByRole('list', { name: 'Customers with this number' });
    expect(within(list).queryByRole('button', { name: /^Use Dana R\./ })).toBeNull();
    expect(within(list).getByRole('button', { name: 'Use Sam R., (831) 555-0100' })).toBeTruthy();

    // Only itself on file: nothing to say.
    vi.mocked(searchCustomers).mockResolvedValue(answer(DANA));
    await typePhone('');
    await typePhone('831-555-0100');
    expect(screen.queryByText(/already on file/)).toBeNull();
    expect(suggestions()).toBeNull();
  });

  it('with the hub away: no suggestions, no error noise, and saving works', async () => {
    openNew();
    vi.mocked(searchCustomers).mockRejectedValue(
      new ApiError(0, 'NETWORK', 'Cannot reach the hub'),
    );
    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Kim R.' } });
    await typePhone('8315550100');
    expect(searchCustomers).toHaveBeenCalled();
    expect(suggestions()).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(/Cannot reach/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledOnce();
    });
  });

  it('is reached by arrow keys and Tab, and Escape still closes the sheet', async () => {
    openNew();
    vi.mocked(searchCustomers).mockResolvedValue(answer(DANA, LEE));
    await typePhone('831');
    const list = await screen.findByRole('list', { name: 'Customers with this number' });
    const [dana, lee] = within(list).getAllByRole('button');
    if (!dana || !lee) throw new Error('expected two suggestions');
    const box = screen.getByLabelText('Phone 1');
    expect(dana.tabIndex).toBe(0);
    box.focus();
    fireEvent.keyDown(box, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(dana);
    fireEvent.keyDown(dana, { key: 'ArrowDown' });
    expect(document.activeElement).toBe(lee);
    fireEvent.keyDown(lee, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(dana);
    fireEvent.keyDown(dana, { key: 'ArrowUp' });
    expect(document.activeElement).toBe(box);
    // Escape from inside the list reaches the sheet: the unsaved-form question, as before.
    lee.focus();
    fireEvent.keyDown(lee, { key: 'Escape' });
    expect(await screen.findByText('Discard unsaved profile changes?')).toBeTruthy();
  });
});
