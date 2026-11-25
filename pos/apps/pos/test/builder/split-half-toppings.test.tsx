import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CartLineSchema, type CartLine } from '@cassidys/contracts';
import { PizzaBuilder } from '../../src/builder';
import { fakeQuote, item, menu, mod } from './harness';

/**
 * Owner, 2026-11-25 (note 1): "When i did half and half for a byo it defaulted to both halves
 * having that same topping, and wouldn't let me subtract anything." His ticket read "Left half:
 * Cheese Pizza + Pepperoni" and "Right half: Cheese Pizza + Pepperoni", and with "Left half"
 * chosen the Minus grid ("On this pizza: tap one to take it off") was empty.
 *
 * Wanted: on a split build-your-own, a topping tapped with "Left half" chosen goes on the left
 * half only; a topping put on the whole pizza before the split shows on each half and comes
 * off one half alone; "On this pizza" lists what is on the chosen section; Minus works on a half.
 *
 * The builder beside the ticket (the order screen's Pizza tab), tapped as he tapped it.
 */
const pressed = (button: HTMLElement) => button.getAttribute('aria-pressed');
const starts = (text: string) =>
  new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z])`);

function open() {
  const fake = fakeQuote();
  const onDone = vi.fn<(line: CartLine) => void>();
  render(
    <PizzaBuilder
      menu={menu}
      item={item('pizza_cheese')}
      quote={fake.quote}
      onDone={onDone}
      onCancel={vi.fn()}
      embedded
      chooseSizeFirst
    />,
  );
  const builder = within(screen.getByRole('region', { name: 'Pizza builder' }));
  const band = () => builder.getByRole('region', { name: 'Specialties' });
  const ingredients = () => builder.getByRole('region', { name: 'Ingredients' });
  const action = (name: RegExp) =>
    within(builder.getByRole('group', { name: 'Pizza actions' })).getByRole<HTMLButtonElement>(
      'button',
      { name },
    );
  /** An ingredient tile by its spoken name, on whichever page of the grid it is. */
  const find = (name: string | RegExp): HTMLButtonElement | null => {
    const here = () => within(ingredients()).queryByRole<HTMLButtonElement>('button', { name });
    const turn = (arrow: RegExp): boolean => {
      const button = within(ingredients()).queryByRole('button', { name: arrow });
      if (button !== null) fireEvent.click(button);
      return button !== null;
    };
    while (turn(/^Back to ingredients/));
    for (;;) {
      const found = here();
      if (found !== null) return found;
      if (!turn(/^More ingredients/)) return null;
    }
  };
  const topping = (name: string | RegExp): HTMLButtonElement => {
    const found = find(name);
    if (found === null) throw new Error(`no ingredient "${String(name)}" on any page`);
    return found;
  };
  return {
    ingredients,
    action,
    find,
    topping,
    title: () => within(ingredients()).queryByText(/^On this pizza|^Ingredients/)?.textContent,
    size: (name: string) => {
      const first = within(builder.getByRole('group', { name: 'Sizes' })).getAllByRole('button', {
        name: starts(name),
      })[0];
      if (first === undefined) throw new Error(`no size ${name}`);
      fireEvent.click(first);
    },
    /** A tile of the Specialties band: "Whole pizza", "Left half", "Right half". */
    tap: (name: string) => {
      fireEvent.click(within(band()).getByRole('button', { name: starts(name) }));
    },
    halves: () => {
      fireEvent.click(action(/^Split/));
      fireEvent.click(
        within(builder.getByRole('region', { name: 'Split' })).getByRole('button', {
          name: 'Halves',
        }),
      );
    },
    minus: () => {
      fireEvent.click(action(/^Minus/));
    },
    next: async (): Promise<CartLine> => {
      await waitFor(() => {
        if (action(/^Next/).disabled) throw new Error('Next is still disabled');
      });
      fireEvent.click(action(/^Next/));
      const line = onDone.mock.calls[0]?.[0];
      if (line === undefined) throw new Error('onDone was not called');
      return line;
    },
  };
}

describe('note 1: toppings on the halves of a split build-your-own', () => {
  it('whole, then split: pepperoni shows on each half and comes off the left half alone (Minus)', async () => {
    const ui = open();
    ui.size('Large');
    fireEvent.click(ui.topping(/^Pepperoni/));
    expect(ui.topping('Pepperoni, on the whole pizza')).toBeTruthy();
    ui.halves();
    // The split lands on the left half, as in his photo.
    ui.tap('Left half');

    // The left half shows the pepperoni it has.
    expect(pressed(ui.topping('Pepperoni, on this section'))).toBe('true');

    // Minus lists it, and a tap takes it off the left half only.
    ui.minus();
    expect(ui.title()).toBe('On this pizza: tap one to take it off');
    fireEvent.click(ui.topping('Pepperoni, on this section'));
    expect(ui.find(/^Pepperoni/)).toBeNull();
    ui.minus();
    expect(pressed(ui.topping(/^Pepperoni/))).toBe('false');

    ui.tap('Right half');
    expect(pressed(ui.topping('Pepperoni, on this section'))).toBe('true');

    const line = await ui.next();
    expect(line.modifiers).toEqual([]);
    expect(line.sections?.parts).toEqual([
      { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [] },
      { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [mod('pepperoni')] },
    ]);
    expect(CartLineSchema.safeParse(line).success).toBe(true);
  });

  it('whole, then split: a plain tap on the left half takes it off there too', async () => {
    const ui = open();
    ui.size('Large');
    fireEvent.click(ui.topping(/^Pepperoni/));
    ui.halves();
    ui.tap('Left half');
    fireEvent.click(ui.topping('Pepperoni, on this section'));
    expect(pressed(ui.topping(/^Pepperoni/))).toBe('false');
    // A second tap puts it back on the left half: on both halves again, nothing doubled.
    fireEvent.click(ui.topping(/^Pepperoni/));
    expect(pressed(ui.topping('Pepperoni, on this section'))).toBe('true');
    const line = await ui.next();
    expect(line.modifiers).toEqual([]);
    expect(line.sections?.parts).toEqual([
      { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [mod('pepperoni')] },
      { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [mod('pepperoni')] },
    ]);
  });

  it('split, then add: a topping tapped on the left half goes on the left half only', async () => {
    const ui = open();
    ui.size('Large');
    ui.halves();
    ui.tap('Left half');
    fireEvent.click(ui.topping(/^Pepperoni/));
    expect(pressed(ui.topping('Pepperoni, on this section'))).toBe('true');

    ui.minus();
    expect(ui.title()).toBe('On this pizza: tap one to take it off');
    expect(ui.topping('Pepperoni, on this section')).toBeTruthy();
    ui.minus();

    ui.tap('Right half');
    expect(pressed(ui.topping(/^Pepperoni/))).toBe('false');
    ui.minus();
    expect(ui.find(/^Pepperoni/)).toBeNull();
    ui.minus();

    const line = await ui.next();
    expect(line.modifiers).toEqual([]);
    expect(line.sections?.parts).toEqual([
      { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [mod('pepperoni')] },
      { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [] },
    ]);
  });

  it('split, then add on the left half with Minus on: still the left half only', async () => {
    const ui = open();
    ui.size('Large');
    ui.halves();
    ui.tap('Left half');
    fireEvent.click(ui.topping(/^Mushroom/));
    ui.minus();
    fireEvent.click(ui.topping('Mushroom, on this section'));
    expect(ui.find(/^Mushroom/)).toBeNull();
    ui.minus();
    const line = await ui.next();
    expect(line.sections?.parts.map((p) => p.modifiers)).toEqual([[], []]);
  });
});
