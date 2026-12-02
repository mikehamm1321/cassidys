import type { MenuDocument } from '@cassidys/contracts';
import { bpsToPercent, dollars } from './money';
import { COLLECTION_NOUNS, enumLabel, fieldLabel } from './labels';
import { sectionOf, type EditorSection } from './issues';

/**
 * A readable list of what the draft changes versus the published menu.
 *
 * Both documents are walked together: arrays whose entries carry an `id` are
 * matched by id (so a reordered list is not "everything changed"), objects by
 * key, and anything else compared as a whole. Each leaf difference becomes one
 * line such as "Pepperoni large price $2.00 → $2.25"; anything without a
 * friendly name falls back to its dotted path.
 */
export interface MenuChange {
  kind: 'added' | 'removed' | 'changed';
  section: EditorSection;
  /** Dotted path into the document (ids in place of indexes for named rows). */
  path: string;
  text: string;
}

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasId(value: unknown): value is Dict & { id: string } {
  return isDict(value) && typeof value['id'] === 'string';
}

function isIdArray(value: unknown): value is (Dict & { id: string })[] {
  return Array.isArray(value) && value.length > 0 && value.every(hasId);
}

function same(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

function displayName(entity: Dict): string {
  for (const key of ['name', 'code', 'id']) {
    const v = entity[key];
    if (typeof v === 'string' && v !== '') return v;
  }
  return '?';
}

interface Context {
  names: Map<string, string>;
}

/** Every id → name in a document, for showing "Pizza" instead of `pizza` in id lists. */
function collectNames(doc: MenuDocument | undefined, into: Map<string, string>): void {
  if (doc === undefined) return;
  const lists: readonly { id: string; name: string }[][] = [
    doc.taxCategories,
    doc.categories,
    doc.items,
    doc.modifierGroups,
    doc.modifiers,
    doc.combos,
    doc.priceRules,
    doc.delivery.zones,
    doc.delivery.noDeliveryAreas ?? [],
  ];
  for (const list of lists) for (const e of list) if (!into.has(e.id)) into.set(e.id, e.name);
  for (const c of doc.coupons) if (!into.has(c.id)) into.set(c.id, c.code);
}

function formatValue(key: string, parentKey: string, value: unknown, ctx: Context): string {
  // A size without the flag is in stock (Q-80): "yes → no", not "(none) → no".
  if (value === undefined && key === 'available') return 'yes';
  if (value === null || value === undefined) return '(none)';
  if (typeof value === 'boolean') return value ? 'yes' : 'no';
  if (typeof value === 'number') {
    if (key.endsWith('Cents') || parentKey === 'pricesBySize') return dollars(value);
    if (key.endsWith('Bps')) return bpsToPercent(value);
    return String(value);
  }
  if (typeof value === 'string') {
    if (key.endsWith('Id') || parentKey.endsWith('Ids')) return ctx.names.get(value) ?? value;
    return enumLabel(value);
  }
  if (Array.isArray(value)) {
    if (value.length === 0) return '(none)';
    return value.map((v) => formatValue(key, key, v, ctx)).join(', ');
  }
  if (isDict(value)) {
    if (hasId(value)) return displayName(value);
    return Object.entries(value)
      .map(([k, v]) => `${fieldLabel(k)} ${formatValue(k, key, v, ctx)}`)
      .join(', ');
  }
  return JSON.stringify(value);
}

function leafLabel(fieldPath: string[]): string {
  if (fieldPath[0] === 'pricesBySize' && fieldPath.length === 2) return `${fieldPath[1]} price`;
  return fieldPath.map(fieldLabel).join(' ');
}

interface Frame {
  /** Human labels of the named rows we are inside, e.g. ["Build Your Own Pizza", 'Large 14"']. */
  labels: string[];
  /** Field keys since the last named row. */
  field: string[];
  /** Dotted path with ids. */
  path: string[];
}

function pushLeaf(out: MenuChange[], frame: Frame, before: unknown, after: unknown, ctx: Context) {
  const key = frame.field.at(-1) ?? frame.path.at(-1) ?? '';
  const parentKey = frame.field.at(-2) ?? '';
  const subject = frame.labels.join(' › ');
  const field = leafLabel(frame.field);
  const head = subject === '' ? field : field === '' ? subject : `${subject} ${field}`;
  const text = `${head} ${formatValue(key, parentKey, before, ctx)} → ${formatValue(key, parentKey, after, ctx)}`;
  out.push({
    kind: 'changed',
    section: sectionOf(frame.path.join('.')),
    path: frame.path.join('.'),
    text,
  });
}

/** A list of named rows (or nothing/empty, which counts as an empty list); `undefined` for anything else. */
function asIdList(value: unknown): (Dict & { id: string })[] | undefined {
  if (value === undefined) return [];
  if (isIdArray(value)) return value;
  if (Array.isArray(value) && value.length === 0) return [];
  return undefined;
}

function walk(a: unknown, b: unknown, frame: Frame, out: MenuChange[], ctx: Context): void {
  if (same(a, b)) return;
  const listA = asIdList(a);
  const listB = asIdList(b);
  if (listA !== undefined && listB !== undefined && (isIdArray(a) || isIdArray(b))) {
    const collectionKey = frame.field.at(-1) ?? frame.path.at(-1) ?? '';
    const noun = COLLECTION_NOUNS[collectionKey] ?? fieldLabel(collectionKey);
    const byIdB = new Map(listB.map((e) => [e.id, e]));
    const byIdA = new Map(listA.map((e) => [e.id, e]));
    const prefix = frame.labels.length === 0 ? '' : `${frame.labels.join(' › ')}: `;
    for (const entity of listA) {
      if (!byIdB.has(entity.id)) {
        const path = [...frame.path, entity.id].join('.');
        out.push({
          kind: 'removed',
          section: sectionOf(path),
          path,
          text: `${prefix}Removed ${noun} ${displayName(entity)}`,
        });
      }
    }
    for (const entity of listB) {
      const previous = byIdA.get(entity.id);
      const path = [...frame.path, entity.id];
      if (previous === undefined) {
        out.push({
          kind: 'added',
          section: sectionOf(path.join('.')),
          path: path.join('.'),
          text: `${prefix}Added ${noun} ${displayName(entity)}`,
        });
        continue;
      }
      walk(
        previous,
        entity,
        { labels: [...frame.labels, displayName(entity)], field: [], path },
        out,
        ctx,
      );
    }
    return;
  }
  if (isDict(a) && isDict(b)) {
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const key of keys) {
      if (key === 'id') continue;
      walk(
        a[key],
        b[key],
        { labels: frame.labels, field: [...frame.field, key], path: [...frame.path, key] },
        out,
        ctx,
      );
    }
    return;
  }
  pushLeaf(out, frame, a, b, ctx);
}

const SECTION_ORDER: EditorSection[] = [
  'details',
  'taxCategories',
  'categories',
  'items',
  'modifierGroups',
  'modifiers',
  'combos',
  'coupons',
  'priceRules',
  'policies',
  'hours',
  'delivery',
];

/** Changes from `published` (undefined = nothing published yet) to `draft`, grouped in editor-section order. */
export function diffMenus(published: MenuDocument | undefined, draft: MenuDocument): MenuChange[] {
  const ctx: Context = { names: new Map() };
  collectNames(draft, ctx.names);
  collectNames(published, ctx.names);
  const out: MenuChange[] = [];
  const base: Dict = published ?? {};
  const next: Dict = draft;
  const keys = new Set([...Object.keys(base), ...Object.keys(next)]);
  for (const key of keys) {
    if (key === 'schemaVersion' || key === 'currency') continue;
    walk(base[key], next[key], { labels: [], field: [key], path: [key] }, out, ctx);
  }
  return out.sort((x, y) => SECTION_ORDER.indexOf(x.section) - SECTION_ORDER.indexOf(y.section));
}
