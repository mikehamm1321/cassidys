import {
  DispatchCommandSchema,
  DispatchPlanCommandSchema,
  type DispatchCommand,
  type DispatchPlanCommand,
} from '@cassidys/contracts';
export type DriverCommand = Extract<
  DispatchCommand,
  { type: 'DELIVER' | 'RETURN' | 'REPORT_FAILURE' }
>;
export interface SavedChange {
  key: string;
  command: DriverCommand;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const pendingPrefix = (deviceId: string, employeeId: string) =>
  `cassidys.driver.pending.${encodeURIComponent(deviceId)}.${encodeURIComponent(employeeId)}`;
/**
 * Every change this driver saved on this phone, oldest first. Each record holds ids, versions
 * and a failure reason only (never a name, phone or address) plus `seq`, its place in line, so
 * changes are sent in the order they were tapped. A record from before `seq` sorts first.
 * One unreadable record throws: the whole queue is kept for recovery rather than half-sent.
 */
export function readQueue(prefix: string): SavedChange[] {
  const entries = Object.keys(localStorage).filter((key) => key.startsWith(`${prefix}.`));
  const queue = entries.map((entry) => {
    const value: unknown = JSON.parse(localStorage.getItem(entry) ?? 'null');
    if (!value || typeof value !== 'object') throw new Error('Invalid saved request');
    const record = value as Record<string, unknown>;
    if (
      typeof record['key'] !== 'string' ||
      !UUID.test(record['key']) ||
      entry !== `${prefix}.${record['key']}`
    )
      throw new Error('Invalid saved key');
    const seq = record['seq'] ?? 0;
    if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0)
      throw new Error('Invalid saved order');
    const command = DispatchCommandSchema.parse(record['command']);
    if (
      command.type !== 'DELIVER' &&
      command.type !== 'RETURN' &&
      command.type !== 'REPORT_FAILURE'
    )
      throw new Error('Invalid driver command');
    return { seq, saved: { key: record['key'], command } };
  });
  return queue
    .sort((a, b) => a.seq - b.seq || a.saved.key.localeCompare(b.saved.key))
    .map((entry) => entry.saved);
}
const seqOf = (prefix: string, key: string) => {
  const value: unknown = JSON.parse(localStorage.getItem(`${prefix}.${key}`) ?? 'null');
  const seq = value && typeof value === 'object' ? (value as Record<string, unknown>)['seq'] : 0;
  return typeof seq === 'number' ? seq : 0;
};
/** The oldest saved change, the next one to send. */
export function readPending(prefix: string): SavedChange | undefined {
  return readQueue(prefix)[0];
}
/** Adds a change at the end of the line; saving one already in line keeps its place. */
export function savePending(prefix: string, saved: SavedChange) {
  const storageKey = `${prefix}.${saved.key}`;
  const seq =
    localStorage.getItem(storageKey) === null
      ? Object.keys(localStorage)
          .filter((key) => key.startsWith(`${prefix}.`))
          .reduce((top, key) => Math.max(top, seqOf(prefix, key.slice(prefix.length + 1))), 0) + 1
      : seqOf(prefix, saved.key);
  localStorage.setItem(storageKey, JSON.stringify({ ...saved, seq }));
}
export function clearPending(prefix: string, key: string) {
  localStorage.removeItem(`${prefix}.${key}`);
}
/** Removes every saved change under this driver and phone; returns how many there were. */
export function clearQueue(prefix: string) {
  const entries = Object.keys(localStorage).filter((key) => key.startsWith(`${prefix}.`));
  for (const entry of entries) localStorage.removeItem(entry);
  return entries.length;
}

/**
 * The one plan command a driver sends. It is kept apart from the run commands above so an
 * older screen reading the run prefix never meets it, and it holds ids and a yes/no only:
 * never a name, phone or address.
 */
export type StartCommand = Extract<DispatchPlanCommand, { type: 'START' }>;
export interface SavedStart {
  key: string;
  command: StartCommand;
}
export const startPrefix = (deviceId: string, employeeId: string) =>
  `cassidys.driver.start.${encodeURIComponent(deviceId)}.${encodeURIComponent(employeeId)}`;
export function readStart(prefix: string): SavedStart | undefined {
  const entry = Object.keys(localStorage)
    .filter((key) => key.startsWith(`${prefix}.`))
    .sort()[0];
  if (!entry) return undefined;
  const value: unknown = JSON.parse(localStorage.getItem(entry) ?? 'null');
  if (!value || typeof value !== 'object') throw new Error('Invalid saved start');
  const record = value as Record<string, unknown>;
  if (
    typeof record['key'] !== 'string' ||
    !UUID.test(record['key']) ||
    entry !== `${prefix}.${record['key']}`
  )
    throw new Error('Invalid saved key');
  const command = DispatchPlanCommandSchema.parse(record['command']);
  if (command.type !== 'START') throw new Error('Invalid driver command');
  return { key: record['key'], command };
}
export function saveStart(prefix: string, saved: SavedStart) {
  localStorage.setItem(`${prefix}.${saved.key}`, JSON.stringify(saved));
}
export function clearStart(prefix: string, key: string) {
  localStorage.removeItem(`${prefix}.${key}`);
}
