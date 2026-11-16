import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  cleanClientErrorReport,
  cleanClientErrorText,
  incidentFingerprint,
  incidentFrames,
  monitorIncidentTitle,
  redactTechnicalText,
  type SupportReportText,
} from '../src/index';

/**
 * Review of S0 (2026-11-16): each finding reproduced as a test before the fix. Credential-shaped
 * literals here are fakes, built at run time where a scanner could mistake them.
 */

const join = (...parts: string[]) => parts.join('');

describe('redaction misses (review item 3)', () => {
  it.each<[string, string]>([
    ['555-867-5309x12', '867-5309'],
    ['5558675309abc', '5558675309'],
    ['call5558675309', '5558675309'],
    ['phone%3D555-867-5309', '867-5309'],
    ['tel%3A%2B15558675309', '5558675309'],
    ['q=555%2D867%2D5309', '5309'],
    ['555 - 867 - 5309', '5309'],
    ['call 867-5309 today', '867-5309'],
    ['dana%40gmail.com', 'dana'],
    ['4111\n1111\n1111\n1111', '1111\n1111'],
    ['4111  1111  1111  1111', '1111  1111'],
    ['4111.1111.1111.1111', '1111.1111'],
    ['deliver to 123 main street', '123 main'],
    ['deliver to 123 MAIN STREET', '123 MAIN'],
    ['mail PO Box 12', 'Box 12'],
    ['PIN 1234', '1234'],
    ['pinCode=1234', '1234'],
    ['employeePin: 4321', '4321'],
    [join('{"device', 'Token":"deadbeefcafebabe1234"}'), 'deadbeefcafebabe1234'],
    [join('tok', 'en":"deadbeefcafe'), 'deadbeefcafe'],
    [join('Authorization: Basic ', 'dXNlcjpwYXNz'), 'dXNlcjpwYXNz'],
  ])('removes the planted value from %j', (input, planted) => {
    const out = redactTechnicalText(input);
    expect(out).not.toContain(planted);
    expect(out).toMatch(/\[(?:[a-z]+ )?removed\]/);
  });

  it.each([
    'name',
    'firstName',
    'lastName',
    'customer',
    'customerName',
    'phone',
    'email',
    'address',
    'note',
    'notes',
    'instructions',
  ])('removes the value of a quoted %s key', (key) => {
    const out = redactTechnicalText(`{"${key}":"Dana Smith","id":7}`);
    expect(out).toBe(`{"${key}":"[removed]","id":7}`);
  });

  it("removes a customer's name from V8's JSON error snippet", () => {
    const message =
      'Unexpected token \'}\', ..."customer":"Dana Smith","notes":"ring twice"}" is not valid JSON';
    const out = redactTechnicalText(message);
    expect(out).not.toContain('Dana');
    expect(out).not.toContain('ring twice');
    expect(out).toContain('is not valid JSON');
  });

  it('documents its gap: a name with no key stays', () => {
    expect(redactTechnicalText('No customer Dana Smith')).toBe('No customer Dana Smith');
  });

  it('keeps an unquoted name key, an error class and a bare 7-digit number', () => {
    for (const text of [
      'Error name: TypeError',
      'TokenExpiredError: jwt expired',
      'ticket 8675309',
      'spinner=3 pinned=true',
    ])
      expect(redactTechnicalText(text)).toBe(text);
  });

  it('removes a number cut in half at the clip boundary', () => {
    const cut = `${'x'.repeat(490)} 555-867-5`;
    expect(cut).toHaveLength(500);
    const out = cleanClientErrorText(cut);
    expect(out).not.toContain('555-867');
    expect(out.endsWith('[number removed]')).toBe(true);
    // Shorter than the limit: nothing was cut, nothing is dropped.
    expect(cleanClientErrorText('retry in 1234')).toBe('retry in 1234');
    // At the limit but ending in words: kept.
    expect(cleanClientErrorText('x'.repeat(500))).toBe('x'.repeat(500));
  });
});

describe('false positives (review item 4)', () => {
  it.each([
    'chunk-2345678901.js',
    'at f (/pos/assets/chunk-2345678901.js:12:4)',
    '/pos/assets/2125550199.js',
    'loaded index-5558675309:12:4',
  ])('keeps %j', (text) => {
    expect(redactTechnicalText(text)).toBe(text);
  });

  it('still removes an ambiguous 10-digit number (privacy wins)', () => {
    expect(redactTechnicalText('line 2125550199')).toBe('line [phone removed]');
  });
});

describe('fingerprint across minified builds (review item 2)', () => {
  const report = (message: string, stack: string): SupportReportText => ({
    app: 'POS',
    kind: 'ERROR',
    message,
    stack,
  });
  const build1 = [
    'TypeError: x is undefined',
    '    at Xe (https://hub/pos/assets/index-B1x2Yz9a.js:1:200)',
    '    at Qr (https://hub/pos/assets/index-B1x2Yz9a.js:1:900)',
    '    at a1 (https://hub/pos/assets/vendor-C3d4Ef5g.js:2:10)',
  ].join('\n');
  const build2 = [
    'TypeError: x is undefined',
    '    at Tn (https://hub/pos/assets/index-Q9w8E7r6.js:1:4410)',
    '    at e (https://hub/pos/assets/index-Q9w8E7r6.js:1:77)',
    '    at Zb3 (https://hub/pos/assets/vendor-Hh2kPq7r.js:2:99)',
  ].join('\n');

  it('gives one fingerprint for the same error in two builds', () => {
    expect(incidentFingerprint(report('TypeError: x is undefined', build1))).toBe(
      incidentFingerprint(report('TypeError: x is undefined', build2)),
    );
    expect(
      incidentFingerprint(cleanClientErrorReport(report('TypeError: x is undefined', build1))),
    ).toBe(
      incidentFingerprint(cleanClientErrorReport(report('TypeError: x is undefined', build2))),
    );
  });

  it('still tells two errors in the same file apart by their message', () => {
    expect(incidentFingerprint(report('TypeError: x is undefined', build1))).not.toBe(
      incidentFingerprint(report('RangeError: bad length', build1)),
    );
  });

  it('keeps real names: development builds and component names', () => {
    expect(
      incidentFrames(
        '    at lineTotal (/src/order/totals.ts:12:4)\n    at e (/x/index-Ab1.js:1:1)',
      ),
    ).toEqual(['lineTotal', 'index.js']);
    expect(
      incidentFrames(
        '\n    at OrderTotals (/x.js:1:1)\n    at div\n    at Xe (/y.js:1:1)',
        5,
        true,
      ),
    ).toEqual(['OrderTotals', 'div', 'y.js']);
  });
});

describe('monitor incident titles (review item 10)', () => {
  it.each<[string, string]>([
    ['hub', 'The hub is not answering'],
    ['hub-loop', 'The hub is running slowly'],
    ['database', 'The database is not answering'],
    ['database-queries', 'A database request is stuck'],
    ['outbox', 'Changes are waiting to be sent'],
    ['pins', 'Many wrong PINs'],
    ['disk', "The hub's disk is nearly full"],
    ['backups', 'Backups are behind'],
    ['restore-drill', 'The nightly restore check failed'],
    ['screens', 'A screen has stopped checking in'],
    ['kitchen:0193b1c2-3d4e-7f00-8a9b-0c1d2e3f4a5b', 'A kitchen printer needs attention'],
    ['test', 'A check on the hub is failing'],
    ['toString', 'A check on the hub is failing'],
  ])('%s -> %j', (checkId, title) => {
    expect(monitorIncidentTitle(checkId)).toBe(title);
  });
});

describe('linear time (review item 1)', () => {
  /** Adversarial inputs for each pattern family, at a given length. */
  const families: Record<string, (n: number) => string> = {
    'digit groups': (n) => '1 '.repeat(n / 2),
    'zero groups': (n) => '0 '.repeat(n / 2),
    'four-digit groups': (n) => '4111 '.repeat(n / 5),
    dots: (n) => '1.'.repeat(n / 2),
    dashes: (n) => '4-'.repeat(n / 2),
    'phone-like': (n) => '555-867-'.repeat(n / 8),
    'at signs': (n) => 'a@'.repeat(n / 2),
    'email dots': (n) => `a@${'a.'.repeat(n / 2 - 1)}`,
    'local part': (n) => `${'a'.repeat(n - 1)}@`,
    'percent escapes': (n) => '%2D1'.repeat(n / 4),
    'percent signs': (n) => '%25'.repeat(Math.floor(n / 3)),
    'key=key=': (n) => 'key='.repeat(n / 4),
    'pin:pin:': (n) => 'pin:'.repeat(n / 4),
    'repeated token keys': (n) => join('tok', 'en=').repeat(Math.floor(n / 6)),
    'quoted keys': (n) => '"a":'.repeat(n / 4),
    slashes: (n) => `a://h${'/'.repeat(n - 6)}"`,
    'path segments': (n) => `${'/a'.repeat(n / 2 - 1)}?`,
    'question marks': (n) => 'a?'.repeat(n / 2),
    schemes: (n) => 'a:'.repeat(n / 2),
    'glued URLs': (n) => 'http://h/'.repeat(Math.floor(n / 9)),
    'address words': (n) => `1 ${'Aa '.repeat(Math.floor(n / 3))}`,
    bearer: (n) => 'Bearer '.repeat(Math.floor(n / 7)),
    quotes: (n) => "'".repeat(n),
    parens: (n) => ')'.repeat(n),
    mixed: (n) => 'x.js:1:2 4111 '.repeat(Math.floor(n / 14)),
  };
  const time = (f: () => void) => {
    let best = Infinity;
    // The best of several runs: the full check runs every package at once, and a single
    // run on a busy machine measures the machine, not the code.
    for (let i = 0; i < 9; i++) {
      const t = performance.now();
      f();
      best = Math.min(best, performance.now() - t);
    }
    return best;
  };
  // Warm the code up first: the hub runs it warm.
  for (let i = 0; i < 20; i++)
    for (const make of Object.values(families)) redactTechnicalText(make(4_000));

  it.each(Object.entries(families))('%s: 40,000 characters scale linearly', (_name, make) => {
    const small = make(4_000);
    const large = make(40_000);
    const t4 = time(() => redactTechnicalText(small));
    const t40 = time(() => redactTechnicalText(large));
    // Ten times the text: linear work takes about 10 times as long, quadratic about 100. The
    // line is drawn between them (40), so a busy machine does not fail linear code and a
    // quadratic pattern still does. The 0.25 ms floor keeps timer noise out of a fast case.
    expect(t40).toBeLessThan(40 * Math.max(t4, 0.25));
    expect(t40).toBeLessThan(250);
    // Fingerprinting the same text stays cheap too.
    expect(
      time(() => incidentFingerprint({ app: 'POS', kind: 'ERROR', message: large, stack: large })),
    ).toBeLessThan(250);
  });

  it('cleans and fingerprints a worst-case 20-entry batch in well under a quarter second', () => {
    for (const make of Object.values(families)) {
      const stack = make(4_000).slice(0, 4_000);
      const message = make(500).slice(0, 500);
      const batch = () => {
        for (let i = 0; i < 20; i++)
          incidentFingerprint(
            cleanClientErrorReport({
              app: 'POS',
              kind: 'ERROR',
              message,
              stack,
              componentStack: stack,
            }),
          );
      };
      batch();
      expect(time(batch)).toBeLessThan(150);
    }
  });
});

describe('idempotence over the review cases', () => {
  it('applying it twice is the same as once', () => {
    const pieces = [
      '555-867-5309x12',
      'call5558675309',
      'phone%3D555-867-5309',
      'tel%3A%2B15558675309',
      '555 - 867 - 5309',
      '867-5309',
      'dana%40gmail.com',
      '4111\n1111\n1111\n1111',
      '4111.1111.1111.1111',
      '123 main street',
      'PO Box 12',
      'PIN 1234',
      'pinCode=1234',
      '"name":"Dana"',
      'chunk-2345678901.js',
      '%2B',
      '%40',
      '"',
      ':',
      '=',
      ' ',
      '1',
      '-',
      '.',
      '[removed]',
    ];
    fc.assert(
      fc.property(
        fc.array(fc.oneof(fc.constantFrom(...pieces), fc.string({ maxLength: 6 })), {
          maxLength: 8,
        }),
        (parts) => {
          const once = redactTechnicalText(parts.join(''));
          expect(redactTechnicalText(once)).toBe(once);
        },
      ),
      { numRuns: 3000 },
    );
  });
});
