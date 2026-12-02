import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { AddressSuggestResponse } from '@cassidys/contracts';
import { CustomerSheet } from '../src/customers/CustomerSheet';
import { getCustomer, saveCustomer, suggestAddresses } from '../src/api/customers';
import { SUGGEST_DEBOUNCE_MS } from '../src/customers/StreetField';

vi.mock('../src/api/customers', () => ({
  getCustomer: vi.fn(),
  saveCustomer: vi.fn(),
  searchCustomers: vi.fn().mockResolvedValue({ customers: [], truncated: false }),
  suggestAddresses: vi.fn(),
}));

const SUGGESTIONS: AddressSuggestResponse = {
  status: 'OK',
  suggestions: [
    { line1: '100 Synthetic Street', city: 'Testville', region: 'CA', postalCode: '95000' },
    { line1: '100 Synthetic Court', city: 'Otherton', region: 'CA', postalCode: '95010' },
  ],
};

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.mocked(saveCustomer).mockResolvedValue({
    customerId: '019a4b2c-0000-7000-8000-000000000101',
    version: 1,
  });
  vi.mocked(getCustomer).mockImplementation((id) =>
    Promise.resolve({
      id,
      locationId: '019a4b2c-0000-7000-8000-000000000104',
      version: 1,
      createdAt: '2026-11-11T08:00:00Z',
      updatedAt: '2026-11-11T08:00:00Z',
      details: { name: 'Saved', notes: '', flags: [], phones: [], addresses: [] },
    }),
  );
  vi.mocked(suggestAddresses).mockResolvedValue({ status: 'NOT_CONFIGURED' });
});
afterEach(() => {
  vi.useRealTimers();
});

function openNew(extra: Partial<React.ComponentProps<typeof CustomerSheet>> = {}) {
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
  fireEvent.click(screen.getByRole('button', { name: 'New customer' }));
}
const type = (name: string, value: string) => {
  fireEvent.change(screen.getByLabelText(name), { target: { value } });
};
const save = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
};
const sent = () => vi.mocked(saveCustomer).mock.calls[0]?.[0];

describe('customer file (wave 11, Q-67 item 5)', () => {
  it('lays the address out as a person writes it, with no country box and the name last', () => {
    openNew();
    fireEvent.click(screen.getByRole('button', { name: 'Add address' }));
    const card = screen.getByRole('group', { name: 'Address 1' });
    const names = Array.from(card.querySelectorAll('input:not([type=radio]), textarea')).map((el) =>
      el.getAttribute('aria-label'),
    );
    expect(names).toEqual([
      'Address 1 Street address',
      'Address 1 Apt / unit',
      'Address 1 City',
      'Address 1 State',
      'Address 1 ZIP',
      'Address 1 Name for this address (Home, Work)',
      null, // delivery instructions, labelled by its <label>
    ]);
    expect(within(card).queryByText(/country/i)).toBeNull();
  });

  it('the owner’s mistake: street typed in the name box names every missing field and focuses the first', async () => {
    openNew();
    type('Customer name', 'Synthetic Person');
    fireEvent.click(screen.getByRole('button', { name: 'Add address' }));
    type('Address 1 Name for this address (Home, Work)', '123 Synthetic Ave');
    save();
    const summary = await screen.findByRole('alert');
    expect(summary.textContent).toContain('4 things to fix');
    for (const text of [
      'Address 1: Enter the street address. “123 Synthetic Ave” is in the address name box',
      'Address 1: Enter the city',
      'Address 1: Enter the state',
      'Address 1: Enter the ZIP code',
    ])
      expect(summary.textContent).toContain(text);
    const street = screen.getByLabelText('Address 1 Street address');
    await waitFor(() => {
      expect(document.activeElement).toBe(street);
    });
    expect(street.getAttribute('aria-invalid')).toBe('true');
    expect(
      document.getElementById(street.getAttribute('aria-describedby') ?? '')?.textContent,
    ).toMatch(/Enter the street address/);
    expect(screen.queryByText(/^Check /)).toBeNull();
    expect(saveCustomer).not.toHaveBeenCalled();

    // Fixing a field takes it off the list at once.
    type('Address 1 Street address', '123 Synthetic Ave');
    expect(screen.getByRole('alert').textContent).toContain('3 things to fix');
    type('Address 1 City', 'Testville');
    type('Address 1 State', 'CA');
    type('Address 1 ZIP', '95000');
    expect(screen.queryByRole('alert')).toBeNull();
    save();
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledOnce();
    });
    expect(sent()?.details.addresses[0]).toMatchObject({
      label: '123 Synthetic Ave',
      line1: '123 Synthetic Ave',
      city: 'Testville',
      region: 'CA',
      postalCode: '95000',
      country: 'US',
    });
  });

  it('names a missing customer name in plain words', async () => {
    openNew();
    save();
    expect((await screen.findByRole('alert')).textContent).toContain('Enter the customer’s name');
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText('Customer name'));
    });
  });

  it('saves with just a name and a phone, dropping an address row left empty', async () => {
    openNew();
    type('Customer name', 'Synthetic Person');
    fireEvent.click(screen.getByRole('button', { name: 'Add phone' }));
    type('Phone 1', '559-555-0101');
    fireEvent.click(screen.getByRole('button', { name: 'Add address' }));
    save();
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledOnce();
    });
    expect(sent()?.details).toMatchObject({
      name: 'Synthetic Person',
      // N-2: the box holds the number in the printed pattern; the hub accepts it as before.
      phones: [{ number: '(559) 555-0101', primary: true }],
      addresses: [],
    });
  });

  it('drops an address row holding only the shop’s pre-filled city and state', async () => {
    openNew({ shopArea: { city: 'Testville', region: 'CA' } });
    type('Customer name', 'Synthetic Person');
    fireEvent.click(screen.getByRole('button', { name: 'Add address' }));
    expect(screen.getByLabelText<HTMLInputElement>('Address 1 City').value).toBe('Testville');
    expect(screen.getByLabelText<HTMLInputElement>('Address 1 State').value).toBe('CA');
    save();
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledOnce();
    });
    expect(sent()?.details.addresses).toEqual([]);
  });

  it.each(['559-555-0101', '(559) 555 0101', '5595550101', '+1 559 555 0101'])(
    'accepts the phone as a cashier types it: %s',
    async (number) => {
      openNew();
      type('Customer name', 'Synthetic Person');
      fireEvent.click(screen.getByRole('button', { name: 'Add phone' }));
      type('Phone 1', number);
      save();
      await waitFor(() => {
        expect(saveCustomer).toHaveBeenCalledOnce();
      });
    },
  );

  // N-2: the box takes only digits, so letters and an extension never reach it; a short
  // number is refused in plain words, and a number outside the pattern keeps the hub's rule.
  it.each([
    ['555-01', 'Phone 1: Enter all ten digits of the phone number'],
    ['+44 12', 'Phone 1: This is not a phone number'],
  ])('says plainly when it is not a phone number: %s', async (number, message) => {
    openNew();
    type('Customer name', 'Synthetic Person');
    fireEvent.click(screen.getByRole('button', { name: 'Add phone' }));
    type('Phone 1', number);
    save();
    expect((await screen.findByRole('alert')).textContent).toContain(message);
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText('Phone 1'));
    });
    expect(saveCustomer).not.toHaveBeenCalled();
  });

  it.each([
    ['call me', ''],
    ['559-555-0101 ext 4', '(559) 555-0101'],
  ])('keeps letters and an extension out of the phone box: %s', (number, shown) => {
    openNew();
    fireEvent.click(screen.getByRole('button', { name: 'Add phone' }));
    type('Phone 1', number);
    expect(screen.getByLabelText<HTMLInputElement>('Phone 1').value).toBe(shown);
  });
});

describe('street suggestions (wave 11, Q-67 item 6)', () => {
  const typeStreet = async (text: string) => {
    fireEvent.change(screen.getByLabelText('Address 1 Street address'), {
      target: { value: text },
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(SUGGEST_DEBOUNCE_MS + 10);
    });
  };
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(suggestAddresses).mockResolvedValue(SUGGESTIONS);
    openNew();
    fireEvent.click(screen.getByRole('button', { name: 'Add address' }));
  });

  it('asks once the cashier pauses, with only the typed text, and drops a list under the street', async () => {
    await typeStreet('100');
    expect(suggestAddresses).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Address 1 Street address'), {
      target: { value: '100 S' },
    });
    await typeStreet('100 Syn');
    expect(suggestAddresses).toHaveBeenCalledOnce();
    expect(vi.mocked(suggestAddresses).mock.calls[0]?.[0]).toBe('100 Syn');
    const options = await screen.findAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual([
      '100 Synthetic StreetTestville, CA 95000',
      '100 Synthetic CourtOtherton, CA 95010',
    ]);
    expect(screen.getByLabelText('Address 1 Street address').getAttribute('aria-expanded')).toBe(
      'true',
    );
  });

  it('cancels the lookup for text the cashier has typed past', async () => {
    let first: AbortSignal | undefined;
    vi.mocked(suggestAddresses).mockImplementationOnce((_text, signal) => {
      first = signal;
      return new Promise(() => undefined);
    });
    await typeStreet('100 Syn');
    await typeStreet('100 Synthetic');
    expect(first?.aborted).toBe(true);
    expect(vi.mocked(suggestAddresses).mock.calls.map((c) => c[0])).toEqual([
      '100 Syn',
      '100 Synthetic',
    ]);
  });

  it('is picked by keyboard and fills street, city, state and ZIP', async () => {
    await typeStreet('100 Syn');
    await screen.findAllByRole('option');
    const street = screen.getByLabelText('Address 1 Street address');
    fireEvent.keyDown(street, { key: 'ArrowDown' });
    fireEvent.keyDown(street, { key: 'ArrowDown' });
    expect(screen.getAllByRole('option')[1]?.getAttribute('aria-selected')).toBe('true');
    fireEvent.keyDown(street, { key: 'Enter' });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.getByLabelText<HTMLInputElement>('Address 1 Street address').value).toBe(
      '100 Synthetic Court',
    );
    expect(screen.getByLabelText<HTMLInputElement>('Address 1 City').value).toBe('Otherton');
    expect(screen.getByLabelText<HTMLInputElement>('Address 1 State').value).toBe('CA');
    expect(screen.getByLabelText<HTMLInputElement>('Address 1 ZIP').value).toBe('95010');
  });

  it('is picked by touch, and Escape closes the list', async () => {
    await typeStreet('100 Syn');
    await screen.findAllByRole('option');
    fireEvent.keyDown(screen.getByLabelText('Address 1 Street address'), { key: 'Escape' });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    await typeStreet('100 Synt');
    const [firstOption] = await screen.findAllByRole('option');
    if (!firstOption) throw new Error('expected an option');
    fireEvent.click(firstOption);
    expect(screen.getByLabelText<HTMLInputElement>('Address 1 Street address').value).toBe(
      '100 Synthetic Street',
    );
    expect(screen.getByLabelText<HTMLInputElement>('Address 1 ZIP').value).toBe('95000');
  });

  it('shows nothing, and stops asking, when no lookup service is set up', async () => {
    vi.mocked(suggestAddresses).mockResolvedValue({ status: 'NOT_CONFIGURED' });
    await typeStreet('100 Syn');
    await typeStreet('100 Synthetic');
    expect(suggestAddresses).toHaveBeenCalledOnce();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(screen.queryByText(/suggestion/i)).toBeNull();
    // Typing by hand still saves.
    type('Customer name', 'Synthetic Person');
    type('Address 1 City', 'Testville');
    type('Address 1 State', 'CA');
    type('Address 1 ZIP', '95000');
    save();
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledOnce();
    });
  });

  it('keeps the box working when the hub cannot answer', async () => {
    vi.mocked(suggestAddresses).mockRejectedValue(
      new Error('Address suggestions are not available'),
    );
    await typeStreet('100 Syn');
    expect(await screen.findByText('No suggestions right now. Type the address.')).toBeTruthy();
    expect(screen.queryAllByRole('option')).toHaveLength(0);
  });
});
