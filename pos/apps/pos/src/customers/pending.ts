import { CustomerWriteDetailsSchema } from '@cassidys/contracts';
import type { CustomerCommand } from '../api/customers';

/** Persist before sending. Partition by staff/device; never display another employee's draft. */
export function customerPendingKey(employeeId: string, deviceId: string): string {
  return `cassidys.customer.pending.${encodeURIComponent(deviceId)}.${encodeURIComponent(employeeId)}`;
}
export function readPending(key: string): CustomerCommand | undefined {
  // One storage entry per command: two open tabs must never overwrite each other's saves.
  const prefix = `${key}.`;
  const storedKey = Object.keys(localStorage)
    .filter((value) => value.startsWith(prefix))
    .sort()[0];
  if (!storedKey) return undefined;
  const text = localStorage.getItem(storedKey);
  if (!text) return undefined;
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== 'object') throw new Error('Invalid saved request');
  const entry = value as Record<string, unknown>;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    typeof entry['id'] !== 'string' ||
    !uuid.test(entry['id']) ||
    typeof entry['key'] !== 'string' ||
    !uuid.test(entry['key']) ||
    typeof entry['expectedVersion'] !== 'number' ||
    !Number.isSafeInteger(entry['expectedVersion']) ||
    entry['expectedVersion'] < 0
  )
    throw new Error('Invalid saved request');
  return {
    id: entry['id'],
    key: entry['key'],
    expectedVersion: entry['expectedVersion'],
    details: CustomerWriteDetailsSchema.parse(entry['details']),
  };
}
export function writePending(key: string, command: CustomerCommand): void {
  localStorage.setItem(`${key}.${command.key}`, JSON.stringify(command));
}
export function clearPending(key: string, commandKey: string): void {
  localStorage.removeItem(`${key}.${commandKey}`);
}
