import { describe, expect, it } from 'vitest';
import { CartSchema, PricingContextSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { price } from '../src/index';

/**
 * Wave 19 (owner, 2026-11-14): a meat sandwich "needs to list lettuce, tomato, mayo, mustard
 * as automatically included". The menu says so with an existing mechanism, no engine change:
 * the four are the defaults of the `sandwich_comes_with` group, which the kitchen does not
 * print (`printDefault: false`). A REMOVE of a default is free and prints "NO …".
 */
const ctx = PricingContextSchema.parse({
  locationId: 'loc_hub',
  at: '2026-11-14T19:00:00-08:00',
  channel: 'COUNTER',
  fulfillmentType: 'PICKUP',
});
const menu = cassidysMenu('loc_hub');

const add = (modifierId: string) => ({ modifierId });
const remove = (modifierId: string) => ({ modifierId, action: 'REMOVE' });

function run(modifiers: object[], itemId = 'sandwich_ham') {
  return price(
    CartSchema.parse({ lines: [{ itemId, variantId: 'regular', modifiers }] }),
    menu,
    ctx,
  );
}
function ok(modifiers: object[], itemId?: string) {
  const q = run(modifiers, itemId);
  if (!q.ok) throw new Error(JSON.stringify(q.errors));
  return q;
}
const labels = (q: ReturnType<typeof ok>) =>
  q.lines[0]?.kitchen.modifiers.map((m) => m.label) ?? [];

describe('what a meat sandwich comes with', () => {
  it('an untouched sandwich prints what it printed before, at 9.89', () => {
    const q = ok([add('sw_american'), add('side_chips')]);
    expect(q.subtotalCents).toBe(989);
    expect(labels(q)).toEqual(['American cheese', 'Chips']);
    // The four ride along at no charge (reports see them as defaults).
    const included = q.lines[0]?.components.filter((c) => c.kind === 'INCLUDED') ?? [];
    expect(included.map((c) => [c.modifierId, c.cents])).toEqual([
      ['sw_lettuce', 0],
      ['sw_tomato', 0],
      ['sw_mayo', 0],
      ['sw_mustard', 0],
    ]);
  });

  it('a ham sandwich with no mayo: 9.89, the kitchen reads NO MAYO and nothing else new', () => {
    const q = ok([add('sw_american'), add('side_chips'), remove('sw_mayo')]);
    expect(q.subtotalCents).toBe(989);
    expect(q.taxCents).toBe(96);
    expect(q.totalCents).toBe(1085);
    expect(labels(q)).toEqual(['American cheese', 'Chips', 'NO MAYO']);
    const removal = q.lines[0]?.components.find((c) => c.action === 'REMOVE');
    expect(removal).toMatchObject({ modifierId: 'sw_mayo', label: 'No Mayo' });
    // No credit: removing a group default is free (-0 and 0 alike).
    expect(removal?.cents === 0).toBe(true);
  });

  it('all four taken off: four NO lines, still 9.89', () => {
    const q = ok([
      add('sw_swiss'),
      add('side_chips'),
      remove('sw_lettuce'),
      remove('sw_tomato'),
      remove('sw_mayo'),
      remove('sw_mustard'),
    ]);
    expect(q.subtotalCents).toBe(989);
    expect(labels(q)).toEqual([
      'Swiss cheese',
      'Chips',
      'NO LETTUCE',
      'NO TOMATO',
      'NO MAYO',
      'NO MUSTARD',
    ]);
  });

  it('every meat sandwich takes the removal; the Pizza Sandwich does not offer it', () => {
    for (const id of ['sandwich_pastrami', 'sandwich_salami', 'sandwich_turkey', 'sandwich_combo'])
      expect(labels(ok([add('sw_american'), add('side_chips'), remove('sw_mustard')], id))).toEqual(
        ['American cheese', 'Chips', 'NO MUSTARD'],
      );
    const q = run([add('side_chips'), remove('sw_mayo')], 'sandwich_pizza');
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.errors.map((e) => e.code)).toContain('MODIFIER_NOT_ALLOWED');
  });

  it('none of the four can be ordered extra', () => {
    const q = run([
      add('sw_american'),
      add('side_chips'),
      { modifierId: 'sw_mayo', action: 'EXTRA' },
    ]);
    expect(q.ok).toBe(false);
    if (!q.ok) expect(q.errors.map((e) => e.code)).toContain('INVALID_ACTION');
  });
});
