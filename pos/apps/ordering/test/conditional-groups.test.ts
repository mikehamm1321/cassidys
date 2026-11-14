import { describe, expect, it } from 'vitest';
import { cassidysMenu } from '@cassidys/testing';
import {
  askedGroupsOf,
  groupHint,
  initialSelection,
  missing,
  toCartLine,
  toggle,
  type Menu,
  type MenuItem,
  type Selection,
} from '../src/menuView';

/**
 * Wave 17 (owner, 2026-11-13): a sandwich's dressing is asked only with a side salad. The
 * storefront shows, requires and sends the dressing by the same rule as the shop
 * (`groupApplies`), so a quote never fails on a dressing the customer was never asked.
 */
const MENU: Menu = cassidysMenu('loc_test');
const item = (id: string): MenuItem => {
  const found = MENU.items.find((i) => i.id === id);
  if (found === undefined) throw new Error(id);
  return found;
};
const group = (id: string) => {
  const found = MENU.modifierGroups.find((g) => g.id === id);
  if (found === undefined) throw new Error(id);
  return found;
};
const pick = (s: Selection, groupId: string, modifierId: string) =>
  toggle(s, group(groupId), modifierId);

/**
 * Wave 19 (owner, 2026-11-14): a meat sandwich comes with lettuce, tomato, mayo and mustard.
 * Unchecking one online must reach the hub as a REMOVE, as on the POS, so the kitchen prints
 * NO MAYO; the defaults still checked send nothing.
 */
describe('what a sandwich comes with, online', () => {
  const ham = item('sandwich_ham');
  const answered = () =>
    pick(
      pick(initialSelection(MENU, ham), 'sandwich_cheese', 'sw_american'),
      'sandwich_side',
      'side_chips',
    );
  const forGroup = (s: Selection) =>
    toCartLine(MENU, ham, s, 'l').modifiers.filter((m) =>
      group('sandwich_comes_with').modifierIds.includes(m.modifierId),
    );

  it('starts with all four checked and sends nothing for them', () => {
    const s = answered();
    expect(s.picks['sandwich_comes_with']?.map((p) => p.modifierId)).toEqual([
      'sw_lettuce',
      'sw_tomato',
      'sw_mayo',
      'sw_mustard',
    ]);
    expect(forGroup(s)).toEqual([]);
    expect(toCartLine(MENU, ham, s, 'l').modifiers.map((m) => m.modifierId)).toEqual([
      'sw_american',
      'side_chips',
    ]);
  });

  it('unchecking mayo sends one REMOVE of mayo and no ADDs; other groups unchanged', () => {
    const s = pick(
      pick(answered(), 'sandwich_extras', 'sw_onion'),
      'sandwich_comes_with',
      'sw_mayo',
    );
    expect(forGroup(s)).toEqual([
      { modifierId: 'sw_mayo', action: 'REMOVE', portion: 'WHOLE', quantity: 1 },
    ]);
    expect(toCartLine(MENU, ham, s, 'l').modifiers).toEqual([
      { modifierId: 'sw_american', action: 'ADD', portion: 'WHOLE', quantity: 1 },
      { modifierId: 'side_chips', action: 'ADD', portion: 'WHOLE', quantity: 1 },
      { modifierId: 'sw_onion', action: 'ADD', portion: 'WHOLE', quantity: 1 },
      { modifierId: 'sw_mayo', action: 'REMOVE', portion: 'WHOLE', quantity: 1 },
    ]);
  });

  it('reads as included, not as extras to buy; other groups keep their words', () => {
    expect(groupHint(group('sandwich_comes_with'))).toBe('included, uncheck to leave off');
    expect(groupHint(group('sandwich_extras'))).toBe('add any');
    expect(groupHint(group('sandwich_cheese'))).toBe('choose one');
    expect(groupHint(group('pizza_sandwich_toppings'))).toBe('up to 3');
    expect(groupHint(group('pizza_sandwich_cheese'))).toBe('optional');
  });

  it('all four unchecked: four REMOVEs; checked again: nothing', () => {
    let s = answered();
    for (const id of ['sw_lettuce', 'sw_tomato', 'sw_mayo', 'sw_mustard'])
      s = pick(s, 'sandwich_comes_with', id);
    expect(forGroup(s).map((m) => [m.modifierId, m.action])).toEqual([
      ['sw_lettuce', 'REMOVE'],
      ['sw_tomato', 'REMOVE'],
      ['sw_mayo', 'REMOVE'],
      ['sw_mustard', 'REMOVE'],
    ]);
    s = pick(s, 'sandwich_comes_with', 'sw_mayo');
    expect(forGroup(s).map((m) => m.modifierId)).toEqual(['sw_lettuce', 'sw_tomato', 'sw_mustard']);
  });
});

describe('a sandwich on the storefront', () => {
  const ham = item('sandwich_ham');

  it('asks cheese and side first; the dressing only once the side is a salad', () => {
    const start = initialSelection(MENU, ham);
    expect(askedGroupsOf(MENU, ham, start).map((g) => g.id)).toEqual([
      'sandwich_cheese',
      'sandwich_side',
      'sandwich_extras',
      'sandwich_comes_with',
    ]);
    expect(missing(MENU, ham, start)).toEqual(['Cheese', 'Side']);
    const salad = pick(pick(start, 'sandwich_cheese', 'sw_swiss'), 'sandwich_side', 'side_salad');
    expect(askedGroupsOf(MENU, ham, salad).map((g) => g.id)).toEqual([
      'sandwich_cheese',
      'sandwich_side',
      'sandwich_salad_dressing',
      'sandwich_extras',
      'sandwich_comes_with',
    ]);
    expect(missing(MENU, ham, salad)).toEqual(['Dressing']);
    const dressed = pick(salad, 'sandwich_salad_dressing', 'blue_cheese');
    expect(missing(MENU, ham, dressed)).toEqual([]);
    expect(toCartLine(MENU, ham, dressed, 'l').modifiers.map((m) => m.modifierId)).toEqual([
      'sw_swiss',
      'side_salad',
      'blue_cheese',
    ]);
  });

  it('switching the side to chips drops the dressing from what is shown, required and sent', () => {
    const start = initialSelection(MENU, ham);
    const dressed = pick(
      pick(pick(start, 'sandwich_cheese', 'sw_american'), 'sandwich_side', 'side_salad'),
      'sandwich_salad_dressing',
      'ranch_dressing',
    );
    const chips = pick(dressed, 'sandwich_side', 'side_chips');
    expect(askedGroupsOf(MENU, ham, chips).map((g) => g.id)).not.toContain(
      'sandwich_salad_dressing',
    );
    expect(missing(MENU, ham, chips)).toEqual([]);
    expect(toCartLine(MENU, ham, chips, 'l').modifiers.map((m) => m.modifierId)).toEqual([
      'sw_american',
      'side_chips',
    ]);
  });

  it('a menu without the condition keeps the old behaviour (the group always shown)', () => {
    const plain: Menu = structuredClone(MENU);
    const g = plain.modifierGroups.find((x) => x.id === 'sandwich_salad_dressing');
    if (g !== undefined) delete g.requiresModifierIds;
    const start = initialSelection(plain, ham);
    expect(askedGroupsOf(plain, ham, start).map((x) => x.id)).toContain('sandwich_salad_dressing');
    expect(missing(plain, ham, start)).toEqual(['Cheese', 'Side', 'Dressing']);
  });

  it('the Pizza Sandwich asks its cheese, side, the salad dressing and up to three toppings', () => {
    const pizza = item('sandwich_pizza');
    const salad = pick(initialSelection(MENU, pizza), 'sandwich_side', 'side_salad');
    expect(askedGroupsOf(MENU, pizza, salad).map((g) => g.id)).toEqual([
      'pizza_sandwich_cheese',
      'sandwich_side',
      'sandwich_salad_dressing',
      'pizza_sandwich_toppings',
    ]);
  });
});
