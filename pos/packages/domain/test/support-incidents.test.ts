import { describe, expect, it } from 'vitest';
import {
  cleanClientErrorReport,
  cleanClientErrorStack,
  cleanClientErrorText,
  higherSeverity,
  incidentFingerprint,
  incidentFrames,
  incidentSeverity,
  incidentTitle,
  normalizeIncidentMessage,
  sha256Hex,
  type SupportReportText,
} from '../src/index';

const build1 = [
  "TypeError: Cannot read properties of undefined (reading 'price')",
  '    at lineTotal (http://192.168.1.10:3000/pos/assets/index-BxY12abc.js:120:15)',
  '    at OrderTotals (http://192.168.1.10:3000/pos/assets/OrderScreen-D4f5a1b2.js:88:12)',
  '    at renderWithHooks (http://192.168.1.10:3000/pos/assets/vendor-Cq8xZ0pL.js:4012:22)',
  '    at updateFunctionComponent (http://192.168.1.10:3000/pos/assets/vendor-Cq8xZ0pL.js:5120:20)',
  '    at beginWork (http://192.168.1.10:3000/pos/assets/vendor-Cq8xZ0pL.js:6001:3)',
  '    at performUnitOfWork (http://192.168.1.10:3000/pos/assets/vendor-Cq8xZ0pL.js:7001:3)',
].join('\n');
// The same bug in the next release: new hashes, every line and column moved, another host.
const build2 = [
  "TypeError: Cannot read properties of undefined (reading 'price')",
  '    at lineTotal (https://hub.local/pos/assets/index-Qw9ErT3u.js:131:9)',
  '    at OrderTotals (https://hub.local/pos/assets/OrderScreen-Zx81LmNo.js:97:4)',
  '    at renderWithHooks (https://hub.local/pos/assets/vendor-Hh2kPq7r.js:4020:1)',
  '    at updateFunctionComponent (https://hub.local/pos/assets/vendor-Hh2kPq7r.js:5131:7)',
  '    at beginWork (https://hub.local/pos/assets/vendor-Hh2kPq7r.js:6010:30)',
  '    at somethingElseFurtherDown (https://hub.local/pos/assets/vendor-Hh2kPq7r.js:9:9)',
].join('\n');
// Another bug: same message shape, thrown somewhere else.
const otherBug = [
  "TypeError: Cannot read properties of undefined (reading 'price')",
  '    at couponValue (http://192.168.1.10:3000/pos/assets/index-BxY12abc.js:410:2)',
  '    at CouponPanel (http://192.168.1.10:3000/pos/assets/OrderScreen-D4f5a1b2.js:300:12)',
  '    at renderWithHooks (http://192.168.1.10:3000/pos/assets/vendor-Cq8xZ0pL.js:4012:22)',
].join('\n');

const crash = (stack: string, extra: Partial<SupportReportText> = {}): SupportReportText => ({
  app: 'POS',
  kind: 'CRASH',
  message: "Cannot read properties of undefined (reading 'price')",
  stack,
  ...extra,
});

describe('sha256Hex', () => {
  it.each([
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    [
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    ],
  ])('hashes %j to the published vector', (input, expected) => {
    expect(sha256Hex(input)).toBe(expected);
  });
});

describe('incidentFrames', () => {
  it.each<[string, string, string[]]>([
    [
      'Chrome frames: the function names, without lines, columns or files',
      build1,
      ['lineTotal', 'OrderTotals', 'renderWithHooks', 'updateFunctionComponent', 'beginWork'],
    ],
    [
      'anonymous frames fall back to the file name without its build hash',
      [
        'Error: boom',
        '    at http://hub.local/pos/assets/index-BxY12abc.js:10:5',
        '    at http://hub.local/pos/assets/chunk.3f2a1b9c.js:7:1',
        '    at Object.<anonymous> (http://hub.local/pos/assets/main-AbCdEfGh.js:1:1)',
      ].join('\n'),
      ['index.js', 'chunk.js', 'main.js'],
    ],
    [
      'Firefox and Safari frames',
      [
        'lineTotal@http://hub.local/pos/assets/index-BxY12abc.js:120:15',
        '@http://hub.local/pos/assets/index-BxY12abc.js:121:1',
      ].join('\n'),
      ['lineTotal', 'index.js'],
    ],
    [
      "React's component stack names components; `async`, `new` and `[as x]` are dropped",
      [
        '',
        '    at OrderTotals (http://hub.local/pos/assets/OrderScreen-D4f5a1b2.js:88:12)',
        '    at div',
        '    at async loadMenu (http://hub.local/pos/assets/index-BxY12abc.js:5:5)',
        '    at new Store (http://hub.local/pos/assets/index-BxY12abc.js:6:6)',
        '    at Object.handler [as onClick] (http://hub.local/pos/assets/index-BxY12abc.js:7:7)',
      ].join('\n'),
      ['OrderTotals', 'div', 'loadMenu', 'Store', 'Object.handler'],
    ],
    ['no stack, no frames', '', []],
  ])('%s', (name, stack, expected) => {
    // React's component stack keeps its short element names (`div`).
    const componentStack = name.startsWith("React's component stack");
    expect(incidentFrames(stack, 5, componentStack)).toEqual(expected);
  });
});

describe('normalizeIncidentMessage', () => {
  it.each<[string, string]>([
    ['Order 42 failed after 3 tries', 'Order # failed after # tries'],
    [
      'Order 0193b1c2-3d4e-7f00-8a9b-0c1d2e3f4a5b not found',
      'Order <id> not found', // a UUID is one id, not many numbers
    ],
    ['Ticket 5f3a9c0d2b7e missing at 0xdeadbeef', 'Ticket <id> missing at <id>'],
    ['Version 1.2.3 at 10:42', 'Version # at #'],
    [
      "Unexpected token 'this is a very long quoted string that keeps going on and on'",
      "Unexpected token 'this is a very long quoted str'",
    ],
    ['Call [phone removed] now', 'Call # now'],
    ['  many   spaces\nand lines ', 'many spaces and lines'],
  ])('%j -> %j', (input, expected) => {
    expect(normalizeIncidentMessage(input)).toBe(expected);
  });
});

describe('incidentFingerprint', () => {
  it('matches the same bug across builds whose hashes and line numbers moved', () => {
    expect(incidentFingerprint(crash(build1))).toBe(incidentFingerprint(crash(build2)));
    // Also after the hub's cleaning, which is what it really fingerprints.
    expect(incidentFingerprint(cleanClientErrorReport(crash(build1)))).toBe(
      incidentFingerprint(cleanClientErrorReport(crash(build2))),
    );
  });

  it('tells two different bugs apart', () => {
    expect(incidentFingerprint(crash(build1))).not.toBe(incidentFingerprint(crash(otherBug)));
    expect(incidentFingerprint(cleanClientErrorReport(crash(build1)))).not.toBe(
      incidentFingerprint(cleanClientErrorReport(crash(otherBug))),
    );
  });

  it.each<[string, Partial<SupportReportText>, boolean]>([
    ['another app', { app: 'KDS' }, false],
    ['another kind', { kind: 'ERROR' }, false],
    ['another message', { message: 'Network request failed' }, false],
    ['a different message with numbers', { message: 'Cannot read 7 of 9' }, false],
    ['another freeze length', { frozenMs: 99_000 }, true],
  ])('%s -> same incident: %s', (_name, change, same) => {
    const a = incidentFingerprint(crash(build1));
    const b = incidentFingerprint(crash(build1, change));
    expect(a === b).toBe(same);
  });

  it('ignores the numbers and ids inside a message', () => {
    const at = (message: string) =>
      incidentFingerprint({ app: 'ADMIN', kind: 'REJECTION', message });
    expect(at('Order 0193b1c2-3d4e-7f00-8a9b-0c1d2e3f4a5b failed (409)')).toBe(
      at('Order 0193b1c2-ffff-7f00-8a9b-0c1d2e3f4a5c failed (412)'),
    );
  });

  it('depends on nothing but the report: no device, time, version or count fields exist', () => {
    const base = crash(build1);
    const noisy = { ...base, appVersion: '9.9.9', occurredAt: 'x', count: 500, deviceId: 'd' };
    expect(incidentFingerprint(noisy)).toBe(incidentFingerprint(base));
    expect(incidentFingerprint(base)).toMatch(/^screen:[0-9a-f]{64}$/);
  });
});

describe('cleaning (privacy)', () => {
  const planted = {
    phone: '(831) 555-0188',
    email: 'dana.q@example.com',
    street: '42 Oak Street',
    card: '4111 1111 1111 1111',
  };
  const secrets = ['555-0188', '5550188', 'dana.q', 'example.com', '42 Oak', '4111'];

  it('removes a planted phone, email, street address and card from a message', () => {
    const text = cleanClientErrorText(
      `Save failed for ${planted.phone}, ${planted.email}, ${planted.street}, card ${planted.card}`,
    );
    for (const s of secrets) expect(text).not.toContain(s);
    expect(text).toContain('Save failed for');
  });

  it('removes them from a stack too, keeping the frames readable', () => {
    const stack = cleanClientErrorStack(
      [
        `Error: lookup ${planted.phone} ${planted.email}`,
        `    at Object.render (http://hub.local/pos/assets/index-BxY12abc.js?phone=${encodeURIComponent(planted.phone)}:12:4)`,
        `    at deliverTo ${planted.street}`,
        `    at OrderScreen (http://hub.local/pos/assets/OrderScreen-D4f5a1b2.js:88:12)`,
        `cardCheck@http://hub.local/pos/assets/x.js:1:2 ${planted.card}`,
        `    at ${planted.card}`,
      ].join('\n'),
    );
    for (const s of secrets) expect(stack).not.toContain(s);
    expect(stack).not.toContain('hub.local');
    // Numbers near the planted card may go too; the frames' names and files stay.
    expect(stack).toContain('    at Object.render (/pos/assets/index-');
    expect(stack).toContain('    at OrderScreen (/pos/assets/OrderScreen-');
  });

  it('keeps a Firefox frame as a frame', () => {
    expect(cleanClientErrorStack('render@http://hub.local/pos/assets/x.js:10:20')).toBe(
      'render@/pos/assets/x.js:10:20',
    );
  });

  it('cuts to the stored limits after cleaning', () => {
    expect(cleanClientErrorText('12345 '.repeat(100)).length).toBeLessThanOrEqual(500);
    expect(cleanClientErrorStack('    at f (/a.js:1:1)\n'.repeat(400)).length).toBeLessThanOrEqual(
      4000,
    );
  });
});

describe('incidentTitle and incidentSeverity', () => {
  it.each<[SupportReportText['app'], SupportReportText['kind'], number | undefined, string]>([
    ['POS', 'CRASH', undefined, 'The order screen crashed'],
    ['KDS', 'FREEZE', 12_000, 'The kitchen screen stopped responding for 12 seconds'],
    ['KDS', 'FREEZE', 1_200, 'The kitchen screen stopped responding for 1 second'],
    ['KDS', 'FREEZE', undefined, 'The kitchen screen stopped responding'],
    ['ADMIN', 'ERROR', undefined, 'An error on the back office'],
    ['DRIVER', 'REJECTION', undefined, 'An error on the driver page'],
  ])('%s %s %s -> %j', (app, kind, frozenMs, title) => {
    expect(incidentTitle({ app, kind, frozenMs })).toBe(title);
  });

  it.each<[SupportReportText['kind'], number | undefined, 'warning' | 'critical']>([
    ['CRASH', undefined, 'critical'],
    ['FREEZE', 30_000, 'critical'],
    ['FREEZE', 29_999, 'warning'],
    ['FREEZE', undefined, 'warning'],
    ['ERROR', undefined, 'warning'],
    ['REJECTION', undefined, 'warning'],
  ])('%s %s -> %s', (kind, frozenMs, severity) => {
    expect(incidentSeverity({ kind, frozenMs })).toBe(severity);
  });

  it('severity only rises', () => {
    expect(higherSeverity('critical', 'warning')).toBe('critical');
    expect(higherSeverity('warning', 'critical')).toBe('critical');
    expect(higherSeverity('warning', 'warning')).toBe('warning');
  });
});
