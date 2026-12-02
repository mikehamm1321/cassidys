import { beforeEach, expect, it } from 'vitest';
import {
  clearPending,
  customerPendingKey,
  readPending,
  writePending,
} from '../src/customers/pending';
import type { CustomerCommand } from '../src/api/customers';

const command = (last: string): CustomerCommand => ({
  id: `019a4b2c-0000-7000-8000-00000000010${last}`,
  key: `019a4b2c-0000-7000-8000-00000000020${last}`,
  expectedVersion: 0,
  details: { name: 'Synthetic', phones: [], addresses: [], flags: [], notes: '' },
});
beforeEach(() => {
  localStorage.clear();
});
it('keeps simultaneous tab commands separate and clears only the acknowledged request', () => {
  const key = customerPendingKey('staff', 'device'),
    first = command('1'),
    second = command('2');
  writePending(key, first);
  writePending(key, second);
  expect(readPending(key)).toEqual(first);
  clearPending(key, first.key);
  expect(readPending(key)).toEqual(second);
  expect(readPending(customerPendingKey('other', 'device'))).toBeUndefined();
});
it('fails closed on an unreadable saved request rather than letting staff overwrite it', () => {
  const key = customerPendingKey('staff', 'device');
  localStorage.setItem(`${key}.${command('1').key}`, '{broken');
  expect(() => readPending(key)).toThrow();
  expect(localStorage.length).toBe(1);
});
