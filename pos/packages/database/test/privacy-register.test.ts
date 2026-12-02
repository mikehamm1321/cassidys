import { describe, expect, it } from 'vitest';
import { parsePrivacyRegister } from '../src/customers/privacy';

const L = '0195a3b2-0000-7000-8000-000000000001';
const C1 = '0195a3b2-0000-7000-8000-0000000000c1';
const C2 = '0195a3b2-0000-7000-8000-0000000000c2';

describe('privacy register file (M10-T08, ADR-0013)', () => {
  it('reads one erasure per line, grouped by location, Windows or Unix line ends', () => {
    const text = [
      JSON.stringify({ locationId: L, customerId: C1, erasedAt: '2026-11-09T20:00:00.000Z' }),
      JSON.stringify({ locationId: L, customerId: C2, erasedAt: '2026-11-09T21:00:00.000Z' }),
      '',
    ].join('\r\n');
    const { byLocation, skipped } = parsePrivacyRegister(text);
    expect(byLocation.get(L)).toEqual([
      { customerId: C1, reason: 'CUSTOMER_REQUEST', erasedAt: '2026-11-09T20:00:00.000Z' },
      { customerId: C2, reason: 'CUSTOMER_REQUEST', erasedAt: '2026-11-09T21:00:00.000Z' },
    ]);
    expect(skipped).toBe(0);
  });

  it('skips and counts lines that are not an erasure, never guessing an id', () => {
    const text = [
      'not json',
      JSON.stringify({ locationId: L, customerId: "x' OR 1=1" }),
      JSON.stringify({ locationId: L }),
      JSON.stringify({ locationId: L, customerId: C1, reason: 'OWNER_DECISION' }),
    ].join('\n');
    const { byLocation, skipped } = parsePrivacyRegister(text);
    expect(byLocation.get(L)).toEqual([{ customerId: C1, reason: 'OWNER_DECISION' }]);
    expect(skipped).toBe(3);
  });
});
