import { describe, expect, it } from 'vitest';
import { normalizeCustomerPhone } from '@cassidys/domain';
import {
  PHONE_PATTERN_HINT,
  caretAfterDigit,
  editPhoneDigits,
  fitsPhonePattern,
  formatPhonePattern,
  phoneLookupQuery,
  phonePatternDigits,
} from '../src/customers/phonePattern';
import { prepareCustomer } from '../src/customers/customerForm';

// N-2 (owner, 2026-11-24): the phone is typed into a fixed pattern, in the form the tickets and
// every screen already print: (831) 555-0142. Expected values worked out by hand from the card.

describe('formatPhonePattern: digits in, text out', () => {
  it.each([
    ['', ''],
    ['8', '(8'],
    ['83', '(83'],
    ['831', '(831'],
    ['8315', '(831) 5'],
    ['83155', '(831) 55'],
    ['831555', '(831) 555'],
    ['8315550', '(831) 555-0'],
    ['83155501', '(831) 555-01'],
    ['831555014', '(831) 555-014'],
    ['8315550142', '(831) 555-0142'],
  ])('%s shows as %s', (digits, text) => {
    expect(formatPhonePattern(digits)).toBe(text);
  });

  it('never shows more than ten digits', () => {
    expect(formatPhonePattern('83155501429')).toBe('(831) 555-0142');
  });

  it('a complete number reads the same as the tickets print it', () => {
    expect(formatPhonePattern('8315550142')).toBe('(831) 555-0142');
    expect(PHONE_PATTERN_HINT).toBe('(___) ___-____');
  });
});

describe('phonePatternDigits: text in, digits out', () => {
  it.each([
    ['8315550142', '8315550142'],
    ['(831) 555-0142', '8315550142'],
    ['+1 831-555-0142', '8315550142'],
    ['1 (831) 555 0142', '8315550142'],
    ['18315550142', '8315550142'],
    ['831.555.0142', '8315550142'],
    ['+18315550142', '8315550142'],
    ['831 abc 555', '831555'],
    ['+1 831', '831'],
    ['83155501429', '8315550142'],
    ['', ''],
  ])('%s gives %s', (text, digits) => {
    expect(phonePatternDigits(text)).toBe(digits);
  });
});

describe('fitsPhonePattern: which stored numbers take the pattern', () => {
  it.each(['', '+18315550142', '8315550142', '(831) 555-0142', '831-555-0142', '+1 831', '831'])(
    '%s takes the pattern',
    (text) => {
      expect(fitsPhonePattern(text)).toBe(true);
    },
  );
  it.each(['+442071234567', '+61412345678', '+1831555014299', '559-555-0101 ext 4', '+52 55 1234'])(
    '%s is shown as stored, without the pattern',
    (text) => {
      expect(fitsPhonePattern(text)).toBe(false);
    },
  );
});

describe('phoneLookupQuery: what the hub phone search is given', () => {
  it('clean digits for a number in the pattern', () => {
    expect(phoneLookupQuery('(831')).toBe('831');
    expect(phoneLookupQuery('(831) 555-0142')).toBe('8315550142');
    expect(phoneLookupQuery('+18315550142')).toBe('8315550142');
  });
  it('a stored international number exactly as stored', () => {
    expect(phoneLookupQuery('+442071234567')).toBe('+442071234567');
  });
});

describe('caretAfterDigit', () => {
  it('puts the caret just after the n-th digit', () => {
    expect(caretAfterDigit('(831) 555-0142', 3)).toBe(4);
    expect(caretAfterDigit('(831) 555-0142', 4)).toBe(7);
    expect(caretAfterDigit('(831) 555-0142', 6)).toBe(9);
    expect(caretAfterDigit('(831) 555-0142', 7)).toBe(11);
    expect(caretAfterDigit('(831) 555-0142', 10)).toBe(14);
    expect(caretAfterDigit('(831) 555-0142', 0)).toBe(0);
    expect(caretAfterDigit('', 0)).toBe(0);
  });
});

/** Shown text, a keystroke at a caret, the browser's own edit: then the pattern. */
function key(shown: string, caret: number, k: string) {
  let text: string;
  let at: number;
  if (k === 'Backspace') {
    text = shown.slice(0, caret - 1) + shown.slice(caret);
    at = caret - 1;
  } else {
    text = shown.slice(0, caret) + k + shown.slice(caret);
    at = caret + 1;
  }
  const edit = editPhoneDigits(shown, text, at);
  const next = formatPhonePattern(edit.digits);
  return { text: next, caret: caretAfterDigit(next, edit.caret) };
}
function typeAll(keys: string) {
  let state = { text: '', caret: 0 };
  const seen: string[] = [];
  for (const k of keys) {
    state = key(state.text, state.caret, k);
    seen.push(state.text);
  }
  return { ...state, seen };
}

describe('editPhoneDigits: keystrokes', () => {
  it('the typing table: 8315550142 key by key', () => {
    expect(typeAll('8315550142').seen).toEqual([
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
  });

  it('letters, spaces and punctuation typed by hand are ignored', () => {
    expect(typeAll('8a3 1-5.5(5)x0142').text).toBe('(831) 555-0142');
  });

  it('an eleventh digit is ignored, at the end or in the middle, and the caret stays', () => {
    expect(key('(831) 555-0142', 14, '9')).toEqual({ text: '(831) 555-0142', caret: 14 });
    expect(key('(831) 555-0142', 2, '9')).toEqual({ text: '(831) 555-0142', caret: 2 });
  });

  it('a leading 1 typed first is the country code once the eleventh digit arrives', () => {
    expect(typeAll('18315550142').text).toBe('(831) 555-0142');
  });

  it('pasted or scanned numbers become the same ten digits', () => {
    for (const pasted of ['+1 831-555-0142', '1 (831) 555 0142', '831.555.0142']) {
      const edit = editPhoneDigits('', pasted, pasted.length);
      expect(edit.digits).toBe('8315550142');
      expect(edit.caret).toBe(10);
    }
  });

  it('a paste over the whole box replaces it, and is cut at ten digits', () => {
    const edit = editPhoneDigits('(831) 555-0142', '559-555-0101 9', 14);
    expect(edit.digits).toBe('5595550101');
  });

  it('backspace at the end takes the last digit', () => {
    expect(key('(831) 555-0142', 14, 'Backspace')).toEqual({ text: '(831) 555-014', caret: 13 });
    expect(key('(831) 5', 7, 'Backspace')).toEqual({ text: '(831', caret: 4 });
  });

  it('backspace just after a bracket, space or dash takes the digit before it', () => {
    // After ")": the 1 goes.
    expect(key('(831) 555-0142', 5, 'Backspace')).toEqual({ text: '(835) 550-142', caret: 3 });
    // After the space: the 1 goes.
    expect(key('(831) 555-0142', 6, 'Backspace')).toEqual({ text: '(835) 550-142', caret: 3 });
    // After "-": the last 5 goes.
    expect(key('(831) 555-0142', 10, 'Backspace')).toEqual({ text: '(831) 550-142', caret: 8 });
  });

  it('deleting in the middle keeps the remaining digits in order, caret in place', () => {
    // "(831) 5|55-0142": the first 5 goes, the caret stays after the 1.
    expect(key('(831) 555-0142', 7, 'Backspace')).toEqual({ text: '(831) 550-142', caret: 4 });
    // Typing in the middle: the caret follows the new digit.
    expect(key('(831) 555-014', 7, '9')).toEqual({ text: '(831) 595-5014', caret: 8 });
  });

  it('Delete just before a bracket, space or dash takes the digit after it', () => {
    const edit = editPhoneDigits('(831) 555-0142', '(831 555-0142', 4, 'forward');
    expect(edit).toEqual({ digits: '831550142', caret: 3 });
  });
});

describe('saving with an incomplete number (prepareCustomer)', () => {
  const draft = (number: string) => ({
    name: 'Synthetic Person',
    notes: '',
    flags: [],
    addresses: [],
    phones: [{ id: '019a4b2c-0000-7000-8000-000000000301', label: '', number, primary: true }],
  });
  it('is refused in plain words', () => {
    const prepared = prepareCustomer(draft('(831) 555'));
    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.problems).toEqual([
      {
        key: 'phone:019a4b2c-0000-7000-8000-000000000301',
        message: 'Enter all ten digits of the phone number',
        summary: 'Phone 1: Enter all ten digits of the phone number',
      },
    ]);
  });
  it('a complete number in the pattern is what the hub accepts today', () => {
    const prepared = prepareCustomer(draft('(831) 555-0142'));
    expect(prepared.ok).toBe(true);
    expect(normalizeCustomerPhone('(831) 555-0142')).toBe('+18315550142');
  });
  it('a stored international number is left as it is', () => {
    const prepared = prepareCustomer(draft('+442071234567'));
    expect(prepared.ok && prepared.details.phones[0]?.number).toBe('+442071234567');
  });
});
