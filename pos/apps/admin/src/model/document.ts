import { MenuDocumentSchema, type MenuDocument } from '@cassidys/contracts';

/** The smallest valid menu: one tax category, nothing else. Used when the hub has neither a draft nor a published menu. */
export function emptyDocument(locationId: string): MenuDocument {
  return MenuDocumentSchema.parse({
    schemaVersion: 1,
    locationId,
    currency: 'USD',
    status: 'placeholder',
    name: 'New menu',
    taxCategories: [{ id: 'prepared_food', name: 'Prepared food', rateBps: 0 }],
    categories: [],
    items: [],
    modifierGroups: [],
    modifiers: [],
  });
}

/** Size keys used by any item variant, in first-seen order. These are the topping price-grid columns. */
export function sizeKeysOf(doc: MenuDocument): string[] {
  const keys: string[] = [];
  for (const item of doc.items) {
    for (const v of item.variants) if (!keys.includes(v.sizeKey)) keys.push(v.sizeKey);
  }
  return keys;
}

/** "Garlic Knots" → `garlic_knots`; made unique against `taken` with a numeric suffix. */
export function slugId(name: string, taken: Iterable<string>): string {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .replace(/^[^a-z]+/, '')
      .slice(0, 60) || 'new';
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base}_${n}`;
    if (!used.has(candidate)) return candidate;
  }
}

export function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function nameOf(list: readonly { id: string; name: string }[], id: string): string {
  return list.find((e) => e.id === id)?.name ?? id;
}
