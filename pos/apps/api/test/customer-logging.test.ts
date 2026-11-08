import { describe, expect, it } from 'vitest';
import { safeRequestLog } from '../src/logging';
describe('customer request logging', () => {
  it('drops query strings, headers and bodies from request log serialization', () => {
    const request = {
      method: 'GET',
      url: '/v1/customers/search?phone=%2B18315550100',
      body: { name: 'Private' },
      headers: { authorization: 'private' },
    };
    expect(safeRequestLog(request)).toEqual({ method: 'GET', url: '/v1/customers/search' });
  });
});
