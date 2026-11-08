import { KitchenActionSchema, type KitchenAction } from '@cassidys/contracts';
export interface Pending {
  key: string;
  station: string;
  number: number;
  command: KitchenAction;
}
const storageKey = (employee: string) => `cassidys.kds.pending.${employee}`;
export function readPending(employee: string): Pending | null {
  const raw = localStorage.getItem(storageKey(employee));
  if (!raw) return null;
  const value = JSON.parse(raw) as Partial<Pending>;
  if (
    typeof value.key !== 'string' ||
    typeof value.station !== 'string' ||
    typeof value.number !== 'number'
  )
    throw new Error(
      'Pending kitchen action is unreadable. Ask a manager before using this display.',
    );
  return {
    key: value.key,
    station: value.station,
    number: value.number,
    command: KitchenActionSchema.parse(value.command),
  };
}
export function savePending(employee: string, value: Pending | null): void {
  if (value) localStorage.setItem(storageKey(employee), JSON.stringify(value));
  else localStorage.removeItem(storageKey(employee));
}
