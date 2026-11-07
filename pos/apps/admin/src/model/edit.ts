import type { Option } from '../components/fields';

/** Small immutable list helpers so every section edits the document the same way. */

export function replaceAt<T>(list: readonly T[], index: number, next: T): T[] {
  return list.map((entry, i) => (i === index ? next : entry));
}

export function removeAt<T>(list: readonly T[], index: number): T[] {
  return list.filter((_entry, i) => i !== index);
}

/**
 * Set an optional property, deleting it when the value is `undefined` (the
 * schema types use `exactOptionalPropertyTypes`, so `{ description: undefined }`
 * is not a valid document).
 */
export function setOpt<T extends object, K extends keyof T>(
  obj: T,
  key: K,
  value: T[K] | undefined,
): T {
  const entries = Object.entries(obj).filter(([k]) => k !== key);
  if (value !== undefined) entries.push([key as string, value]);
  return Object.fromEntries(entries) as T;
}

export function toOptions(list: readonly { id: string; name: string }[]): Option[] {
  return list.map((e) => ({ value: e.id, label: e.name === '' ? e.id : e.name }));
}

export function enumOptions(values: readonly string[], label: (v: string) => string): Option[] {
  return values.map((v) => ({ value: v, label: label(v) }));
}

/** Empty list ⇄ "not set" for optional array fields where omitted means "all". */
export function listOrUndefined<T>(list: T[]): T[] | undefined {
  return list.length === 0 ? undefined : list;
}

export function matches(query: string, ...texts: (string | undefined)[]): boolean {
  const q = query.trim().toLowerCase();
  if (q === '') return true;
  return texts.some((t) => t?.toLowerCase().includes(q) ?? false);
}
