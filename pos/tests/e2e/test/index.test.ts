import { describe, expect, it } from 'vitest';
import { PACKAGE_NAME } from '../src/index';

describe('@cassidys/test-e2e', () => {
  it('exports its package name', () => {
    expect(PACKAGE_NAME).toBe('@cassidys/test-e2e');
  });
});
