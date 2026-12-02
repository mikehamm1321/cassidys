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

function slugBase(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .replace(/^[^a-z]+/, '')
      .slice(0, 58)
      .replace(/_+$/, '') || 'new'
  );
}

const SUFFIX_CHARS = 'abcdefghijklmnopqrstuvwxyz0123456789';

/** Four random lowercase letters or digits, for `freshId`. */
export function randomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return [...bytes].map((b) => SUFFIX_CHARS[b % SUFFIX_CHARS.length]).join('');
}

/**
 * An id for a new item or size that never repeats one used before (audit A9-02: kitchen
 * recipe amounts and the ProfitPlus export are keyed by id, so a reused id hands one food
 * another's recipe). The plain slug when it is free, else the slug plus a short random
 * suffix (`new_item_k3x9`). `plainAllowed: false` always adds the suffix, for a slug every
 * earlier "Add" produced, which older menu versions (not loaded here) may hold.
 */
export function freshId(
  name: string,
  taken: Iterable<string>,
  options: { plainAllowed?: boolean; random?: () => string } = {},
): string {
  const { plainAllowed = true, random = randomSuffix } = options;
  const base = slugBase(name);
  const used = new Set(taken);
  if (plainAllowed && !used.has(base)) return base;
  for (;;) {
    const candidate = `${base}_${random()}`;
    if (!used.has(candidate)) return candidate;
  }
}

/**
 * Which item and size ids are fixed (on the live menu) and which may never be handed out
 * again (on the live menu or in the draft as loaded or last saved).
 */
export class IdHistory {
  private readonly liveItems: Map<string, Set<string>>;
  private readonly usedItems = new Set<string>();
  private readonly usedSizes = new Map<string, Set<string>>();

  /**
   * `published` undefined with `pending` true: the live menu is not known yet, so every id
   * is held fixed until it is.
   */
  constructor(
    published: MenuDocument | undefined,
    saved: MenuDocument | undefined,
    private readonly pending = false,
  ) {
    this.liveItems = new Map(
      (published?.items ?? []).map((it) => [it.id, new Set(it.variants.map((v) => v.id))]),
    );
    for (const doc of [published, saved]) {
      for (const item of doc?.items ?? []) {
        this.usedItems.add(item.id);
        const sizes = this.usedSizes.get(item.id) ?? new Set<string>();
        for (const v of item.variants) {
          sizes.add(v.id);
          sizes.add(v.sizeKey);
        }
        this.usedSizes.set(item.id, sizes);
      }
    }
  }

  /** The item id is on the live menu (or the live menu is not loaded yet). */
  itemFixed(itemId: string): boolean {
    return this.pending || this.liveItems.has(itemId);
  }

  /** The size is on the live menu under this item (or the live menu is not loaded yet). */
  sizeFixed(itemId: string, sizeId: string): boolean {
    return this.pending || this.liveItems.get(itemId)?.has(sizeId) === true;
  }

  /**
   * Item ids on the live menu. A live id cannot change, so one missing from the draft was
   * removed: typing it into another row would reuse it. (Ids only in the saved draft are not
   * refused here, so a new row can go back to the id it was saved with.)
   */
  itemIdsLive(): Set<string> {
    return new Set(this.liveItems.keys());
  }

  /** Size ids this item has on the live menu. */
  sizeIdsLive(itemId: string): Set<string> {
    return new Set(this.liveItems.get(itemId));
  }

  /** Item ids a new item may not take (besides those in the draft now). */
  itemIdsUsed(): Set<string> {
    return new Set(this.usedItems);
  }

  /** Size ids and keys this item has had on the live menu or the saved draft. */
  sizeIdsUsed(itemId: string): Set<string> {
    return new Set(this.usedSizes.get(itemId));
  }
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
