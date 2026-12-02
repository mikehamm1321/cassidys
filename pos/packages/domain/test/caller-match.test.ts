import { describe, expect, it } from 'vitest';
import { callerNameMatches } from '../src/index';

describe('AI caller name against a customer on file (M7-T06)', () => {
  it('matches the first name the caller gave to any word of the customer name', () => {
    expect(callerNameMatches('Dana', 'Dana Smith')).toBe(true);
    expect(callerNameMatches('dana s', 'Dana Smith')).toBe(true);
    expect(callerNameMatches('Smith', 'Dana Smith')).toBe(true);
    expect(callerNameMatches('José', 'Jose Ortega')).toBe(true);
    expect(callerNameMatches("O'Brien", 'Pat OBrien')).toBe(true);
  });

  it('never matches another name, a missing name or a single letter', () => {
    expect(callerNameMatches('Robert', 'Dana Smith')).toBe(false);
    expect(callerNameMatches('Dan', 'Dana Smith')).toBe(false);
    expect(callerNameMatches(undefined, 'Dana Smith')).toBe(false);
    expect(callerNameMatches('', 'Dana Smith')).toBe(false);
    expect(callerNameMatches('D', 'D Smith')).toBe(false);
  });
});
