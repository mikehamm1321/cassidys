import { beforeEach, expect, it } from 'vitest';
import {
  clearPending,
  pendingPrefix,
  readPending,
  savePending,
  type SavedChange,
} from '../src/pending';
beforeEach(() => {
  localStorage.clear();
});
const change = (): SavedChange => ({
  key: crypto.randomUUID(),
  command: { type: 'RETURN', runId: '00000000-0000-4000-8000-000000000001', expectedVersion: 3 },
});
it('keeps concurrent changes separate by key and employee/device and clears only the acknowledged key', () => {
  const prefix = pendingPrefix('device', 'driver'),
    a = change(),
    b = change();
  savePending(prefix, a);
  savePending(prefix, b);
  expect(readPending(pendingPrefix('device', 'other'))).toBeUndefined();
  expect(readPending(pendingPrefix('other', 'driver'))).toBeUndefined();
  clearPending(prefix, a.key);
  expect(readPending(prefix)).toEqual(b);
});
it('retains corrupt or foreign-shaped requests instead of silently sending or deleting them', () => {
  const prefix = pendingPrefix('device', 'driver'),
    saved = change();
  localStorage.setItem(
    `${prefix}.${saved.key}`,
    JSON.stringify({
      ...saved,
      command: { type: 'RETURN', runId: saved.command.runId, expectedVersion: 3, cashCents: 100 },
    }),
  );
  expect(() => readPending(prefix)).toThrow();
  expect(localStorage.length).toBe(1);
  localStorage.setItem(
    `${prefix}.${saved.key}`,
    JSON.stringify({ ...saved, key: crypto.randomUUID() }),
  );
  expect(() => readPending(prefix)).toThrow();
});
it('never restores a manager resolution as a driver command', () => {
  const prefix = pendingPrefix('device', 'driver'),
    saved = change();
  localStorage.setItem(
    `${prefix}.${saved.key}`,
    JSON.stringify({
      ...saved,
      command: {
        type: 'RESOLVE_CANCEL',
        runId: saved.command.runId,
        expectedVersion: 2,
        orderId: '00000000-0000-4000-8000-000000000002',
        expectedRevision: 3,
        reason: 'Cancel',
      },
    }),
  );
  expect(() => readPending(prefix)).toThrow('Invalid driver command');
  expect(localStorage.length).toBe(1);
});
