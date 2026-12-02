import { DriverShiftCommandSchema } from '@cassidys/contracts';
import type { SavedDriverCommand } from '../api/driver-shifts';

export function driverPendingKey(employeeId: string, deviceId: string): string {
  return `cassidys.driver.pending.${encodeURIComponent(deviceId)}.${encodeURIComponent(employeeId)}`;
}
export function readDriverPending(prefix: string): SavedDriverCommand | undefined {
  const key = Object.keys(localStorage)
    .filter((entry) => entry.startsWith(`${prefix}.`))
    .sort()[0];
  if (!key) return undefined;
  const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
  if (!value || typeof value !== 'object') throw new Error('Invalid saved shift command');
  const entry = value as Record<string, unknown>;
  if (
    typeof entry['key'] !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry['key']) ||
    key !== `${prefix}.${entry['key']}`
  )
    throw new Error('Invalid saved shift key');
  return { key: entry['key'], command: DriverShiftCommandSchema.parse(entry['command']) };
}
export function writeDriverPending(prefix: string, saved: SavedDriverCommand): void {
  localStorage.setItem(`${prefix}.${saved.key}`, JSON.stringify(saved));
}
export function clearDriverPending(prefix: string, key: string): void {
  localStorage.removeItem(`${prefix}.${key}`);
}
