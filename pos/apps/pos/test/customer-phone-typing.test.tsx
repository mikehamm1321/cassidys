import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Customer } from '@cassidys/contracts';
import { CustomerSheet } from '../src/customers/CustomerSheet';
import { TypedCustomerSheet } from '../src/customers/TypedCustomerSheet';
import { getCustomer, saveCustomer, searchCustomers } from '../src/api/customers';
import { PHONE_LOOKUP_DEBOUNCE_MS } from '../src/customers/PhoneField';

// N-2 (owner, 2026-11-24): "the phone number should have a hard field to enter ... like
// (xxx)-xxx-xxxx". The boxes show the system's printed form, (831) 555-0142. Synthetic data.
vi.mock('../src/api/customers', () => ({
  getCustomer: vi.fn(),
  saveCustomer: vi.fn(),
  searchCustomers: vi.fn(),
  suggestAddresses: vi.fn().mockResolvedValue({ status: 'NOT_CONFIGURED' }),
}));

const ABROAD = '019a4b2c-0000-7000-8000-000000000401';
const ABROAD_PHONE = '019a4b2c-0000-7000-8000-000000000491';
const abroad: Customer = {
  id: ABROAD,
  locationId: '019a4b2c-0000-7000-8000-000000000104',
  version: 2,
  createdAt: '2026-11-20T08:00:00Z',
  updatedAt: '2026-11-20T08:00:00Z',
  details: {
    name: 'Visiting Guest',
    notes: '',
    flags: [],
    phones: [{ id: ABROAD_PHONE, label: '', number: '+442071234567', primary: true }],
    addresses: [],
  },
};

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.mocked(searchCustomers).mockResolvedValue({ customers: [], truncated: false });
  vi.mocked(getCustomer).mockImplementation((id) =>
    id === ABROAD ? Promise.resolve(structuredClone(abroad)) : Promise.reject(new Error('none')),
  );
  vi.mocked(saveCustomer).mockResolvedValue({ customerId: ABROAD, version: 3 });
});
afterEach(() => {
  vi.useRealTimers();
});

const setValue = (box: HTMLInputElement, text: string) => {
  // The prototype's setter, as fireEvent.change uses, so React sees the browser's edit.
  Reflect.set(HTMLInputElement.prototype, 'value', text, box);
};
/**
 * One keystroke as a browser does it: keydown, and unless that was prevented, the browser's own
 * edit at the caret followed by an input event. (jsdom has no user-event here.)
 */
function press(box: HTMLInputElement, k: string) {
  const start = box.selectionStart ?? box.value.length;
  const end = box.selectionEnd ?? start;
  if (!fireEvent.keyDown(box, { key: k })) return;
  const v = box.value;
  let text: string;
  let caret: number;
  if (k === 'Backspace') {
    if (start === end && start === 0) return;
    text =
      start === end ? v.slice(0, start - 1) + v.slice(start) : v.slice(0, start) + v.slice(end);
    caret = start === end ? start - 1 : start;
  } else if (k === 'Delete') {
    if (start === end && start === v.length) return;
    text =
      start === end ? v.slice(0, start) + v.slice(start + 1) : v.slice(0, start) + v.slice(end);
    caret = start;
  } else {
    text = v.slice(0, start) + k + v.slice(end);
    caret = start + 1;
  }
  setValue(box, text);
  box.setSelectionRange(caret, caret);
  fireEvent.input(box);
}
function typeKeys(box: HTMLInputElement, keys: string) {
  const seen: string[] = [];
  for (const k of keys) {
    press(box, k);
    seen.push(box.value);
  }
  return seen;
}
const caretAt = (box: HTMLInputElement, at: number) => {
  box.focus();
  box.setSelectionRange(at, at);
};

function openNew() {
  render(
    <CustomerSheet
      employeeId="employee"
      deviceId="device"
      canEdit
      onSelect={vi.fn().mockResolvedValue(true)}
      onClose={vi.fn()}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'New customer' }));
  fireEvent.click(screen.getByRole('button', { name: 'Add phone' }));
  const box = screen.getByLabelText<HTMLInputElement>('Phone 1');
  box.focus();
  return box;
}
const settle = () =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(PHONE_LOOKUP_DEBOUNCE_MS + 10);
  });

describe('the profile form’s phone box takes the pattern', () => {
  it('is a numeric box with the pattern as its hint', () => {
    const box = openNew();
    expect(box.type).toBe('tel');
    expect(box.inputMode).toBe('numeric');
    expect(box.getAttribute('autocomplete')).toBe('off');
    expect(box.placeholder).toBe('(___) ___-____');
    expect(box.value).toBe('');
  });

  it('shows the number formatted as it is typed (the typing table)', () => {
    const box = openNew();
    expect(typeKeys(box, '8315550142')).toEqual([
      '(8',
      '(83',
      '(831',
      '(831) 5',
      '(831) 55',
      '(831) 555',
      '(831) 555-0',
      '(831) 555-01',
      '(831) 555-014',
      '(831) 555-0142',
    ]);
    expect(box.selectionStart).toBe(14);
  });

  it('ignores letters, spaces and punctuation typed by hand', () => {
    const box = openNew();
    typeKeys(box, 'a8 3-1.5x(5)5+0142');
    expect(box.value).toBe('(831) 555-0142');
  });

  it('ignores an eleventh digit, and the caret stays where it was', () => {
    const box = openNew();
    typeKeys(box, '83155501429');
    expect(box.value).toBe('(831) 555-0142');
    caretAt(box, 2);
    press(box, '7');
    expect(box.value).toBe('(831) 555-0142');
    expect(box.selectionStart).toBe(2);
  });

  it.each(['+1 831-555-0142', '1 (831) 555 0142', '831.555.0142', '18315550142'])(
    'a pasted or scanned %s becomes the same ten digits',
    (pasted) => {
      const box = openNew();
      fireEvent.change(box, { target: { value: pasted } });
      expect(box.value).toBe('(831) 555-0142');
    },
  );

  it('backspace takes the last digit, even after a bracket, space or dash', () => {
    const box = openNew();
    typeKeys(box, '8315');
    expect(box.value).toBe('(831) 5');
    press(box, 'Backspace');
    expect(box.value).toBe('(831');
    press(box, 'Backspace');
    expect(box.value).toBe('(83');

    fireEvent.change(box, { target: { value: '8315550142' } });
    caretAt(box, 10); // just after the dash
    press(box, 'Backspace');
    expect(box.value).toBe('(831) 550-142');
    expect(box.selectionStart).toBe(8);

    fireEvent.change(box, { target: { value: '8315550142' } });
    caretAt(box, 5); // just after the bracket
    press(box, 'Backspace');
    expect(box.value).toBe('(835) 550-142');
    expect(box.selectionStart).toBe(3);

    fireEvent.change(box, { target: { value: '8315550142' } });
    caretAt(box, 6); // just after the space
    press(box, 'Backspace');
    expect(box.value).toBe('(835) 550-142');
    expect(box.selectionStart).toBe(3);
  });

  it('deleting or typing in the middle keeps the digits in order and the caret in place', () => {
    const box = openNew();
    fireEvent.change(box, { target: { value: '8315550142' } });
    caretAt(box, 7); // (831) 5|55-0142
    press(box, 'Backspace');
    expect(box.value).toBe('(831) 550-142');
    expect(box.selectionStart).toBe(4);
    caretAt(box, 7); // (831) 5|50-142
    press(box, '9');
    expect(box.value).toBe('(831) 595-0142');
    expect(box.selectionStart).toBe(8);
    caretAt(box, 4); // (831|) 595-0142: Delete takes the 5 beyond the bracket
    press(box, 'Delete');
    expect(box.value).toBe('(831) 950-142');
    expect(box.selectionStart).toBe(4);
  });

  it('asks the hub’s phone search with clean digits, from three digits on', async () => {
    const box = openNew();
    vi.mocked(searchCustomers).mockClear();
    typeKeys(box, '83');
    await settle();
    expect(searchCustomers).not.toHaveBeenCalled();
    typeKeys(box, '1');
    await settle();
    expect(vi.mocked(searchCustomers).mock.calls.map((c) => c[0])).toEqual(['831']);
    fireEvent.change(box, { target: { value: '+1 831-555-0142' } });
    await settle();
    expect(vi.mocked(searchCustomers).mock.calls.at(-1)?.[0]).toBe('8315550142');
  });
});

describe('saving the profile', () => {
  it('refuses an incomplete number with a plain message beside the box', async () => {
    const box = openNew();
    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Kim R.' } });
    typeKeys(box, '831555');
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Phone 1: Enter all ten digits of the phone number',
    );
    expect(box.getAttribute('aria-invalid')).toBe('true');
    const described = document.getElementById(box.getAttribute('aria-describedby') ?? '');
    expect(described?.textContent).toBe('Enter all ten digits of the phone number');
    expect(saveCustomer).not.toHaveBeenCalled();
  });

  it('sends a complete number in the printed form, which the hub accepts today', async () => {
    const box = openNew();
    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Kim R.' } });
    typeKeys(box, '8315550142');
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledOnce();
    });
    expect(vi.mocked(saveCustomer).mock.calls[0]?.[0].details.phones).toMatchObject([
      { number: '(831) 555-0142', primary: true },
    ]);
  });

  it('an empty phone row is left out, as before', async () => {
    openNew();
    fireEvent.change(screen.getByLabelText('Customer name'), { target: { value: 'Kim R.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledOnce();
    });
    expect(vi.mocked(saveCustomer).mock.calls[0]?.[0].details.phones).toEqual([]);
  });
});

describe('a stored number that is not a ten-digit US number', () => {
  async function editAbroad() {
    render(
      <CustomerSheet
        employeeId="employee"
        deviceId="device"
        canEdit
        initialCustomerId={ABROAD}
        onSelect={vi.fn().mockResolvedValue(true)}
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(await screen.findByRole('button', { name: 'Edit profile' }));
    return screen.findByLabelText<HTMLInputElement>('Phone 1');
  }
  const savedNumber = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Save profile' }));
    await waitFor(() => {
      expect(saveCustomer).toHaveBeenCalledOnce();
    });
    return vi.mocked(saveCustomer).mock.calls[0]?.[0].details.phones[0]?.number;
  };

  it('is shown exactly as stored and saved untouched', async () => {
    const box = await editAbroad();
    expect(box.value).toBe('+442071234567');
    expect(box.placeholder).toBe('');
    fireEvent.change(screen.getByLabelText('Customer name'), {
      target: { value: 'Visiting Guest R.' },
    });
    expect(await savedNumber()).toBe('+442071234567');
  });

  it('stays editable without the pattern and is never cut short', async () => {
    const box = await editAbroad();
    caretAt(box, box.value.length);
    typeKeys(box, '89');
    expect(box.value).toBe('+44207123456789');
    press(box, 'Backspace');
    press(box, 'Backspace');
    press(box, 'Backspace');
    expect(box.value).toBe('+44207123456');
    press(box, '8');
    expect(box.value).toBe('+442071234568');
    expect(await savedNumber()).toBe('+442071234568');
  });

  it('a pasted international number is kept as pasted, not made into a US number', () => {
    const box = openNew();
    fireEvent.change(box, { target: { value: '+44 20 7123 4567' } });
    expect(box.value).toBe('+44 20 7123 4567');
  });
});

describe('the sheet’s Phone lookup box takes the pattern', () => {
  const mount = (initialPhone?: string) =>
    render(
      <CustomerSheet
        employeeId="employee"
        deviceId="device"
        canEdit
        {...(initialPhone ? { initialPhone } : {})}
        onSelect={vi.fn().mockResolvedValue(true)}
        onClose={vi.fn()}
      />,
    );

  it('shows the pattern as typed and searches from three digits, with clean digits', async () => {
    mount();
    const box = screen.getByLabelText<HTMLInputElement>('Phone lookup');
    expect(box.inputMode).toBe('numeric');
    expect(box.placeholder).toBe('(___) ___-____');
    box.focus();
    expect(typeKeys(box, '8315')).toEqual(['(8', '(83', '(831', '(831) 5']);
    await settle();
    expect(vi.mocked(searchCustomers).mock.calls.at(-1)?.[0]).toBe('8315');
    press(box, 'Backspace');
    press(box, 'Backspace');
    await settle();
    expect(box.value).toBe('(83');
    expect(screen.queryByText('No matching customers.')).toBeNull();
  });

  it('a caller’s number reads in the pattern and is searched by its ten digits', async () => {
    // The hub reads 8315550199 and +18315550199 as the same prefix (+18315550199).
    mount('+18315550199');
    const box = screen.getByLabelText<HTMLInputElement>('Phone lookup');
    expect(box.value).toBe('(831) 555-0199');
    await settle();
    expect(vi.mocked(searchCustomers).mock.calls.at(-1)?.[0]).toBe('8315550199');
  });

  it('a caller’s international number is shown and searched exactly as given', async () => {
    mount('+442071234567');
    const box = screen.getByLabelText<HTMLInputElement>('Phone lookup');
    expect(box.value).toBe('+442071234567');
    await settle();
    expect(vi.mocked(searchCustomers).mock.calls.at(-1)?.[0]).toBe('+442071234567');
  });
});

describe('the typed-customer phone box (hub away) takes the pattern', () => {
  it('shows the pattern and puts the printed form on the order', async () => {
    const onUse = vi.fn(() => Promise.resolve(true));
    render(<TypedCustomerSheet canEdit onUse={onUse} onClose={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('Name for the order'), { target: { value: 'Riley' } });
    const box = screen.getByLabelText<HTMLInputElement>('Phone');
    expect(box.inputMode).toBe('numeric');
    expect(box.placeholder).toBe('(___) ___-____');
    box.focus();
    typeKeys(box, '83155501779');
    expect(box.value).toBe('(831) 555-0177');
    fireEvent.click(screen.getByRole('button', { name: 'Use for this order' }));
    await waitFor(() => {
      expect(onUse).toHaveBeenCalledWith({ name: 'Riley', phone: '(831) 555-0177' });
    });
  });

  it('an earlier typed international number is shown as typed and kept', async () => {
    const onUse = vi.fn(() => Promise.resolve(true));
    render(
      <TypedCustomerSheet
        canEdit
        typed={{ name: 'Riley', phone: '+44 20 7123 4567' }}
        onUse={onUse}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByLabelText<HTMLInputElement>('Phone').value).toBe('+44 20 7123 4567');
    fireEvent.click(screen.getByRole('button', { name: 'Use for this order' }));
    await waitFor(() => {
      expect(onUse).toHaveBeenCalledWith({ name: 'Riley', phone: '+44 20 7123 4567' });
    });
  });
});
