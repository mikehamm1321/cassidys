import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { REDACTION_MARKERS, redactText, redactTranscript } from '../src/index';

/**
 * M7-T11: what the redaction removes and what it keeps. Every case checks the secret is gone
 * (not just that a marker appeared), and the "keeps" cases check the text is unchanged.
 */
const r = redactText;
const DIGIT_WORDS = 'zero one two three four five six seven eight nine'.split(' ');
/** 13 or more digits with nothing but spaces and punctuation between them. */
const LONG_DIGIT_RUN = /(?:\p{Nd}[^\p{L}\p{Nd}]*){12}\p{Nd}/u;
/** 5 digit words in a row. */
const SPOKEN_RUN = new RegExp(
  `\\b(?:(?:${DIGIT_WORDS.join('|')}|oh)\\W+){4}(?:${DIGIT_WORDS.join('|')}|oh)\\b`,
  'i',
);

const SPANISH = 'cero uno dos tres cuatro cinco seis siete ocho nueve'.split(' ');
/** 5 Spanish digit words in a row. */
const SPANISH_RUN = new RegExp(
  `(?:^|[^\\p{L}])(?:(?:${SPANISH.join('|')})[^\\p{L}]+(?:eh[^\\p{L}]+)?){4}(?:${SPANISH.join('|')})(?![\\p{L}])`,
  'iu',
);

function gone(out: string, ...secrets: string[]) {
  for (const s of secrets) expect(out, `"${s}" survived in: ${out}`).not.toContain(s);
}

describe('card numbers', () => {
  it.each([
    ['spaces', 'My card number is 4111 1111 1111 1111 thanks'],
    ['dashes', 'it is 4111-1111-1111-1111'],
    ['no gaps', 'number 4111111111111111.'],
    ['dots', '4111.1111.1111.1111'],
    ['slashes and mixed gaps', '4111 / 1111-1111 . 1111'],
    ['15-digit Amex', 'amex 3782 822463 10005'],
    ['13 digits', 'old visa 4222222222222'],
    ['19 digits', '6011 0009 9013 9424 123'],
    ['said with uh between groups', '4111, uh, 1111, um, 1111, 1111'],
  ])('removes a written card number: %s', (_name, text) => {
    const out = r(text);
    expect(out).not.toMatch(/\d{4}/);
    expect(out).toContain(REDACTION_MARKERS.CARD);
  });

  it('removes a card number spoken digit by digit', () => {
    const out = r(
      'yeah it is four one one one one one one one one one one one one one one one okay',
    );
    expect(out).not.toMatch(SPOKEN_RUN);
    gone(out, 'four one one');
    expect(out).toMatch(/^yeah it is \[card removed\] okay$/);
  });

  it('removes a spoken card number with fillers between the groups', () => {
    const out = r('four one one one, uh, one one one one, um, one one one one and one one one one');
    expect(out).not.toMatch(/\b(one|four)\b/);
  });

  it('removes a card number spoken in pairs and teens', () => {
    const out = r('forty one eleven, eleven eleven, eleven eleven, eleven eleven');
    expect(out).not.toMatch(/eleven|forty/);
  });

  it('removes a spoken card number where speech-to-text wrote "for" and "to"', () => {
    const out = r('for one one one to two two two for four four four one one one one');
    expect(out).not.toMatch(SPOKEN_RUN);
    gone(out, 'one one', 'two two', 'four four');
  });

  it('removes full-width digits and digits with invisible characters between them', () => {
    gone(r('４１１１ １１１１ １１１１ １１１１'), '１１１１', '1111');
    gone(r('4111​1111​1111​1111'), '4111', '1111');
  });

  it.each([
    ['single digits with spaces', '4 1 1 1 1 1 1 1 1 1 1 1 1 1 1 1'],
    ['capitals and hyphens', 'FOUR-ONE-ONE-ONE-ONE-ONE-ONE-ONE-ONE-ONE-ONE-ONE-ONE'],
    ['numerals and words mixed', '4 one one 1 1111 one one one one 1111'],
    ['thousands and hundreds', 'four thousand one hundred eleven, one thousand one hundred eleven'],
    ['x between groups', '4111x1111x1111x1111'],
  ])('removes a card number: %s', (_name, text) => {
    const out = r(text);
    expect(out).not.toMatch(/\d/);
    expect(out).not.toMatch(/\b(one|four|thousand|hundred|eleven)\b/i);
  });

  it('removes 13 digits close together even with letters between them', () => {
    const out = r('4111a1111b1111c1111');
    expect(out.replace(/\D/g, '').length).toBeLessThan(5);
  });
});

describe('numbers split across lines', () => {
  it('removes a card number broken over two caller lines', () => {
    const { lines } = redactTranscript(['Sure, it is 4111 1111', '1111 1111']);
    expect(lines).toHaveLength(2);
    expect(lines.join(' ')).not.toMatch(/\d/);
    expect(lines[0]).toBe('Sure, it is [card removed]');
    expect(lines[1]).toBe('');
  });

  it('removes card groups read between the agent saying okay', () => {
    const { lines } = redactTranscript([
      'The card is 4111',
      'Okay',
      '1111',
      'Mm-hmm, go on',
      '1111',
      'Got it',
      '1111',
    ]);
    expect(lines.join('\n')).not.toMatch(/\d/);
    expect(lines[1]).toBe('Okay');
    expect(lines[3]).toBe('Mm-hmm, go on');
  });

  it('removes card groups with the agent asking for the next ones in between', () => {
    const { lines } = redactTranscript([
      '4111',
      'Thank you, and the next four digits please?',
      '1111',
      'Great, and the next four?',
      '1111 1111',
    ]);
    expect(lines.join('\n')).not.toMatch(/\d/);
    expect(lines[1]).toBe('Thank you, and the next four digits please?');
  });

  it('removes card groups read in separate lines with no card word', () => {
    const { lines } = redactTranscript(['4111 2222', 'okay', '3333 4444', 'yes', '5555']);
    expect(lines.join('\n')).not.toMatch(/\d/);
  });

  it('removes a spoken number broken over lines', () => {
    const { lines } = redactTranscript(['four one one one one one one one', 'one one one one']);
    expect(lines.join(' ')).not.toMatch(/\bone\b|\bfour\b/);
  });

  it('removes a phone number broken over lines', () => {
    const { lines } = redactTranscript(['My number is 831', '555 0100']);
    expect(lines.join(' ')).not.toMatch(/\d/);
    expect(lines[0]).toContain('My number is');
  });
});

describe('expiry and security code near a card', () => {
  it.each([
    ['security code is 123', ['123']],
    ['the CVV is seven four two', ['seven four two']],
    ['card expires 05/27', ['05', '27']],
    ['expiration oh five twenty seven', ['oh five', 'twenty seven']],
    ['it is a visa, exp 5 27, code 4 4 1', ['5 27', '4 4 1']],
  ])('removes "%s"', (text, secrets) => {
    gone(r(text), ...secrets);
  });
});

describe('bank, social security and other ID numbers', () => {
  it.each([
    ['social security 123-45-6789', ['123', '6789']],
    ['my social is one two three four five six seven eight nine', ['one two three']],
    ['routing number 021000021', ['021000021']],
    ['checking account 12345678', ['12345678']],
    ['the account ending in 4321', ['4321']],
    ['my PIN is 9876', ['9876']],
    ['born 1985', ['1985']],
    ['123456789', ['123456789']],
  ])('removes "%s"', (text, secrets) => {
    gone(r(text), ...secrets);
  });
});

describe('phone numbers', () => {
  it.each([
    ['call me at (831) 555-0100', ['831', '555', '0100']],
    ['it is 831.555.0100', ['831', '0100']],
    ['+1 831 555 0100', ['831', '0100']],
    ['555-0100', ['555', '0100']],
    ['eight three one five five five oh one hundred', ['five five five', 'one hundred']],
    ['cell is 0100', ['0100']],
  ])('removes "%s"', (text, secrets) => {
    gone(r(text), ...secrets);
  });
});

describe('email and web addresses', () => {
  it.each([
    ['send it to dana.smith77@gmail.com please', ['dana.smith77', 'gmail']],
    ['dana @ gmail.com', ['dana', 'gmail']],
    ['my email is dana at gmail dot com', ['dana', 'gmail', 'dot com']],
    ['it is d a n a at yahoo dot com', ['d a n a', 'yahoo']],
    ['dana underscore smith at outlook dot com', ['dana', 'smith', 'outlook']],
    ['dana dot smith seventy seven at icloud dot com', ['dana', 'smith', 'seventy', 'icloud']],
    ['just dana at gmail', ['dana', 'gmail']],
    ['dana at gee mail dot com', ['dana', 'gee', 'mail dot']],
    ['look us up at cassidys dot com', ['cassidys']],
    ['DANA@EXAMPLE.ORG', ['DANA', 'EXAMPLE']],
  ])('removes "%s"', (text, secrets) => {
    const out = r(text);
    gone(out, ...secrets);
    expect(out).toContain(REDACTION_MARKERS.EMAIL);
  });

  it('keeps the words around an email', () => {
    expect(r('my email is dana at gmail dot com, thanks')).toBe(
      'my email is [email removed], thanks',
    );
  });
});

describe('street addresses', () => {
  it('removes a house number and street and keeps the name', () => {
    expect(r('This is Dana, 42 Oak Street')).toBe('This is Dana, [address removed]');
  });

  it('keeps the quantity in "two large pizzas" when a house number follows', () => {
    const out = r('I want two large pizzas delivered to 42 Oak Street');
    expect(out).toContain('I want two large pizzas');
    gone(out, '42', 'Oak');
  });

  it('keeps "2 large pizzas" written as a numeral before an address', () => {
    const out = r('2 large pizzas, 1 small, to 315 West Alisal St.');
    expect(out).toContain('2 large pizzas, 1 small');
    gone(out, '315', 'Alisal');
  });

  it.each([
    ['1600 Pennsylvania Ave NW, Apt 4B', ['1600', 'Pennsylvania', '4B']],
    ['one twenty three Calle Cebu', ['one twenty three', 'Cebu']],
    ['123 5th Avenue', ['123', '5th']],
    ['18 Martin Luther King Blvd', ['18', 'Luther']],
    ['42, Oak Street', ['42', 'Oak']],
    ['I am in apartment 12', ['12']],
    ['PO Box 456', ['456']],
    ['my address is 18 Maple', ['18', 'Maple']],
    ['I live at 7 Elm', ['7', 'Elm']],
    ['77 Main St, Salinas 93901', ['77', '93901']],
  ])('removes "%s"', (text, secrets) => {
    gone(r(text), ...secrets);
  });
});

describe('what stays', () => {
  it.each([
    'This is Dana Smith, I would like a large pepperoni',
    'Two large pepperoni pizzas and 12 wings for pickup at 6:30',
    "That's $24.99 for the large and $13.99 for the wings, $38.98 total",
    'Can I get 2 16 inch pizzas, half pepperoni half mushroom?',
    'I will pay by card when I pick it up',
    'Pick up on Main Street around 7',
    'Make it well done, no onions, extra sauce',
    'Three medium cheese and one large Hawaiian',
    'Can I get 2 16 inch pepperoni, a 14 inch cheese, 12 wings and a 20 ounce coke for 6:30 pm',
    'I will be there at 6 point 30',
    'Make that two for one, the 2 for 1 deal',
  ])('keeps "%s"', (text) => {
    expect(r(text)).toBe(text);
  });
});

describe('lead review gaps', () => {
  it.each([
    ['the three numbers on the back are 9 8 7', ['9 8 7']],
    ['the three numbers on the back are nine eight seven', ['nine eight seven']],
    ['the 3 digits are 4 4 2', ['4 4 2']],
    ['the verification is 552', ['552']],
    ['security is 31', ['31']],
  ])('removes a security code said without a card word: "%s"', (text, secrets) => {
    gone(r(text), ...secrets);
  });

  it.each([
    ['I am at twelve thirty four northeast Broadway', ['twelve thirty four', 'Broadway']],
    ['bring it to 88 Pine', ['88', 'Pine']],
    ["we're at 88 Pine", ['88', 'Pine']],
    ["I'm at 4 Elm, thanks", ['4 Elm']],
    ['send it to 1500 Lincoln', ['1500', 'Lincoln']],
    ['come to 9 Cedar', ['9', 'Cedar']],
    ["it's at 300 Vine", ['300', 'Vine']],
    ['the house is at 17 Larkin', ['17', 'Larkin']],
    ['live at 61 Bay', ['61', 'Bay']],
    ['1234 NE Broadway', ['1234', 'Broadway']],
    ['estoy en 45 Alisal', ['45', 'Alisal']],
  ])('removes an address after a place phrase or with a direction: "%s"', (text, secrets) => {
    const out = r(text);
    gone(out, ...secrets);
    expect(out).toContain(REDACTION_MARKERS.ADDRESS);
  });

  it.each([
    'I want two large pizzas delivered to 42 Oak Street',
    "I'm at 6 pm",
    "We're at 6:30",
    "It's ready in 20 minutes",
    "Come to the counter at 6 o'clock",
  ])('keeps quantities and times around place phrases: "%s"', (text) => {
    const out = r(text);
    if (text.includes('42 Oak')) {
      expect(out).toContain('I want two large pizzas delivered to');
      gone(out, '42', 'Oak');
    } else expect(out).toBe(text);
  });

  it('removes a card number spoken in Spanish', () => {
    const out = r('cuatro uno uno uno uno uno uno uno uno uno uno uno uno uno uno uno');
    expect(out).not.toMatch(/\b(cuatro|uno)\b/);
  });

  it.each([
    ['mi tarjeta es cuatro uno uno uno, uno uno uno uno', ['cuatro', 'uno uno']],
    [
      'el teléfono es ocho tres uno cinco cinco cinco cero uno cero cero',
      ['ocho tres', 'cero uno'],
    ],
    ['número treinta y cuatro doce', ['treinta', 'doce']],
    ['vence cero cinco veintisiete', ['cero cinco', 'veintisiete']],
    ['el código es siete cuatro dos', ['siete cuatro dos']],
  ])('removes Spanish numbers near Spanish context words: "%s"', (text, secrets) => {
    gone(r(text), ...secrets);
  });

  it.each(['una pizza grande y dos sodas', 'dos pizzas grandes para llevar', 'uno de pepperoni'])(
    'keeps a Spanish quantity: "%s"',
    (text) => {
      expect(r(text)).toBe(text);
    },
  );

  it('removes phones in phone shapes as phones, with the opening bracket', () => {
    expect(r('503.555.0142 or (503) 555-0142')).toBe('[phone removed] or [phone removed]');
    expect(r('call +1 503 555 0142')).toBe('call [phone removed]');
    expect(r('it is 555-0142')).toBe('it is [phone removed]');
  });
});

describe('the result', () => {
  it('keeps one line per line, counts each removed part and has no digits in markers', () => {
    const out = redactTranscript([
      'Hi, Dana here, 4111 1111 1111 1111',
      'and dana at gmail dot com',
      'two large to 42 Oak Street',
    ]);
    expect(out.lines).toEqual([
      'Hi, Dana here, [card removed]',
      'and [email removed]',
      'two large to [address removed]',
    ]);
    expect(out.counts).toEqual({ CARD: 1, PHONE: 0, EMAIL: 1, ADDRESS: 1, NUMBER: 0 });
    for (const marker of Object.values(REDACTION_MARKERS)) expect(marker).not.toMatch(/\d/);
  });

  it('redacts a whole call and names each part for what it is', () => {
    const out = redactTranscript([
      'Sure. Can I have a phone number?',
      'It is 831 555 0100, and my card is 4111 1111',
      '1111 1111, email dana.smith@gmail.com, I live at 742 Oak Street',
      'We do not take cards on the phone; you can pay at pickup.',
    ]);
    expect(out.lines).toEqual([
      'Sure. Can I have a phone number?',
      'It is [phone removed], and my card is [card removed]',
      ', email [email removed], I live at [address removed]',
      'We do not take cards on the phone; you can pay at pickup.',
    ]);
    expect(out.counts).toEqual({ CARD: 1, PHONE: 1, EMAIL: 1, ADDRESS: 1, NUMBER: 0 });
  });

  it('changes nothing on a second run', () => {
    for (const text of [
      'card 4111 1111 1111 1111 exp 05/27 cvv 123',
      'two large to 42 Oak Street apt 3, call 831 555 0100',
      'dana at gmail dot com',
    ]) {
      const once = r(text);
      expect(r(once)).toBe(once);
    }
  });
});

describe('properties', () => {
  const sep = fc.constantFrom(' ', '-', '.', ' - ', ', ', '\n', ' uh ', '/', '  ', '');
  const words = fc.array(fc.constantFrom('pizza', 'large', 'Dana', 'okay', 'thanks', 'the'), {
    maxLength: 4,
  });

  it('no run of 13 or more digits survives', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 13, maxLength: 19 }),
        fc.array(sep, { minLength: 19, maxLength: 19 }),
        words,
        words,
        (digits, seps, before, after) => {
          const number = digits.map((d, i) => `${String(d)}${seps[i] ?? ''}`).join('');
          const text = `${before.join(' ')} ${number} ${after.join(' ')}`;
          const out = redactTranscript(text.split('\n')).lines.join('\n');
          expect(out).not.toMatch(LONG_DIGIT_RUN);
        },
      ),
      { numRuns: 400 },
    );
  });

  it('no spoken run of 13 or more digits survives', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 13, maxLength: 19 }),
        fc.array(fc.constantFrom(' ', ', ', ' uh ', '-', '\n'), {
          minLength: 19,
          maxLength: 19,
        }),
        (digits, seps) => {
          const text = digits.map((d, i) => `${DIGIT_WORDS[d] ?? ''}${seps[i] ?? ''}`).join('');
          const out = redactTranscript(text.split('\n')).lines.join(' ');
          expect(out).not.toMatch(SPOKEN_RUN);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('no spoken Spanish run of 13 or more digits survives', () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 0, max: 9 }), { minLength: 13, maxLength: 19 }),
        fc.array(fc.constantFrom(' ', ', ', ' eh ', '-', '\n'), {
          minLength: 19,
          maxLength: 19,
        }),
        (digits, seps) => {
          const text = digits.map((d, i) => `${SPANISH[d] ?? ''}${seps[i] ?? ''}`).join('');
          const out = redactTranscript(text.split('\n')).lines.join(' ');
          expect(out).not.toMatch(SPANISH_RUN);
        },
      ),
      { numRuns: 300 },
    );
  });

  it('never throws and keeps the number of lines on any text', () => {
    fc.assert(
      fc.property(fc.array(fc.string({ maxLength: 200 }), { maxLength: 8 }), (lines) => {
        const out = redactTranscript(lines);
        expect(out.lines).toHaveLength(lines.length);
        expect(out.lines.join('\n')).not.toMatch(LONG_DIGIT_RUN);
      }),
      { numRuns: 300 },
    );
  });
});
