import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { hasPersonalData, luhnValid, redactTechnicalText } from '../src/index';

/** Technical text that must come out byte-identical. */
const KEEP: [string, string][] = [
  ['a stack frame', '    at PizzaBuilder (/pos/assets/index-DYkf516u.js:1234:5678)'],
  ['a Firefox frame', 'render@/pos/assets/index-DYkf516u.js:10:20'],
  ['a component stack line', '    at div'],
  ['a version', 'running 0.0.1'],
  ['a dated build', 'build 2026.11.16.3'],
  ['a port', 'connect ECONNREFUSED 127.0.0.1:4000'],
  ['an HTTP status', 'Request failed with status code 409'],
  ['a duration', 'slow request ms=1234'],
  ['an uptime', 'uptimeSeconds 86400'],
  ['an ISO time', 'at 2026-11-16T18:30:00-08:00 and 2026-11-16T18:30:00.123Z'],
  ['a request id', 'request 0193b1c2-3d4e-7f00-8a9b-0c1d2e3f4a5b failed'],
  ['an order id in JSON', '{"orderId":"0193b1c2-3d4e-7f00-8a9b-0c1d2e3f4a5b","revision":12}'],
  ['epoch ms after a time word', 'at 1763251200000'],
  ['epoch ms as a key', 'ts=1763251200000'],
  ['bare epoch ms', 'stamp 1763251200000'],
  ['a 16-digit number that fails Luhn', 'ref 4111111111111112'],
  ['a 14-digit Luhn number', 'ref 41111111111110'],
  ['a 16-digit run inside a file name', 'chunk-4111111111111111.js:1:2'],
  ['a count and a price', '3 items, 2499 cents, 14 inch'],
  ['a quantity before a capitalised word that is not a street', '2 Large Pizzas'],
  ['the time-limited path, no query', '/v1/orders/0193b1c2-3d4e-7f00-8a9b-0c1d2e3f4a5b/lines'],
  ['a spinner key', 'spinner=3 pinned=true'],
];

/** Text with something planted that must be gone afterwards. */
const REMOVE: [string, string, string][] = [
  ['an email', 'saved for dana.q@example.com today', 'dana.q@example.com'],
  ['a dashed phone', 'call 831-555-0100 now', '831-555-0100'],
  ['a phone in brackets', 'call (831) 555-0100 now', '555-0100'],
  ['a +1 phone', 'sms +18315550100 failed', '8315550100'],
  ['a bare 10-digit phone', 'phone 8315550100', '8315550100'],
  ['a bare 11-digit phone', 'phone 18315550100', '8315550100'],
  ['a dotted phone', 'phone 831.555.0100', '831.555.0100'],
  ['a spaced +1 phone', 'phone +1 831 555 0100', '831 555 0100'],
  ['a spaced card', 'card 4111 1111 1111 1111 declined', '4111 1111 1111'],
  ['a dashed card', 'card 4111-1111-1111-1111 declined', '4111-1111'],
  ['a bare card', 'card 4111111111111111 declined', '4111111111111111'],
  ['a bare card after a time word', 'paid at 4111 1111 1111 1111', '4111 1111'],
  ['an Amex', 'amex 378282246310005', '378282246310005'],
  ['a grouped Amex', 'amex 3782 822463 10005', '822463'],
  ['a street', 'deliver to 42 Oak Street please', '42 Oak Street'],
  ['an avenue', 'at 1600 Pennsylvania Ave', '1600 Pennsylvania'],
  ['a street with a unit', 'to 12 Main St Apt 4B', 'Apt 4B'],
  ['a lower-case suffix', 'to 77 sunset street', '77 sunset'],
  ['a cpk key', 'key cpk_live_abc123 rejected', 'cpk_live_abc123'],
  ['an sk_live key', 'key sk_live_51Hxyz rejected', 'sk_live_51Hxyz'],
  ['an rk_live key', 'key rk_live_51Hxyz rejected', 'rk_live_51Hxyz'],
  ['an sk_test key', 'key sk_test_51Hxyz rejected', 'sk_test_51Hxyz'],
  ['a bearer token', 'Authorization: Bearer eyJhbGciOi.abc-def', 'eyJhbGciOi'],
  ['a device token header', 'x-device-token: 9f8e7d6c5b4a', '9f8e7d6c5b4a'],
  ['a device token in JSON', '{"x-device-token":"9f8e7d6c5b4a"}', '9f8e7d6c5b4a'],
  ['a PIN in JSON', '{"pin":"4321","ok":false}', '4321'],
  ['a password pair', 'password=hunter2&x=1', 'hunter2'],
  ['a token pair', 'token: abc.def.ghi', 'abc.def.ghi'],
  [
    'a URL query and its origin',
    'GET http://hub:4000/pos/orders/8f14e45f?phone=8315550100 failed',
    'phone=',
  ],
  ['a URL origin', 'GET http://hub:4000/pos/orders/8f14e45f failed', 'hub:4000'],
  ['a path query', 'GET /v1/customers/search?q=Dana failed', 'q=Dana'],
];

describe('redactTechnicalText', () => {
  it.each(KEEP)('keeps %s byte-identical', (_name, text) => {
    expect(redactTechnicalText(text)).toBe(text);
    expect(hasPersonalData(text)).toBe(false);
  });

  it.each(REMOVE)('removes %s', (_name, text, planted) => {
    const out = redactTechnicalText(text);
    expect(out).not.toContain(planted);
    expect(out).toMatch(/\[(?:card|phone|email|address|secret) removed\]|^GET \/|\/v1\//);
    expect(hasPersonalData(text)).toBe(true);
  });

  it.each<[string, string]>([
    ['call 831-555-0100 now', 'call [phone removed] now'],
    ['card 4111 1111 1111 1111 declined', 'card [card removed] declined'],
    ['deliver to 42 Oak Street please', 'deliver to [address removed] please'],
    ['to 12 Main St Apt 4B', 'to [address removed]'],
    ['{"pin":"4321","ok":false}', '{"pin":"[secret removed]","ok":false}'],
    ['Authorization: Bearer abc.def', 'Authorization: Bearer [secret removed]'],
    ['password=hunter2&x=1', 'password=[secret removed]&x=1'],
    [
      'GET http://hub:4000/pos/orders/8f14e45f?phone=8315550100 failed',
      'GET /pos/orders/<id> failed',
    ],
    [
      '    at PizzaBuilder (http://localhost:4000/pos/assets/index-DYkf516u.js?v=3:1234:5678)',
      '    at PizzaBuilder (/pos/assets/index-DYkf516u.js:1234:5678)',
    ],
    [
      'GET https://hub.local/v1/orders/0193b1c2-3d4e-7f00-8a9b-0c1d2e3f4a5b/lines/12345 404',
      'GET /v1/orders/<id>/lines/<id> 404',
    ],
  ])('%j -> %j', (input, expected) => {
    expect(redactTechnicalText(input)).toBe(expected);
  });

  it('keeps a realistic stack readable while removing what was planted in it', () => {
    const stack = [
      'TypeError: lookup failed for (831) 555-0188 / dana@example.com',
      '    at PizzaBuilder (http://localhost:4000/pos/assets/index-DYkf516u.js:1234:5678)',
      '    at OrderScreen (http://localhost:4000/pos/assets/OrderScreen-D4f5a1b2.js:88:12)',
    ].join('\n');
    expect(redactTechnicalText(stack)).toBe(
      [
        'TypeError: lookup failed for [phone removed] / [email removed]',
        '    at PizzaBuilder (/pos/assets/index-DYkf516u.js:1234:5678)',
        '    at OrderScreen (/pos/assets/OrderScreen-D4f5a1b2.js:88:12)',
      ].join('\n'),
    );
  });

  it('applying it twice is the same as once', () => {
    const fragment = fc.oneof(
      fc.constantFrom(
        ...KEEP.map(([, t]) => t),
        ...REMOVE.map(([, t]) => t),
        ' ',
        '-',
        '\n',
        ':',
        '@',
        '=',
        '"',
        '/',
        '?',
        '[card removed]',
        'Oak Street',
        'Bearer ',
        'pin=',
        'http://h:1/',
      ),
      fc.stringMatching(/^[0-9 ().+-]{1,20}$/),
      fc.string({ maxLength: 12 }),
    );
    fc.assert(
      fc.property(fc.array(fragment, { maxLength: 8 }), (parts) => {
        const once = redactTechnicalText(parts.join(''));
        expect(redactTechnicalText(once)).toBe(once);
      }),
      { numRuns: 2000 },
    );
  });
});

describe('luhnValid', () => {
  it.each<[string, boolean]>([
    ['4111111111111111', true],
    ['378282246310005', true],
    ['4111111111111112', false],
    ['', false],
  ])('%s -> %s', (digits, valid) => {
    expect(luhnValid(digits)).toBe(valid);
  });
});
