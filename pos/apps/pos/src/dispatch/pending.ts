import { DispatchCommandSchema } from '@cassidys/contracts';
import type { SavedDispatchCommand } from '../api/dispatch';
export function dispatchPendingKey(employeeId: string, deviceId: string) {
  return `cassidys.dispatch.pending.${encodeURIComponent(deviceId)}.${encodeURIComponent(employeeId)}`;
}
export function readDispatchPending(prefix: string): SavedDispatchCommand | undefined {
  const key = Object.keys(localStorage)
    .filter((entry) => entry.startsWith(`${prefix}.`))
    .sort()[0];
  if (!key) return undefined;
  const value: unknown = JSON.parse(localStorage.getItem(key) ?? 'null');
  if (!value || typeof value !== 'object') throw new Error('Invalid saved dispatch command');
  const entry = value as Record<string, unknown>;
  if (
    typeof entry['key'] !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(entry['key']) ||
    key !== `${prefix}.${entry['key']}`
  )
    throw new Error('Invalid saved dispatch key');
  return { key: entry['key'], command: DispatchCommandSchema.parse(entry['command']) };
}
export function writeDispatchPending(prefix: string, saved: SavedDispatchCommand) {
  localStorage.setItem(`${prefix}.${saved.key}`, JSON.stringify(saved));
}
export function clearDispatchPending(prefix: string, key: string) {
  localStorage.removeItem(`${prefix}.${key}`);
}
