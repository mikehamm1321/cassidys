import { describe, expect, it } from 'vitest';
import { ClientErrorReportSchema } from '@cassidys/contracts';
import {
  buildReport,
  clip,
  describe as describeValue,
  firstFrame,
  groupKey,
  isExtensionStack,
  scrubText,
  scrubUrl,
} from '../src/support/report';
import { buildVersion } from '../src/support/hubSend';

describe('scrubUrl / scrubText', () => {
  it('keeps only the script file name and line:column', () => {
    expect(scrubUrl('https://hub.local:4000/pos/assets/index-B1x2Yz9a.js?v=3:12:34')).toBe(
      'index-B1x2Yz9a.js:12:34',
    );
    expect(scrubUrl('http://localhost:5173/src/order/Order.tsx?t=1700000000:5:9')).toBe(
      'Order.tsx:5:9',
    );
  });

  it('turns a screen address (maybe an id) into <page>, query and all', () => {
    const planted = 'http://hub/pos/orders/8f14e45f?phone=8315550100';
    const line = `    at loadOrder (${planted}:10:2)\n    at x@${planted}`;
    const out = scrubText(line);
    expect(out).not.toContain('8f14e45f');
    expect(out).not.toContain('8315550100');
    expect(out).not.toContain('orders');
    expect(out).not.toContain('http');
    expect(out).toBe('    at loadOrder (<page>)\n    at x@<page>');
  });

  it('replaces a known secret anywhere in the text', () => {
    expect(scrubText('token tok_abcdefghij leaked', ['tok_abcdefghij'])).toBe(
      'token [token] leaked',
    );
  });
});

describe('report helpers', () => {
  it('clip never leaves half a surrogate pair', () => {
    expect(clip('ab\u{1F355}', 3)).toBe('ab');
    expect(clip('abc', 5)).toBe('abc');
  });

  it('recognises extension stacks', () => {
    expect(isExtensionStack('at x (chrome-extension://abc/content.js:1:1)')).toBe(true);
    expect(isExtensionStack('x@moz-extension://abc/content.js:1:1')).toBe(true);
    expect(isExtensionStack('at x (https://hub/pos/assets/index.js:1:1)')).toBe(false);
  });

  it('firstFrame skips the header line (Chrome and Firefox shapes)', () => {
    expect(firstFrame('TypeError: x\n    at a (index.js:1:2)\n    at b')).toBe(
      'at a (index.js:1:2)',
    );
    expect(firstFrame('a@index.js:1:2\nb@index.js:3:4')).toBe('a@index.js:1:2');
    expect(firstFrame(undefined)).toBe('');
  });

  it('groups by kind, message and first frame only', () => {
    const a = groupKey({ kind: 'ERROR', message: 'm', stack: 'E\n at a (f.js:1:1)\n at b' });
    const b = groupKey({ kind: 'ERROR', message: 'm', stack: 'E\n at a (f.js:1:1)\n at c' });
    const c = groupKey({ kind: 'REJECTION', message: 'm', stack: 'E\n at a (f.js:1:1)' });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('describes objects by their kind only, never their contents', () => {
    const order = { customer: 'Pat', phone: '8315550100' };
    expect(describeValue(order).message).toBe('Non-error value (Object)');
    expect(describeValue(new TypeError('bad')).message).toBe('TypeError: bad');
    expect(describeValue('plain').message).toBe('plain');
    expect(describeValue(undefined).message).toBe('undefined');
    expect(describeValue(42).message).toBe('Non-error value (number)');
  });

  it('builds a contract-valid report with cut message and stacks and a checked screen', () => {
    const r = buildReport({
      app: 'POS',
      appVersion: '0.0.1',
      kind: 'CRASH',
      message: 'x'.repeat(2_000),
      stack: 's'.repeat(10_000),
      componentStack: 'c'.repeat(10_000),
      screen: 'Not A Screen/1',
      occurredAtMs: Date.UTC(2026, 10, 16, 18, 0, 0),
    });
    expect(ClientErrorReportSchema.parse(r)).toEqual(r);
    expect(r.message).toHaveLength(500);
    expect(r.stack).toHaveLength(4_000);
    expect(r.componentStack).toHaveLength(4_000);
    expect(r.screen).toBeUndefined();
    expect(r.occurredAt).toBe('2026-11-16T18:00:00.000Z');
  });
});

describe('buildVersion', () => {
  it('adds the entry script hash in a build, the package version alone in development', () => {
    expect(buildVersion('0.0.1', 'https://hub/pos/assets/index-B1x2Yz9a.js')).toBe(
      '0.0.1+B1x2Yz9a',
    );
    expect(buildVersion('0.0.1', 'http://localhost:5173/src/support.ts')).toBe('0.0.1');
    expect(buildVersion('', 'not a url')).toBe('unknown');
  });
});
