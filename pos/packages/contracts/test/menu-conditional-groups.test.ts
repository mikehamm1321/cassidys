import { describe, expect, it } from 'vitest';
import {
  groupApplies,
  MenuDocumentSchema,
  ModifierGroupSchema,
  type MenuDocumentInput,
} from '../src/index';

/**
 * Wave 17 (owner, 2026-11-13): "The salad option for the sandwich should have a forced
 * modifier choice for dressing." A group may be asked only when the line already has one of
 * some other group's choices (`requiresModifierIds`).
 */
function sandwichMenu(dressing: Record<string, unknown> = {}): MenuDocumentInput {
  return {
    schemaVersion: 1,
    locationId: 'loc_test',
    currency: 'USD',
    status: 'placeholder',
    taxCategories: [{ id: 'food', name: 'Food', rateBps: 0 }],
    categories: [{ id: 'sandwiches', name: 'Sandwiches', sortOrder: 1 }],
    items: [
      {
        id: 'sandwich_ham',
        categoryId: 'sandwiches',
        name: 'Ham Sandwich',
        kind: 'STANDARD',
        taxCategoryId: 'food',
        variants: [{ id: 'regular', sizeKey: 'regular', name: 'Regular', priceCents: 989 }],
        modifierGroupIds: ['side', 'dressing'],
      },
    ],
    modifierGroups: [
      {
        id: 'side',
        name: 'Side',
        minSelect: 1,
        maxSelect: 1,
        modifierIds: ['side_chips', 'side_salad'],
        sortOrder: 1,
      },
      {
        id: 'dressing',
        name: 'Dressing',
        minSelect: 1,
        maxSelect: 1,
        modifierIds: ['ranch', 'no_dressing'],
        requiresModifierIds: ['side_salad'],
        sortOrder: 2,
        ...dressing,
      },
    ],
    modifiers: [
      { id: 'side_chips', name: 'Chips' },
      { id: 'side_salad', name: 'Side salad' },
      { id: 'ranch', name: 'Ranch' },
      { id: 'no_dressing', name: 'No dressing' },
      { id: 'loose', name: 'In no group' },
    ],
  };
}

function issues(input: MenuDocumentInput): string[] {
  const r = MenuDocumentSchema.safeParse(input);
  return r.success ? [] : r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
}

describe('requiresModifierIds on a modifier group', () => {
  it('is optional: a group without it parses exactly as before (no key added)', () => {
    const g = ModifierGroupSchema.parse({ id: 'crust', name: 'Crust', modifierIds: ['regular'] });
    expect('requiresModifierIds' in g).toBe(false);
  });

  it('keeps the field through a parse', () => {
    const menu = MenuDocumentSchema.parse(sandwichMenu());
    expect(menu.modifierGroups[1]?.requiresModifierIds).toEqual(['side_salad']);
  });

  it('is non-empty when present', () => {
    expect(issues(sandwichMenu({ requiresModifierIds: [] }))).not.toEqual([]);
  });

  it('refuses an id that is not on the menu', () => {
    expect(issues(sandwichMenu({ requiresModifierIds: ['side_soup'] }))).toEqual([
      'modifierGroups.1.requiresModifierIds.0: unknown modifier "side_soup"',
    ]);
  });

  it('refuses one of the group’s own choices', () => {
    expect(issues(sandwichMenu({ requiresModifierIds: ['ranch'] }))).toEqual([
      'modifierGroups.1.requiresModifierIds.0: "ranch" is one of this group’s own choices',
    ]);
  });

  it('refuses a modifier that is in no other group', () => {
    expect(issues(sandwichMenu({ requiresModifierIds: ['loose'] }))).toEqual([
      'modifierGroups.1.requiresModifierIds.0: "loose" is not a choice in any other group',
    ]);
  });

  it('refuses the same id twice', () => {
    expect(issues(sandwichMenu({ requiresModifierIds: ['side_salad', 'side_salad'] }))).toEqual([
      'modifierGroups.1.requiresModifierIds.1: "side_salad" is listed twice',
    ]);
  });
});

describe('conditions that could never be met', () => {
  /** Adds a group `extra` (choices x, y) and wires conditions between it and `dressing`. */
  function looped(): MenuDocumentInput {
    const m = sandwichMenu({ requiresModifierIds: ['x'] });
    m.modifiers.push({ id: 'x', name: 'X' }, { id: 'y', name: 'Y' });
    m.modifierGroups.push({
      id: 'extra',
      name: 'Extra',
      modifierIds: ['x', 'y'],
      requiresModifierIds: ['ranch'],
    });
    m.items[0]!.modifierGroupIds = ['side', 'dressing', 'extra'];
    return m;
  }

  it('refuses two groups that each need the other', () => {
    expect(issues(looped())).toEqual([
      'modifierGroups.1.requiresModifierIds: the conditions go round in a loop: Dressing → Extra → Dressing',
    ]);
  });

  it('refuses a longer loop too (three groups)', () => {
    const m = looped();
    m.modifiers.push({ id: 'z', name: 'Z' });
    m.modifierGroups.push({
      id: 'third',
      name: 'Third',
      modifierIds: ['z'],
      requiresModifierIds: ['ranch'],
    });
    m.modifierGroups[2]!.requiresModifierIds = ['z'];
    m.items[0]!.modifierGroupIds = ['side', 'dressing', 'extra', 'third'];
    expect(issues(m)).toEqual([
      'modifierGroups.1.requiresModifierIds: the conditions go round in a loop: Dressing → Extra → Third → Dressing',
    ]);
  });

  it('accepts a chain that ends (dressing needs the side; the side needs nothing)', () => {
    expect(issues(sandwichMenu())).toEqual([]);
  });

  it('refuses an item that has the conditional group but no group holding its trigger', () => {
    const m = sandwichMenu();
    m.items[0]!.modifierGroupIds = ['dressing'];
    expect(issues(m)).toEqual([
      'items.0.modifierGroupIds.0: Dressing is asked only with Side salad, which no other group of Ham Sandwich offers, so it could never be asked',
    ]);
  });
});

describe('groupApplies', () => {
  const plain = ModifierGroupSchema.parse({ id: 'plain', name: 'Plain', modifierIds: ['a'] });
  const conditional = { modifierIds: ['ranch'], requiresModifierIds: ['side_salad', 'side_soup'] };

  it('a group without a condition always applies', () => {
    expect(groupApplies(plain, [])).toBe(true);
    expect(groupApplies(plain, ['x'])).toBe(true);
  });

  it('a conditional group applies when one of its triggers is selected', () => {
    expect(groupApplies(conditional, ['side_salad'])).toBe(true);
    expect(groupApplies(conditional, ['side_chips', 'side_soup'])).toBe(true);
    expect(groupApplies(conditional, new Set(['side_soup']))).toBe(true);
  });

  it('does not apply otherwise, whatever else is selected (its own choices included)', () => {
    expect(groupApplies(conditional, [])).toBe(false);
    expect(groupApplies(conditional, ['side_chips', 'ranch'])).toBe(false);
  });

  it('applies exactly when the selection meets the trigger list (every subset of four ids)', () => {
    // contracts has no property-test library: every pair of subsets is checked instead.
    const ids = ['a', 'b', 'c', 'd'];
    const subsets = Array.from({ length: 1 << ids.length }, (_, mask) =>
      ids.filter((_, i) => (mask & (1 << i)) !== 0),
    );
    for (const requires of subsets.filter((s) => s.length > 0)) {
      for (const selected of subsets) {
        const expected = selected.some((s) => requires.includes(s));
        expect(groupApplies({ requiresModifierIds: requires }, selected)).toBe(expected);
        expect(groupApplies({}, selected)).toBe(true);
      }
    }
  });
});
