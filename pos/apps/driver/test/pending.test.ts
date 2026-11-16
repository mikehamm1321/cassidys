import { beforeEach, expect, it } from 'vitest';
import {
  clearPending,
  clearQueue,
  clearStart,
  pendingPrefix,
  readPending,
  readQueue,
  readStart,
  savePending,
  saveStart,
  startPrefix,
  type SavedChange,
  type SavedStart,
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
it('keeps a saved start apart from run changes and restores only a START', () => {
  const run = pendingPrefix('device', 'driver'),
    starts = startPrefix('device', 'driver');
  const saved: SavedStart = {
    key: crypto.randomUUID(),
    command: {
      type: 'START',
      shiftId: '00000000-0000-4000-8000-0000000000aa',
      expectedVersion: 2,
      runId: '00000000-0000-4000-8000-0000000000bb',
      foodInHand: true,
    },
  };
  saveStart(starts, saved);
  expect(readPending(run)).toBeUndefined();
  expect(readStart(starts)).toEqual(saved);
  expect(readStart(startPrefix('device', 'other'))).toBeUndefined();
  clearStart(starts, saved.key);
  expect(localStorage.length).toBe(0);
  localStorage.setItem(
    `${starts}.${saved.key}`,
    JSON.stringify({ ...saved, command: { type: 'REPLAN' } }),
  );
  expect(() => readStart(starts)).toThrow('Invalid driver command');
  localStorage.setItem(
    `${starts}.${saved.key}`,
    JSON.stringify({ ...saved, command: { ...saved.command, customerName: 'Synthetic' } }),
  );
  expect(() => readStart(starts)).toThrow();
  expect(localStorage.length).toBe(1);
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
it('keeps saved changes in the order they were tapped, and a rewrite keeps its place', () => {
  const prefix = pendingPrefix('device', 'driver');
  const saved = [change(), change(), change()];
  for (const entry of saved) savePending(prefix, entry);
  expect(readQueue(prefix)).toEqual(saved);
  const [first, second, third] = saved;
  if (!first || !second || !third) throw new Error('Missing fixture');
  const moved = { key: second.key, command: { ...second.command, expectedVersion: 2 } };
  savePending(prefix, moved);
  expect(readQueue(prefix)).toEqual([first, moved, third]);
  clearPending(prefix, first.key);
  savePending(prefix, first);
  expect(readQueue(prefix)).toEqual([moved, third, first]);
  expect(readPending(prefix)).toEqual(moved);
});
it('reads a change saved before the queue had an order, and clears only one driver', () => {
  const prefix = pendingPrefix('device', 'driver'),
    other = pendingPrefix('device', 'other'),
    old = change(),
    later = change();
  localStorage.setItem(`${prefix}.${old.key}`, JSON.stringify(old));
  savePending(prefix, later);
  savePending(other, change());
  expect(readQueue(prefix)).toEqual([old, later]);
  expect(clearQueue(prefix)).toBe(2);
  expect(readQueue(prefix)).toEqual([]);
  expect(readQueue(other)).toHaveLength(1);
});
