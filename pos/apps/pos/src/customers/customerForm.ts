import { CustomerWriteDetailsSchema, type CustomerInput } from '@cassidys/contracts';
import { normalizeCustomerPhone } from '@cassidys/domain';
import { PHONE_PATTERN_DIGITS, fitsPhonePattern, phonePatternDigits } from './phonePattern';

/**
 * Wave 11 (Q-67 item 5): checks the customer form the way a person reads it, before the
 * hub's own check. Every problem is found at once and named in plain words next to its
 * field. The hub's rule is unchanged; this only makes it impossible to hit it blind.
 */
export interface FormProblem {
  /** Which field: `name`, `phone:<id>`, `address:<id>:<field>`, or a list (`phones`). */
  key: string;
  /** Shown next to the field. */
  message: string;
  /** Shown in the list at the top, so the row is clear. */
  summary: string;
}
export type PreparedCustomer =
  { ok: true; details: CustomerInput } | { ok: false; problems: FormProblem[] };

/** City and state the shop's own address suggests for a new address row. */
export interface AddressPrefill {
  city: string;
  region: string;
}
type Address = CustomerInput['addresses'][number];
type Phone = CustomerInput['phones'][number];

export const ADDRESS_FIELDS = [
  ['line1', 'Street address', 200],
  ['line2', 'Apt / unit', 200],
  ['city', 'City', 100],
  ['region', 'State', 100],
  ['postalCode', 'ZIP', 20],
  ['label', 'Name for this address (Home, Work)', 60],
] as const;

export const addressKey = (id: string, field: string) => `address:${id}:${field}`;
export const phoneKey = (id: string) => `phone:${id}`;

const blank = (text: string) => text.trim() === '';
/** A row nobody filled in (city and state may hold only the shop's own pre-fill). */
export function isBlankAddress(address: Address, prefill?: AddressPrefill): boolean {
  const untouched = (text: string, filled: string | undefined) =>
    blank(text) || text.trim() === filled?.trim();
  return (
    blank(address.line1) &&
    blank(address.line2) &&
    blank(address.postalCode) &&
    blank(address.label) &&
    blank(address.instructions) &&
    untouched(address.city, prefill?.city) &&
    untouched(address.region, prefill?.region)
  );
}
const blankPhone = (phone: Phone) => blank(phone.number) && blank(phone.label);
const isIncompletePatternPhone = (number: string) =>
  !number.trim().startsWith('+') &&
  fitsPhonePattern(number) &&
  phonePatternDigits(number).length < PHONE_PATTERN_DIGITS;

/** One primary stays primary; if the primary row was dropped, the first one left takes it. */
function keepPrimary<T extends { primary: boolean }>(rows: T[]): T[] {
  if (rows.length === 0 || rows.some((row) => row.primary)) return rows;
  return rows.map((row, i) => ({ ...row, primary: i === 0 }));
}

const US_ZIP = /^\d{5}(-\d{4})?$/;

export function prepareCustomer(draft: CustomerInput, prefill?: AddressPrefill): PreparedCustomer {
  const problems: FormProblem[] = [];
  const add = (key: string, message: string, where?: string) => {
    problems.push({ key, message, summary: where ? `${where}: ${message}` : message });
  };
  if (blank(draft.name)) add('name', 'Enter the customer’s name');

  draft.phones.forEach((phone, i) => {
    if (blankPhone(phone)) return;
    const where = `Phone ${String(i + 1)}`;
    if (blank(phone.number)) {
      add(phoneKey(phone.id), 'Enter the phone number', where);
      return;
    }
    // N-2: a number in the pattern that is short of ten digits (an international number, which
    // starts with "+", keeps the hub's own rule below).
    if (isIncompletePatternPhone(phone.number)) {
      add(phoneKey(phone.id), 'Enter all ten digits of the phone number', where);
      return;
    }
    try {
      normalizeCustomerPhone(phone.number);
    } catch {
      add(
        phoneKey(phone.id),
        'This is not a phone number. Enter the area code and number, like 559-555-0101',
        where,
      );
    }
  });

  draft.addresses.forEach((address, i) => {
    if (isBlankAddress(address, prefill)) return;
    const where = `Address ${String(i + 1)}`;
    if (blank(address.line1))
      add(
        addressKey(address.id, 'line1'),
        // The owner's own mistake: the street typed into the name box.
        /^\s*\d/.test(address.label)
          ? `Enter the street address. “${address.label.trim()}” is in the address name box`
          : 'Enter the street address',
        where,
      );
    if (blank(address.city)) add(addressKey(address.id, 'city'), 'Enter the city', where);
    if (blank(address.region)) add(addressKey(address.id, 'region'), 'Enter the state', where);
    if (blank(address.postalCode))
      add(addressKey(address.id, 'postalCode'), 'Enter the ZIP code', where);
    else if (address.country === 'US' && !US_ZIP.test(address.postalCode.trim()))
      add(addressKey(address.id, 'postalCode'), 'Enter a 5-digit ZIP code, like 95000', where);
  });
  if (problems.length > 0) return { ok: false, problems };

  const cleaned: CustomerInput = {
    ...draft,
    phones: keepPrimary(draft.phones.filter((phone) => !blankPhone(phone))),
    addresses: keepPrimary(draft.addresses.filter((a) => !isBlankAddress(a, prefill))),
  };
  // The hub's own rule as a last net (lengths, duplicates), still in plain words.
  const parsed = CustomerWriteDetailsSchema.safeParse(cleaned);
  if (parsed.success) return { ok: true, details: parsed.data };
  return {
    ok: false,
    problems: parsed.error.issues.map((issue) => {
      const [list, index, field] = issue.path;
      const message =
        issue.code === 'too_big'
          ? 'This is too long'
          : issue.message === 'Remove duplicate entries'
            ? 'The same entry is there twice: remove one'
            : issue.message === 'Choose only one primary entry'
              ? 'Choose only one main entry'
              : 'Check this entry';
      if (list === 'addresses' && typeof index === 'number') {
        const row = cleaned.addresses[index];
        const n = draft.addresses.findIndex((a) => a.id === row?.id) + 1;
        return {
          key: addressKey(row?.id ?? '', String(field ?? 'line1')),
          message,
          summary: `Address ${String(n)}: ${message}`,
        };
      }
      if (list === 'phones' && typeof index === 'number') {
        const row = cleaned.phones[index];
        const n = draft.phones.findIndex((p) => p.id === row?.id) + 1;
        return { key: phoneKey(row?.id ?? ''), message, summary: `Phone ${String(n)}: ${message}` };
      }
      if (list === 'name') return { key: 'name', message, summary: `Name: ${message}` };
      const what =
        list === 'phones' ? 'Phone numbers' : list === 'addresses' ? 'Addresses' : 'Notes';
      return { key: String(list ?? 'form'), message, summary: `${what}: ${message}` };
    }),
  };
}
