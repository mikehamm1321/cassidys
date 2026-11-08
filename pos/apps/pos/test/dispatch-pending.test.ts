import { beforeEach, expect, it } from 'vitest';
import {
  dispatchPendingKey,
  readDispatchPending,
  writeDispatchPending,
  clearDispatchPending,
} from '../src/dispatch/pending';
const saved = (suffix: string) => ({
  key: `11111111-1111-4111-8111-11111111111${suffix}`,
  command: {
    type: 'RETURN' as const,
    runId: '22222222-2222-4222-8222-222222222222',
    expectedVersion: 3,
  },
});
beforeEach(() => {
  localStorage.clear();
});
it('separates staff, devices and concurrent commands and clears only the acknowledged key', () => {
  const prefix = dispatchPendingKey('staff', 'device');
  writeDispatchPending(prefix, saved('1'));
  writeDispatchPending(prefix, saved('2'));
  expect(readDispatchPending(prefix)).toEqual(saved('1'));
  clearDispatchPending(prefix, saved('1').key);
  expect(readDispatchPending(prefix)).toEqual(saved('2'));
  expect(readDispatchPending(dispatchPendingKey('other', 'device'))).toBeUndefined();
  expect(readDispatchPending(dispatchPendingKey('staff', 'other'))).toBeUndefined();
});
it('retains corrupt or mismatched commands and refuses to replace them', () => {
  const prefix = dispatchPendingKey('staff', 'device');
  localStorage.setItem(`${prefix}.${saved('1').key}`, JSON.stringify({ ...saved('2') }));
  expect(() => readDispatchPending(prefix)).toThrow();
  expect(localStorage.length).toBe(1);
});
