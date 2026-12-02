import { CashCommandSchema, type CashCommand } from '@cassidys/contracts';
export interface SavedCashAction {
  key: string;
  command: CashCommand;
}
export interface CashScope {
  locationId: string;
  deviceId: string;
  employeeId: string;
}
export const cashPendingPrefix = (scope: CashScope) =>
  `cassidys.cash.${encodeURIComponent(scope.locationId)}.${encodeURIComponent(scope.deviceId)}.${encodeURIComponent(scope.employeeId)}.`;
export function readCashPending(
  storage: Storage,
  prefix: string,
  excludingKey?: string,
): SavedCashAction | undefined {
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(prefix) && key !== `${prefix}${excludingKey ?? ''}`) keys.push(key);
  }
  const entry = keys.sort()[0];
  if (!entry) return undefined;
  const value: unknown = JSON.parse(storage.getItem(entry) ?? 'null');
  if (!value || typeof value !== 'object') throw new Error('Invalid saved cash action');
  const record = value as Record<string, unknown>;
  if (
    typeof record['key'] !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(record['key']) ||
    entry !== `${prefix}${record['key']}`
  )
    throw new Error('Invalid saved cash key');
  return { key: record['key'], command: CashCommandSchema.parse(record['command']) };
}
