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

/** Validator errors for one line, as comparable strings. */
function lineErrors(m: ReturnType<typeof indexMenu>, line: unknown): string[] {
  const errors = new ErrorCollector();
  validateCart(CartSchema.parse({ lines: [line] }), ctx, m, errors);
  return errors.errors.map((e) => `${e.code}@${e.path ?? ''}: ${e.message}`);
}

/** Every action and portion a schema offers, as single selections, must add no hub error. */
function refusals(m: MenuDocument): { checked: number; refused: string[] } {
  const index = indexMenu(m);
  const schema = buildAiMenu(m, META);
  const refused: string[] = [];
  let checked = 0;
  for (const item of schema.items.filter((i) => i.available)) {
    for (const size of item.sizes) {
      const base = lineErrors(index, { itemId: item.id, variantId: size.id });
      // The item and size themselves must be valid, or nothing below is really tested.
      expect(base.filter((e) => /@lines\.0\.(itemId|variantId)/.test(e))).toEqual([]);
      for (const choice of item.choices) {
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
              const added = lineErrors(index, {
                itemId: item.id,
                variantId: size.id,
                modifiers: [modifier],
              }).filter((e) => !base.includes(e));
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

    for (const m of [menu(), strictMenu()]) {
      const { checked, refused } = refusals(m);
      expect(checked).toBeGreaterThan(100);
      expect(refused).toEqual([]);
    }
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
});
