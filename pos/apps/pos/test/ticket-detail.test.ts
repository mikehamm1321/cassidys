import { describe, expect, it } from 'vitest';
import type { CartLine, PriceComponent, PricedLine } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { menuView } from '../src/order/menuView';
import { shareOf, ticketDetail } from '../src/order/ticketView';
import { pricedLine } from './fake-hub';

const menu = cassidysMenu('loc_hub');
const view = menuView(menu);
const name = (id: string): string => view.modifier(id)?.name ?? id;
const recipeOf = (itemId: string): string[] =>
  (view.item(itemId)?.recipe?.includedModifierIds ?? []).map(name);

const mod = (
  modifierId: string,
  action: CartLine['modifiers'][number]['action'],
  portion: CartLine['modifiers'][number]['portion'] = 'WHOLE',
  extra: { replacesModifierId?: string } = {},
): CartLine['modifiers'][number] => ({ modifierId, action, portion, quantity: 1, ...extra });

const line = (itemId: string, modifiers: CartLine['modifiers'] = [], rest = {}): CartLine => ({
  lineId: 'l-1',
  itemId,
  variantId: 'large',
  quantity: 1,
  modifiers,
  ...rest,
});

/** The hub's priced line with exactly these components (cents are the hub's, made up here). */
function priced(l: CartLine, components: PriceComponent[]): PricedLine {
  return { ...pricedLine(menu, l, 2000), components };
}
const comp = (
  kind: PriceComponent['kind'],
  modifierId: string,
  action: NonNullable<PriceComponent['action']>,
  cents: number,
  portion: NonNullable<PriceComponent['portion']> = 'WHOLE',
): PriceComponent => ({
  kind,
  label: `hub label ${modifierId}`,
  cents,
  modifierId,
  portion,
  action,
});

describe('ticketDetail: the recipe and every change under a pizza', () => {
  it('lists a whole specialty by its ingredients, with no changes', () => {
    const l = line('pizza_combination');
    const blocks = ticketDetail(view, l, priced(l, []));
    expect(blocks).toEqual([{ ingredients: recipeOf('pizza_combination'), changes: [] }]);
  });

  it('shows a removed ingredient as "- Mushroom" and drops it from the list', () => {
    const l = line('pizza_combination', [mod('mushroom', 'REMOVE')]);
    const blocks = ticketDetail(view, l, priced(l, [comp('MODIFIER', 'mushroom', 'REMOVE', 0)]));
    expect(blocks?.[0]?.ingredients).not.toContain(name('mushroom'));
    expect(blocks?.[0]?.ingredients).toContain(name('pepperoni'));
    expect(blocks?.[0]?.changes).toEqual([{ sign: '-', text: name('mushroom') }]);
  });

  it('shows a removal credit only when the hub sent one', () => {
    const l = line('pizza_combination', [mod('mushroom', 'REMOVE')]);
    const blocks = ticketDetail(view, l, priced(l, [comp('MODIFIER', 'mushroom', 'REMOVE', -50)]));
    expect(blocks?.[0]?.changes).toEqual([{ sign: '-', text: name('mushroom'), cents: -50 }]);
  });

  it('shows a paid add with the hub amount', () => {
    const l = line('pizza_combination', [mod('bacon', 'ADD')]);
    const blocks = ticketDetail(view, l, priced(l, [comp('MODIFIER', 'bacon', 'ADD', 310)]));
    expect(blocks?.[0]?.changes).toEqual([{ sign: '+', text: name('bacon'), cents: 310 }]);
  });

  it('shows a free add with no price', () => {
    const l = line('pizza_combination', [mod('bacon', 'ADD')]);
    const blocks = ticketDetail(view, l, priced(l, [comp('MODIFIER', 'bacon', 'ADD', 0)]));
    expect(blocks?.[0]?.changes).toEqual([{ sign: '+', text: name('bacon') }]);
  });

  it('shows extra with a plus and light plainly', () => {
    const l = line('pizza_combination', [mod('pepperoni', 'EXTRA'), mod('creamy_sauce', 'LIGHT')]);
    const blocks = ticketDetail(
      view,
      l,
      priced(l, [
        comp('MODIFIER', 'pepperoni', 'EXTRA', 310),
        comp('MODIFIER', 'creamy_sauce', 'LIGHT', 0),
      ]),
    );
    expect(blocks?.[0]?.changes).toEqual([
      { sign: '+', text: `Extra ${name('pepperoni')}`, cents: 310 },
      { sign: '', text: `Light ${name('creamy_sauce')}` },
    ]);
  });

  it('shows a substitution as a minus and a plus, the price on the plus', () => {
    const l = line('pizza_combination', [
      mod('bacon', 'SUBSTITUTE', 'WHOLE', { replacesModifierId: 'sausage' }),
    ]);
    const blocks = ticketDetail(
      view,
      l,
      priced(l, [comp('SUBSTITUTION', 'bacon', 'SUBSTITUTE', 120)]),
    );
    expect(blocks?.[0]?.changes).toEqual([
      { sign: '-', text: name('sausage') },
      { sign: '+', text: name('bacon'), cents: 120 },
    ]);
    expect(blocks?.[0]?.ingredients).not.toContain(name('sausage'));
  });

  it('shows a one-half topping on a plain pizza with its half named', () => {
    const l = line('pizza_combination', [mod('bacon', 'ADD', 'LEFT')]);
    const blocks = ticketDetail(
      view,
      l,
      priced(l, [comp('MODIFIER', 'bacon', 'ADD', 155, 'LEFT')]),
    );
    expect(blocks).toHaveLength(1);
    expect(blocks?.[0]?.changes).toEqual([
      { sign: '+', text: `${name('bacon')} (left)`, cents: 155 },
    ]);
  });

  describe('half and half', () => {
    const half = (extra: Partial<CartLine> = {}): CartLine =>
      line('pizza_cheese', [], {
        sections: {
          style: 'HALVES',
          parts: [
            {
              portion: 'LEFT',
              itemId: 'pizza_combination',
              modifiers: [mod('mushroom', 'REMOVE', 'LEFT')],
            },
            {
              portion: 'RIGHT',
              itemId: 'pizza_italian_delight',
              modifiers: [mod('bacon', 'ADD', 'RIGHT')],
            },
          ],
        },
        ...extra,
      });

    it('lists a whole-pizza change under each half with half its price, no whole block', () => {
      const l = half({ modifiers: [mod('pepperoni', 'EXTRA')] });
      const blocks = ticketDetail(
        view,
        l,
        priced(l, [
          comp('MODIFIER', 'mushroom', 'REMOVE', 0, 'LEFT'),
          comp('MODIFIER', 'bacon', 'ADD', 155, 'RIGHT'),
          comp('MODIFIER', 'pepperoni', 'EXTRA', 310, 'WHOLE'),
        ]),
      );
      expect(blocks?.map((b) => b.heading)).toEqual([
        'Left half: Combination',
        'Right half: Italian Delight',
      ]);
      expect(blocks?.[0]?.ingredients).toEqual(
        recipeOf('pizza_combination').filter((n) => n !== name('mushroom')),
      );
      expect(blocks?.[0]?.changes).toEqual([
        { sign: '-', text: name('mushroom') },
        { sign: '+', text: `Extra ${name('pepperoni')}`, cents: 155 },
      ]);
      expect(blocks?.[1]?.ingredients).toEqual(recipeOf('pizza_italian_delight'));
      expect(blocks?.[1]?.changes).toEqual([
        { sign: '+', text: name('bacon'), cents: 155 },
        { sign: '+', text: `Extra ${name('pepperoni')}`, cents: 155 },
      ]);
    });

    it('puts the odd cent of a whole-pizza price on the first half, so the halves add up', () => {
      const l = half({ modifiers: [mod('pepperoni', 'ADD')] });
      const blocks = ticketDetail(view, l, priced(l, [comp('MODIFIER', 'pepperoni', 'ADD', 265)]));
      const cents = blocks?.map((b) => b.changes.find((c) => c.text === name('pepperoni'))?.cents);
      expect(cents).toEqual([133, 132]);
      expect(shareOf(310, 0, 3) + shareOf(310, 1, 3) + shareOf(310, 2, 3)).toBe(310);
      expect([0, 1, 2, 3].map((i) => shareOf(310, i, 4))).toEqual([79, 77, 77, 77]);
    });

    it('lists whole-pizza adds in the order added, after each half own rows', () => {
      const l = half({ modifiers: [mod('pepperoni', 'ADD'), mod('mushroom', 'ADD')] });
      const blocks = ticketDetail(
        view,
        l,
        priced(l, [
          comp('MODIFIER', 'mushroom', 'REMOVE', 0, 'LEFT'),
          comp('MODIFIER', 'bacon', 'ADD', 155, 'RIGHT'),
          comp('MODIFIER', 'pepperoni', 'ADD', 310),
          comp('MODIFIER', 'mushroom', 'ADD', 310),
        ]),
      );
      expect(blocks?.[0]?.changes).toEqual([
        { sign: '-', text: name('mushroom') },
        { sign: '+', text: name('pepperoni'), cents: 155 },
        { sign: '+', text: name('mushroom'), cents: 155 },
      ]);
      expect(blocks?.[1]?.changes).toEqual([
        { sign: '+', text: name('bacon'), cents: 155 },
        { sign: '+', text: name('pepperoni'), cents: 155 },
        { sign: '+', text: name('mushroom'), cents: 155 },
      ]);
    });

    it('lists a whole-pizza removal and substitution under every half', () => {
      const l = half({
        modifiers: [
          mod('sausage', 'REMOVE'),
          mod('bacon', 'SUBSTITUTE', 'WHOLE', { replacesModifierId: 'ham' }),
        ],
      });
      const blocks = ticketDetail(
        view,
        l,
        priced(l, [
          comp('MODIFIER', 'sausage', 'REMOVE', 0),
          comp('SUBSTITUTION', 'bacon', 'SUBSTITUTE', 120),
        ]),
      );
      expect(blocks?.map((b) => b.heading)).toEqual([
        'Left half: Combination',
        'Right half: Italian Delight',
      ]);
      expect(blocks?.[0]?.changes).toEqual([
        { sign: '-', text: name('sausage') },
        { sign: '-', text: name('ham') },
        { sign: '+', text: name('bacon'), cents: 60 },
      ]);
      expect(blocks?.[1]?.changes).toEqual([
        { sign: '-', text: name('sausage') },
        { sign: '-', text: name('ham') },
        { sign: '+', text: name('bacon'), cents: 60 },
      ]);
      expect(blocks?.[0]?.ingredients).not.toContain(name('sausage'));
      expect(blocks?.[1]?.ingredients).not.toContain(name('sausage'));
    });

    it('does the same for thirds', () => {
      const l = line('pizza_cheese', [mod('pepperoni', 'ADD')], {
        sections: {
          style: 'THIRDS',
          parts: [
            { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
            { portion: 'MIDDLE', itemId: 'pizza_italian_delight', modifiers: [] },
            { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [] },
          ],
        },
      });
      const blocks = ticketDetail(view, l, priced(l, [comp('MODIFIER', 'pepperoni', 'ADD', 310)]));
      expect(blocks).toHaveLength(3);
      expect(blocks?.map((b) => b.changes)).toEqual([
        [{ sign: '+', text: name('pepperoni'), cents: 104 }],
        [{ sign: '+', text: name('pepperoni'), cents: 103 }],
        [{ sign: '+', text: name('pepperoni'), cents: 103 }],
      ]);
    });

    it('does the same for an unpriced draft line, with no prices', () => {
      const l = half({ modifiers: [mod('pepperoni', 'ADD')] });
      const blocks = ticketDetail(view, l, undefined);
      expect(blocks).toHaveLength(2);
      expect(blocks?.[0]?.changes.at(-1)).toEqual({ sign: '+', text: name('pepperoni') });
      expect(blocks?.[1]?.changes.at(-1)).toEqual({ sign: '+', text: name('pepperoni') });
    });

    it('has no whole-pizza block when nothing is on the whole pizza', () => {
      const l = half();
      const blocks = ticketDetail(view, l, priced(l, []));
      expect(blocks?.map((b) => b.heading)).toEqual([
        'Left half: Combination',
        'Right half: Italian Delight',
      ]);
    });

    it('shows a zero from the hub as no price (never works out a share itself)', () => {
      const l = half();
      const blocks = ticketDetail(
        view,
        l,
        priced(l, [comp('MODIFIER', 'bacon', 'ADD', 0, 'RIGHT')]),
      );
      expect(blocks?.[1]?.changes).toEqual([{ sign: '+', text: name('bacon') }]);
    });
  });

  it('lists a build-your-own pizza toppings as plus lines with prices', () => {
    const l = line('pizza_cheese', [mod('pepperoni', 'ADD'), mod('mushroom', 'ADD', 'RIGHT')]);
    const blocks = ticketDetail(
      view,
      l,
      priced(l, [
        comp('MODIFIER', 'pepperoni', 'ADD', 310),
        comp('MODIFIER', 'mushroom', 'ADD', 155, 'RIGHT'),
      ]),
    );
    expect(blocks).toEqual([
      {
        ingredients: [],
        changes: [
          { sign: '+', text: name('pepperoni'), cents: 310 },
          { sign: '+', text: `${name('mushroom')} (right)`, cents: 155 },
        ],
      },
    ]);
  });

  it('leaves a group default with no charge out of the changes', () => {
    const l = line('pizza_combination');
    const blocks = ticketDetail(view, l, priced(l, [comp('INCLUDED', 'creamy_sauce', 'ADD', 0)]));
    expect(blocks?.[0]?.changes).toEqual([]);
  });

  it('has no detail for a non-pizza line', () => {
    const l: CartLine = {
      lineId: 'l-2',
      itemId: 'breadsticks',
      variantId: 'regular',
      quantity: 1,
      modifiers: [],
    };
    expect(ticketDetail(view, l, priced(l, []))).toBeUndefined();
  });

  it('names an unpriced draft line from the menu, with no prices at all', () => {
    const l = line('pizza_combination', [mod('mushroom', 'REMOVE'), mod('bacon', 'ADD')]);
    const blocks = ticketDetail(view, l, undefined);
    expect(blocks?.[0]?.changes).toEqual([
      { sign: '-', text: name('mushroom') },
      { sign: '+', text: name('bacon') },
    ]);
    expect(blocks?.[0]?.ingredients).not.toContain(name('mushroom'));
  });

  it('names the halves of an unpriced half and half from the menu', () => {
    const l = line('pizza_cheese', [], {
      sections: {
        style: 'HALVES',
        parts: [
          { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
          {
            portion: 'RIGHT',
            itemId: 'pizza_italian_delight',
            modifiers: [mod('bacon', 'ADD', 'RIGHT')],
          },
        ],
      },
    });
    const blocks = ticketDetail(view, l, undefined);
    expect(blocks?.map((b) => b.heading)).toEqual([
      'Left half: Combination',
      'Right half: Italian Delight',
    ]);
    expect(blocks?.[1]?.changes).toEqual([{ sign: '+', text: name('bacon') }]);
  });
});
