import { DispatchCommandSchema, type DispatchCommand } from '@cassidys/contracts';
export type DriverCommand = Extract<
  DispatchCommand,
  { type: 'DELIVER' | 'RETURN' | 'REPORT_FAILURE' }
>;
export interface SavedChange {
  key: string;
  command: DriverCommand;
}
export const pendingPrefix = (deviceId: string, employeeId: string) =>
  `cassidys.driver.pending.${encodeURIComponent(deviceId)}.${encodeURIComponent(employeeId)}`;
export function readPending(prefix: string): SavedChange | undefined {
  const entry = Object.keys(localStorage)
    .filter((key) => key.startsWith(`${prefix}.`))
    .sort()[0];
  if (!entry) return undefined;
  const value: unknown = JSON.parse(localStorage.getItem(entry) ?? 'null');
  if (!value || typeof value !== 'object') throw new Error('Invalid saved request');
  const record = value as Record<string, unknown>;
  if (
    typeof record['key'] !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(record['key']) ||
    entry !== `${prefix}.${record['key']}`
  )
    throw new Error('Invalid saved key');
  const command = DispatchCommandSchema.parse(record['command']);
  if (command.type !== 'DELIVER' && command.type !== 'RETURN' && command.type !== 'REPORT_FAILURE')
    throw new Error('Invalid driver command');
  return { key: record['key'], command };
}
export function savePending(prefix: string, saved: SavedChange) {
  localStorage.setItem(`${prefix}.${saved.key}`, JSON.stringify(saved));
}
export function clearPending(prefix: string, key: string) {
  localStorage.removeItem(`${prefix}.${key}`);
}
