import { describe, expect, it } from 'vitest';
import { PACKAGE_NAME } from '../src/index';

describe('@cassidys/payments', () => {
  it('exports its package name', () => {
    expect(PACKAGE_NAME).toBe('@cassidys/payments');
  });
});
