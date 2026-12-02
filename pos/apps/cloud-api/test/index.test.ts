import { describe, expect, it } from 'vitest';
import { PACKAGE_NAME } from '../src/index';

describe('@cassidys/app-cloud-api', () => {
  it('exports its package name', () => {
    expect(PACKAGE_NAME).toBe('@cassidys/app-cloud-api');
  });
});
