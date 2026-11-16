import { describe, expect, it } from 'vitest';
import type { MenuDocument } from '@cassidys/contracts';
import { removeAt, replaceAt } from '../src/model/edit';
import { classifyChange, DraftHistory, removedText, UNDO_LIMIT } from '../src/model/undo';
import { smallMenu } from './fixtures/menu';

/** The edits the sections make, built the same immutable way. */
const rename = (doc: MenuDocument, i: number, name: string): MenuDocument => {
  const item = doc.items[i];
  if (item === undefined) throw new Error('no item');
  return { ...doc, items: replaceAt(doc.items, i, { ...item, name }) };
};
const removeItem = (doc: MenuDocument, i: number): MenuDocument => ({
  ...doc,
  items: removeAt(doc.items, i),
});

describe('what a change to the draft was', () => {
  it('typing in one field is a field change, named by its path', () => {
    const doc = smallMenu();
    expect(classifyChange(doc, rename(doc, 1, 'Garlic sticks'))).toEqual({
      kind: 'field',
      path: 'items.1.name',
    });
  });

  it('the same values in new objects is no change at all', () => {
    const doc = smallMenu();
    expect(classifyChange(doc, rename(doc, 0, 'Build Your Own Pizza'))).toEqual({ kind: 'none' });
  });

  it('removing an item is structure, and names it', () => {
    const doc = smallMenu();
    const change = classifyChange(doc, removeItem(doc, 1));
    expect(change).toEqual({
      kind: 'structure',
      removed: { name: 'Breadsticks', parentName: undefined },
    });
    if (change.kind === 'structure' && change.removed !== undefined)
      expect(removedText(change.removed)).toBe('Removed Breadsticks.');
  });

  it('removing a size names the item it was in', () => {
    const doc = smallMenu();
    const pizza = doc.items[0];
    if (pizza === undefined) throw new Error('no pizza');
    const next = {
      ...doc,
      items: replaceAt(doc.items, 0, { ...pizza, variants: removeAt(pizza.variants, 1) }),
    };
    const change = classifyChange(doc, next);
    expect(change).toEqual({
      kind: 'structure',
      removed: { name: 'Large', parentName: 'Build Your Own Pizza' },
    });
    if (change.kind === 'structure' && change.removed !== undefined)
      expect(removedText(change.removed)).toBe('Removed Large from Build Your Own Pizza.');
  });

  it('a coupon is named by its code', () => {
    const doc = smallMenu();
    expect(classifyChange(doc, { ...doc, coupons: [] })).toEqual({
      kind: 'structure',
      removed: { name: 'SAVE5', parentName: undefined },
    });
  });

  it('a reorder is structure with nothing removed; an Id typed in one row is a field', () => {
    const doc = smallMenu();
    const [a, b] = doc.categories;
    if (a === undefined || b === undefined) throw new Error('categories');
    expect(classifyChange(doc, { ...doc, categories: [b, a] })).toEqual({
      kind: 'structure',
      removed: undefined,
    });
    expect(classifyChange(doc, { ...doc, categories: [{ ...a, id: 'pizzas' }, b] })).toEqual({
      kind: 'field',
      path: 'categories.0.id',
    });
  });
});

describe('undo history', () => {
  it('typing in one field is one step; another field starts another', () => {
    const h = new DraftHistory();
    const d0 = smallMenu();
    const d1 = rename(d0, 1, 'G');
    const d2 = rename(d1, 1, 'Ga');
    const d3 = rename(d2, 1, 'Gar');
    h.record(d0, d1);
    h.record(d1, d2);
    h.record(d2, d3);
    const d4 = rename(d3, 0, 'BYO');
    h.record(d3, d4);
    expect(h.undo(d4)).toBe(d3);
    // One more undo takes all three keystrokes back at once.
    expect(h.undo(d3)).toBe(d0);
    expect(h.canUndo).toBe(false);
    expect(h.redo(d0)).toBe(d3);
    expect(h.redo(d3)).toBe(d4);
    expect(h.canRedo).toBe(false);
  });

  it('keeps references, not copies, and only the last twenty steps', () => {
    const h = new DraftHistory();
    const docs: MenuDocument[] = [smallMenu()];
    for (let i = 0; i < UNDO_LIMIT + 5; i++) {
      const before = docs.at(-1) ?? smallMenu();
      // A removal and an add each time: every one its own step.
      const after =
        i % 2 === 0
          ? removeItem(before, 0)
          : { ...before, items: [...before.items, ...smallMenu().items.slice(0, 1)] };
      h.record(before, after);
      docs.push(after);
    }
    expect(UNDO_LIMIT).toBe(20);
    let current = docs.at(-1) ?? smallMenu();
    let steps = 0;
    for (;;) {
      const back = h.undo(current);
      if (back === undefined) break;
      // The very object that was on screen then.
      expect(docs).toContain(back);
      current = back;
      steps++;
    }
    expect(steps).toBe(20);
    expect(current).toBe(docs[5]);
  });

  it('a new change after an undo drops the redo; clear forgets everything', () => {
    const h = new DraftHistory();
    const d0 = smallMenu();
    const d1 = removeItem(d0, 0);
    h.record(d0, d1);
    expect(h.undo(d1)).toBe(d0);
    const d2 = rename(d0, 1, 'X');
    h.record(d0, d2);
    expect(h.canRedo).toBe(false);
    h.clear();
    expect(h.canUndo).toBe(false);
    expect(h.undo(d2)).toBeUndefined();
  });
});
