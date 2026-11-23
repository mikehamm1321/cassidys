import { describe, expect, it } from 'vitest';
import {
  AiMenuSchemaSchema,
  CartSchema,
  MenuDocumentSchema,
  PricingContextSchema,
  type CartModifier,
  type MenuDocument,
} from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { buildAiMenu, ErrorCollector, indexMenu, validateCart } from '../src/index';

const META = {
  menuVersionId: '00000000-0000-7000-8000-000000000002',
  version: 2,
  publishedAt: '2026-11-08T12:00:00.000Z',
};
const ctx = PricingContextSchema.parse({
  locationId: 'loc_hub',
  at: '2026-11-07T19:00:00-08:00',
  channel: 'AI_PHONE',
  fulfillmentType: 'PICKUP',
});
const menu = (): MenuDocument => MenuDocumentSchema.parse(structuredClone(cassidysMenu('loc_hub')));

/**
 * The same menu with mixed substitution tiers and higher-tier swaps refused, so the
 * tier rule is exercised (every Cassidy's topping is tier A today).
 */
function strictMenu(): MenuDocument {
  const m = menu();
  m.policies.substitutionHigherTier = 'NOT_ALLOWED';
  m.modifiers.forEach((mod, i) => {
    mod.tier = (['A', 'B', 'C'] as const)[i % 3] ?? 'A';
  });
  return m;
}

/**
 * The same menu with every option's flags at the schema defaults' loosest (allowsExtra on
 * crusts, flavours, dressings…): what the AI menu offers must still make sense and pass.
 */
function looseMenu(): MenuDocument {
  const m = menu();
  for (const mod of m.modifiers) mod.allowsExtra = true;
  return m;
}

/** One option of one item's choice in a built schema. */
function optionOf(schema: ReturnType<typeof buildAiMenu>, itemId: string, optionId: string) {
  const item = schema.items.find((i) => i.id === itemId);
  const option = item?.choices.flatMap((c) => c.options).find((o) => o.id === optionId);
  if (option === undefined) throw new Error(`${itemId}/${optionId} not in the schema`);
  return option;
}

/** Validator errors for one line, as comparable strings. */
function lineErrors(m: ReturnType<typeof indexMenu>, line: unknown): string[] {
  const errors = new ErrorCollector();
  validateCart(CartSchema.parse({ lines: [line] }), ctx, m, errors);
  return errors.errors.map(
    (e) =>
      `${e.code}@${e.path ?? ''}${e.groupId === undefined ? '' : `#${e.groupId}`}: ${e.message}`,
  );
}

/** Every action and portion a schema offers, as single selections, must add no hub error. */
function refusals(m: MenuDocument): { checked: number; refused: string[] } {
  const index = indexMenu(m);
  const schema = buildAiMenu(m, META);
  const refused: string[] = [];
  let checked = 0;
  for (const item of schema.items.filter((i) => i.available)) {
    for (const size of item.sizes) {
      const plainBase = lineErrors(index, { itemId: item.id, variantId: size.id });
      // The item and size themselves must be valid, or nothing below is really tested.
      expect(plainBase.filter((e) => /@lines\.0\.(itemId|variantId)/.test(e))).toEqual([]);
      for (const choice of item.choices) {
        // A choice asked only with another option (requiresOptionIds, the sandwich's salad
        // dressing) is checked on a line that has the first of those options, as the schema
        // tells the agent; the option must still add no refusal of its own.
        const trigger: CartModifier[] =
          choice.requiresOptionIds?.[0] === undefined
            ? []
            : [
                {
                  modifierId: choice.requiresOptionIds[0],
                  action: 'ADD',
                  portion: 'WHOLE',
                  quantity: 1,
                },
              ];
        const base =
          trigger.length === 0
            ? plainBase
            : lineErrors(index, { itemId: item.id, variantId: size.id, modifiers: trigger });
        for (const option of choice.options.filter((o) => o.available)) {
          if (option.sizeIds !== undefined && !option.sizeIds.includes(size.id)) continue;
          for (const action of option.actions) {
            const variants: CartModifier[] =
              action === 'SUBSTITUTE'
                ? (option.replacesOptionIds ?? []).map((old) => ({
                    modifierId: option.id,
                    action,
                    portion: 'WHOLE',
                    quantity: 1,
                    replacesModifierId: old,
                  }))
                : option.portions.map((portion) => ({
                    modifierId: option.id,
                    action,
                    portion,
                    quantity: 1,
                  }));
            for (const modifier of variants) {
              checked += 1;
              // The one thing a selection may add is the question it opens: a side salad
              // makes the salad's dressing (a choice that requires it) the next question.
              const opens = item.choices
                .filter((c) => c.requiresOptionIds?.includes(option.id) === true)
                .map((c) => `REQUIRED_GROUP_MISSING@lines.0#${c.id}`);
              const added = lineErrors(index, {
                itemId: item.id,
                variantId: size.id,
                modifiers: [...trigger, modifier],
              }).filter((e) => !base.includes(e) && !opens.some((o) => e.startsWith(`${o}:`)));
              if (added.length > 0)
                refused.push(
                  `${item.id}/${size.id} ${option.id} ${action} ${modifier.portion}: ${added.join(' | ')}`,
                );
            }
          }
        }
      }
    }
  }
  return { checked, refused };
}

describe('AI phone menu schema (M7-T01)', () => {
  it('is a valid, deterministic description of the published menu', () => {
    const first = buildAiMenu(menu(), META);
    expect(AiMenuSchemaSchema.parse(first)).toEqual(first);
    expect(buildAiMenu(menu(), META)).toEqual(first);
    expect(first).toMatchObject({
      schemaVersion: 'ai-menu/v1',
      locationId: 'loc_hub',
      menuVersionId: META.menuVersionId,
      currency: 'USD',
    });
    expect(first.items.length).toBeGreaterThan(10);
    const cheese = first.items.find((i) => i.id === 'pizza_cheese');
    expect(cheese?.kind).toBe('PIZZA');
    expect(cheese?.sizes.every((s) => s.sizeKey.length > 0)).toBe(true);
  });

  it('never offers removing the only default of a required choice', () => {
    const cheese = buildAiMenu(menu(), META).items.find((i) => i.id === 'pizza_cheese');
    const required = cheese?.choices.filter(
      (c) => c.minSelect > 0 && c.defaultOptionIds.length <= c.minSelect,
    );
    expect(required?.length).toBeGreaterThan(0);
    for (const choice of required ?? [])
      for (const option of choice.options)
        if (choice.defaultOptionIds.includes(option.id))
          expect(option.actions).not.toContain('REMOVE');
  });

  it('offers only single selections the hub accepts', () => {
    // The check itself must see a refusal the selection adds.
    const index = indexMenu(menu());
    const base = lineErrors(index, { itemId: 'pizza_cheese', variantId: 'large' });
    const bad = lineErrors(index, {
      itemId: 'pizza_cheese',
      variantId: 'large',
      modifiers: [{ modifierId: 'pepperoni', action: 'REMOVE', portion: 'WHOLE', quantity: 1 }],
    }).filter((e) => !base.includes(e));
    expect(bad.join()).toMatch(/INVALID_ACTION/);

    for (const m of [menu(), strictMenu(), looseMenu()]) {
      const { checked, refused } = refusals(m);
      expect(checked).toBeGreaterThan(100);
      expect(refused).toEqual([]);
    }
  });

  it('offers amounts only on toppings, never on a single-pick choice (G1 finding 1)', () => {
    for (const m of [menu(), looseMenu()]) {
      const schema = buildAiMenu(m, META);
      // A crust, a sauce, a flavour, a wing style, a dressing, a sandwich's cheese or side.
      for (const [itemId, optionId] of [
        ['pizza_cheese', 'crust_pan'],
        ['pizza_cheese', 'light_sauce'],
        ['pizza_cheese', 'no_sauce'],
        ['pizza_cheese', 'extra_cheese'],
        ['soda_2l', 'coke'],
        ['soda_16oz', 'sprite'],
        ['wings_10', 'wings_no_sauce'],
        ['salad', 'ranch_dressing'],
        ['sandwich_ham', 'sw_american'],
        ['sandwich_ham', 'side_chips'],
        ['sandwich_ham', 'blue_cheese'],
        ['pizza_pesto_chicken', 'pc_bacon'],
      ] as const)
        expect(optionOf(schema, itemId, optionId).actions, `${itemId}/${optionId}`).toEqual([
          'ADD',
        ]);
      // A default the choice cannot lose offers no REMOVE.
      expect(optionOf(schema, 'pizza_cheese', 'crust_regular').actions).toEqual(['ADD']);
      expect(optionOf(schema, 'wings_5', 'wings_regular').actions).toEqual(['ADD']);
      // A specialty's own sauce may come off, but is still not an amount.
      expect(optionOf(schema, 'pizza_italian_delight', 'creamy_sauce').actions).toEqual([
        'ADD',
        'REMOVE',
      ]);
      // Every single-pick choice that is not toppings offers no amount at all.
      for (const item of schema.items)
        for (const choice of item.choices.filter((c) => !c.toppings && c.maxSelect === 1))
          for (const option of choice.options)
            for (const amount of ['LIGHT', 'ON_SIDE', 'EXTRA', 'DOUBLE'])
              expect(option.actions, `${item.id}/${option.id}`).not.toContain(amount);
    }
    // Toppings keep their amounts, on a pizza and on the Pizza Sandwich (up to three picks).
    const schema = buildAiMenu(menu(), META);
    // A default the choice can lose keeps REMOVE (mayo is not marked allowsExtra).
    expect(optionOf(schema, 'sandwich_ham', 'sw_mayo').actions).toEqual(['ADD', 'REMOVE']);
    const amounts = ['ADD', 'LIGHT', 'ON_SIDE', 'EXTRA', 'DOUBLE'];
    expect(optionOf(schema, 'pizza_cheese', 'pepperoni').actions).toEqual(amounts);
    expect(optionOf(schema, 'sandwich_pizza', 'pepperoni').actions).toEqual(amounts);
    expect(optionOf(schema, 'pizza_combination', 'pepperoni').actions).toEqual([
      ...amounts,
      'REMOVE',
    ]);
    // Free sandwich extras are no amount either (the menu does not mark them allowsExtra).
    expect(optionOf(schema, 'sandwich_ham', 'sw_onion').actions).toEqual(['ADD']);
  });

  it('lists only WHOLE for an option that cannot go on part of a pizza (G1 findings 2, 8)', () => {
    const real = menu();
    const schema = buildAiMenu(real, META);
    const parts = ['WHOLE', ...real.policies.portionModes.filter((p) => p !== 'WHOLE')];
    expect(parts).toContain('LEFT');
    expect(optionOf(schema, 'pizza_cheese', 'pepperoni').portions).toEqual(parts);
    for (const item of schema.items)
      for (const choice of item.choices)
        for (const option of choice.options)
          if (item.kind !== 'PIZZA' || !choice.toppings)
            expect(option.portions, `${item.id}/${option.id}`).toEqual(['WHOLE']);
    expect(optionOf(schema, 'sandwich_pizza', 'pepperoni').portions).toEqual(['WHOLE']);

    // A non-pizza item that borrows the toppings choice still has no halves.
    const m = menu();
    const bread = m.items.find((i) => i.id === 'breadsticks');
    if (bread === undefined) throw new Error('fixture changed');
    bread.modifierGroupIds = ['toppings'];
    // A pizza sold only in a size made whole (as a Personal is) offers no half toppings.
    const strawberry = m.items.find((i) => i.id === 'pizza_strawberry');
    for (const v of strawberry?.variants ?? []) v.allowsSections = false;
    const changed = buildAiMenu(m, META);
    expect(optionOf(changed, 'breadsticks', 'pepperoni').portions).toEqual(['WHOLE']);
    expect(optionOf(changed, 'pizza_strawberry', 'pepperoni').portions).toEqual(['WHOLE']);
    expect(optionOf(changed, 'pizza_cheese', 'pepperoni').portions).toEqual(parts);
    // Per size the contract cannot say it, so a rule does: a Personal is made whole.
    expect(changed.rules.some((r) => r.includes('splittable false') && r.includes('WHOLE'))).toBe(
      true,
    );
  });

  it('tells the agent to send a topping once per pizza, with EXTRA on a part for more (G1 finding 7)', () => {
    const schema = buildAiMenu(menu(), META);
    const rule = schema.rules.find((r) => r.startsWith('Send each topping once per pizza'));
    expect(rule).toMatch(/EXTRA on LEFT/);
    // The way the rule says it is accepted, priced as the hub prices it today.
    const index = indexMenu(menu());
    const line = (modifiers: CartModifier[]) =>
      lineErrors(index, { itemId: 'pizza_cheese', variantId: 'large', modifiers });
    expect(
      line([
        { modifierId: 'pepperoni', action: 'EXTRA', portion: 'LEFT', quantity: 1 },
        { modifierId: 'pepperoni', action: 'ADD', portion: 'RIGHT', quantity: 1 },
      ]),
    ).toEqual([]);
  });

  it('marks a choice asked only with another option, and the hub holds the agent to it', () => {
    const m = menu();
    const schema = buildAiMenu(m, META);
    const ham = schema.items.find((i) => i.id === 'sandwich_ham');
    expect(ham?.choices.map((c) => c.id)).toEqual([
      'sandwich_cheese',
      'sandwich_side',
      'sandwich_salad_dressing',
      'sandwich_extras',
      // Wave 19: lettuce, tomato, mayo, mustard, all defaults the agent may take off.
      'sandwich_comes_with',
    ]);
    expect(
      ham?.choices
        .find((c) => c.id === 'sandwich_comes_with')
        ?.options.every((o) => o.actions.includes('REMOVE') && !o.actions.includes('EXTRA')),
    ).toBe(true);
    const dressing = ham?.choices.find((c) => c.id === 'sandwich_salad_dressing');
    expect(dressing).toMatchObject({
      minSelect: 1,
      maxSelect: 1,
      requiresOptionIds: ['side_salad'],
    });
    // Choices without a condition carry no such field (the v1 shape is unchanged for them).
    expect(ham?.choices.filter((c) => 'requiresOptionIds' in c).map((c) => c.id)).toEqual([
      'sandwich_salad_dressing',
    ]);
    expect(schema.rules.some((r) => r.includes('requiresOptionIds'))).toBe(true);
    const index = indexMenu(m);
    const pick = (...ids: string[]) =>
      lineErrors(index, {
        itemId: 'sandwich_ham',
        variantId: 'regular',
        modifiers: ids.map((modifierId) => ({ modifierId })),
      }).map((e) => e.split('@')[0]);
    expect(pick('sw_swiss', 'side_chips', 'ranch_dressing')).toEqual(['GROUP_NOT_APPLICABLE']);
    expect(pick('sw_swiss', 'side_salad')).toEqual(['REQUIRED_GROUP_MISSING']);
    expect(pick('sw_swiss', 'side_salad', 'ranch_dressing')).toEqual([]);
  });

  it('limits substitutions by tier when the policy refuses higher-tier swaps', () => {
    const schema = buildAiMenu(strictMenu(), META);
    const subs = schema.items.flatMap((i) =>
      i.choices.flatMap((c) => c.options.filter((o) => o.actions.includes('SUBSTITUTE'))),
    );
    expect(subs.length).toBeGreaterThan(0);
    // Some option must have lost a replacement it would have had under the default policy.
    const lenient = buildAiMenu(menu(), META);
    const count = (s: typeof schema) =>
      s.items
        .flatMap((i) => i.choices.flatMap((c) => c.options))
        .reduce((n, o) => n + (o.replacesOptionIds?.length ?? 0), 0);
    expect(count(schema)).toBeLessThan(count(lenient));
    // Substitutions are offered on topping choices only.
    for (const item of schema.items)
      for (const choice of item.choices)
        if (!choice.toppings)
          for (const option of choice.options) expect(option.actions).not.toContain('SUBSTITUTE');
  });

  it('leaves out other channels and inactive entries, and keeps out-of-stock ones marked', () => {
    const m = menu();
    const [counterOnly, inactive, outOfStock] = m.items;
    if (!counterOnly || !inactive || !outOfStock) throw new Error('menu too small');
    counterOnly.channels = ['COUNTER'];
    inactive.active = false;
    outOfStock.available = false;
    const schema = buildAiMenu(m, META);
    const ids = schema.items.map((i) => i.id);
    expect(ids).not.toContain(counterOnly.id);
    expect(ids).not.toContain(inactive.id);
    expect(schema.items.find((i) => i.id === outOfStock.id)?.available).toBe(false);
  });

  it('describes splitting and warns while the menu is a placeholder', () => {
    const m = menu();
    m.policies.sectionStyles = ['HALVES'];
    const schema = buildAiMenu(m, META);
    expect(schema.sectionStyles).toEqual({ HALVES: ['LEFT', 'RIGHT'] });
    expect(schema.rules.some((r) => r.includes('(halves)'))).toBe(true);
    expect(schema.menuStatus).toBe(m.status);
    expect(schema.rules.some((r) => r.includes('placeholder'))).toBe(m.status === 'placeholder');
    // Every rule is a full sentence the agent can follow.
    for (const rule of schema.rules) expect(rule).toMatch(/\.$/);
  });

  // Audit A1-02: the hub refuses a whole-pizza SUBSTITUTE on a split pizza (MAX_SECTION).
  it('tells the agent a swap on a split pizza goes in the section that has the topping', () => {
    const schema = buildAiMenu(menu(), META);
    const swap = schema.rules.find((r) => r.includes('SUBSTITUTE swaps'));
    expect(swap).toMatch(/split pizza.*section/i);
    expect(swap).not.toMatch(/on the whole pizza:/);
  });
});

describe('sold-out sizes and toppings in the AI menu (Q-80)', () => {
  it('leaves an out size off every item and an out topping marked unavailable', () => {
    const m = menu();
    for (const item of m.items)
      for (const v of item.variants) if (v.sizeKey === 'large') v.available = false;
    const mushroom = m.modifiers.find((x) => x.id === 'mushroom');
    if (mushroom === undefined) throw new Error('mushroom');
    mushroom.available = false;
    const schema = AiMenuSchemaSchema.parse(buildAiMenu(m, META));
    const cheese = schema.items.find((i) => i.id === 'pizza_cheese');
    expect(cheese?.available).toBe(true);
    expect(cheese?.sizes.map((s) => s.id)).not.toContain('large');
    expect(cheese?.sizes.length).toBeGreaterThan(0);
    // An item that only comes in Large keeps its size and is unavailable instead.
    for (const item of schema.items.filter((i) => i.available)) {
      expect(item.sizes.some((s) => s.sizeKey === 'large')).toBe(false);
      for (const c of item.choices)
        for (const o of c.options) expect(Object.keys(o.priceCentsBySize)).not.toContain('large');
    }
    const option = schema.items
      .flatMap((i) => i.choices.flatMap((c) => c.options))
      .find((o) => o.id === 'mushroom');
    expect(option?.available).toBe(false);
    expect(schema.rules.some((r) => r.includes('Sizes that are out'))).toBe(true);
  });

  it('an item whose only size is out is unavailable, with its size still named', () => {
    const m = menu();
    const one = m.items.find((i) => i.variants.length === 1);
    if (one === undefined) throw new Error('no single-size item');
    for (const v of one.variants) v.available = false;
    const schema = buildAiMenu(m, META);
    const item = schema.items.find((i) => i.id === one.id);
    if (item === undefined) return; // not sold by phone
    expect(item.available).toBe(false);
    expect(item.sizes).toHaveLength(1);
  });

  it('a default that is out is no longer listed as the default', () => {
    const m = menu();
    const crust = m.modifiers.find((x) => x.id === 'crust_regular');
    if (crust === undefined) throw new Error('crust_regular');
    crust.available = false;
    const schema = buildAiMenu(m, META);
    const group = schema.items
      .find((i) => i.id === 'pizza_cheese')
      ?.choices.find((c) => c.options.some((o) => o.id === 'crust_regular'));
    expect(group?.defaultOptionIds).not.toContain('crust_regular');
    expect(
      buildAiMenu(menu(), META)
        .items.find((i) => i.id === 'pizza_cheese')
        ?.choices.some((c) => c.defaultOptionIds.includes('crust_regular')),
    ).toBe(true);
  });
});
