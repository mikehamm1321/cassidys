import { describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { CartLineSchema, type CartLine, type MenuDocument } from '@cassidys/contracts';
import { PizzaBuilder } from '../../src/builder';
import { fakeQuote, menu, mod, renderBuilder } from './harness';

/**
 * Owner, 2026-11-23, taking an order on a second computer: "When selecting half and half on
 * the pizza it didn't let me de select the combo on one half, it defaulted to half combo half
 * combo and only let me select other specialties."
 *
 * The builder beside the ticket (the order screen's Pizza tab), tapped as he tapped it. The
 * specialty tile is a toggle: a tap on the one that is chosen takes it off, and the section
 * is the plain pizza, as the Cheese Pizza tile leaves it.
 */
const SEVEN = [
  'Salami',
  'Pepperoni',
  'Mushroom',
  'Bell Pepper',
  'Black Olives',
  'Linguica',
  'Sausage',
] as const;

const pressed = (button: HTMLElement) => button.getAttribute('aria-pressed');
/** Tile names run label and detail together ("Combination$41.49"): the label, then anything. */
const starts = (text: string) =>
  new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z])`);

interface OpenOptions {
  initial?: CartLine;
  locked?: boolean;
  doc?: MenuDocument;
  itemId?: string;
}

function open(options: OpenOptions = {}) {
  const doc = options.doc ?? menu;
  const tapped = doc.items.find((i) => i.id === (options.itemId ?? 'pizza_cheese'));
  if (tapped === undefined) throw new Error('no such pizza in the test menu');
  const fake = fakeQuote();
  const onDone = vi.fn<(line: CartLine) => void>();
  render(
    <PizzaBuilder
      menu={doc}
      item={tapped}
      {...(options.initial === undefined ? {} : { initial: options.initial })}
      {...(options.locked === true ? { lockedTo: { sizeKeys: ['personal'] } } : {})}
      quote={fake.quote}
      onDone={onDone}
      onCancel={vi.fn()}
      embedded
      chooseSizeFirst
    />,
  );
  const root = screen.getByRole('region', { name: 'Pizza builder' });
  const builder = within(root);
  const band = () => builder.getByRole('region', { name: 'Specialties' });
  const ingredients = () => builder.getByRole('region', { name: 'Ingredients' });
  const action = (name: RegExp) =>
    within(builder.getByRole('group', { name: 'Pizza actions' })).getByRole<HTMLButtonElement>(
      'button',
      { name },
    );
  /** A tile of the Specialties band: a section ("Right half") or a pizza ("Combination"). */
  const tile = (name: string) =>
    within(band()).getByRole<HTMLButtonElement>('button', { name: starts(name) });
  /** An ingredient tile by its spoken name, turning the grid's pages to it as a cashier would. */
  const topping = (name: string): HTMLButtonElement => {
    const find = () => within(ingredients()).queryByRole<HTMLButtonElement>('button', { name });
    const turn = (arrow: RegExp): boolean => {
      const button = within(ingredients()).queryByRole('button', { name: arrow });
      if (button !== null) fireEvent.click(button);
      return button !== null;
    };
    let found = find();
    if (found !== null) return found;
    while (turn(/^Back to ingredients/));
    for (;;) {
      found = find();
      if (found !== null) return found;
      if (!turn(/^More ingredients/)) throw new Error(`no ingredient "${name}" on any page`);
    }
  };
  /** Every ingredient tile on every page, as "name|pressed", then back to the first page. */
  const everyIngredient = (): string[] => {
    const read = () =>
      within(ingredients())
        .getAllByRole('button')
        .filter((b) => !b.classList.contains('ui-paged-arrow'))
        .map((b) => `${b.getAttribute('aria-label') ?? b.textContent}|${String(pressed(b))}`);
    const all = read();
    let turned = 0;
    for (;;) {
      const more = within(ingredients()).queryByRole('button', { name: /^More ingredients/ });
      if (more === null) break;
      fireEvent.click(more);
      turned += 1;
      all.push(...read());
    }
    for (; turned > 0; turned -= 1)
      fireEvent.click(within(ingredients()).getByRole('button', { name: /^Back to ingredients/ }));
    return all;
  };
  return {
    root,
    builder,
    fake,
    onDone,
    band,
    ingredients,
    action,
    tile,
    topping,
    everyIngredient,
    heading: () => builder.getByRole('heading', { level: 2 }).textContent,
    /** The regular (not pan) tile of a size: the regular row comes first. */
    size: (name: string) => {
      const first = within(builder.getByRole('group', { name: 'Sizes' })).getAllByRole('button', {
        name: starts(name),
      })[0];
      if (first === undefined) throw new Error(`no size ${name}`);
      fireEvent.click(first);
    },
    tap: (name: string) => {
      fireEvent.click(tile(name));
    },
    /** The Split button, then how to split it (as SP-1). */
    split: (style: 'Halves' | 'Thirds' | 'Quarters') => {
      fireEvent.click(action(/^Split/));
      fireEvent.click(
        within(builder.getByRole('region', { name: 'Split' })).getByRole('button', {
          name: style,
        }),
      );
    },
    /** Wait for the price, press Next, return the line handed to the ticket. */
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

/** As the owner: Extra Large, Combination, Split in halves, the right half. */
function ownersHalves() {
  const ui = open();
  ui.size('Extra Large');
  ui.tap('Combination');
  expect(ui.heading()).toBe('Extra Large Combination');
  ui.split('Halves');
  expect(ui.heading()).toBe('Extra Large pizza, halves');
  // As the shop's old system: both halves start as the specialty.
  expect(ui.tile('Left half').textContent).toMatch(/^Left half\s?Combination$/);
  expect(ui.tile('Right half').textContent).toMatch(/^Right half\s?Combination$/);
  ui.tap('Right half');
  expect(pressed(ui.tile('Right half'))).toBe('true');
  expect(pressed(ui.tile('Combination'))).toBe('true');
  return ui;
}

describe('taking a specialty off a half, on the order screen’s builder', () => {
  it('the owner’s order: Extra Large, Combination, Split, right half, Combination again', async () => {
    const ui = ownersHalves();
    expect(ui.topping('Pepperoni, included')).toBeTruthy();

    ui.tap('Combination');

    // He can see that he did: the half's tile says so, and its specialty tile is off.
    expect(ui.tile('Right half').textContent).toMatch(/^Right half\s?Cheese Pizza$/);
    expect(ui.tile('Left half').textContent).toMatch(/^Left half\s?Combination$/);
    expect(pressed(ui.tile('Right half'))).toBe('true');
    expect(pressed(ui.tile('Combination'))).toBe('false');
    expect(pressed(ui.tile('Cheese Pizza'))).toBe('true');
    expect(within(ui.ingredients()).getByText('Ingredients on the right half')).toBeTruthy();
    expect(pressed(ui.topping('Pepperoni'))).toBe('false');
    expect(within(ui.ingredients()).queryByText('Included')).toBeNull();
    // The left half is untouched.
    ui.tap('Left half');
    expect(pressed(ui.tile('Combination'))).toBe('true');
    expect(pressed(ui.topping('Pepperoni, included'))).toBe('true');

    const line = await ui.next();
    expect(line).toEqual({
      itemId: 'pizza_cheese',
      variantId: 'xlarge',
      quantity: 1,
      modifiers: [],
      sections: {
        style: 'HALVES',
        parts: [
          { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
          { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [] },
        ],
      },
    });
    expect(CartLineSchema.safeParse(line).success).toBe(true);
  });

  it('the plain half offers every topping to add, exactly as a build-your-own half does', () => {
    // The control: a build-your-own pizza split in halves, its right half.
    const plain = open();
    plain.size('Extra Large');
    plain.split('Halves');
    plain.tap('Right half');
    const expected = plain.everyIngredient();
    expect(expected).toContain('Pepperoni|false');
    expect(expected.length).toBeGreaterThan(20);
    cleanup();

    const ui = ownersHalves();
    expect(ui.everyIngredient()).not.toEqual(expected);
    ui.tap('Combination');
    expect(ui.everyIngredient()).toEqual(expected);
    // And a tap adds one to that half only.
    fireEvent.click(ui.topping('Pepperoni'));
    expect(ui.topping('Pepperoni, on this section')).toBeTruthy();
  });

  it('toppings he had already taken off by hand leave no "NO" marks behind', async () => {
    const ui = ownersHalves();
    for (const name of SEVEN) fireEvent.click(ui.topping(`${name}, included`));
    expect(within(ui.ingredients()).getAllByText('NO').length).toBeGreaterThan(0);

    ui.tap('Combination');

    expect(ui.tile('Right half').textContent).toMatch(/^Right half\s?Cheese Pizza$/);
    expect(ui.everyIngredient().filter((cell) => /removed|included/.test(cell))).toEqual([]);
    expect(within(ui.ingredients()).queryByText('NO')).toBeNull();
    const line = await ui.next();
    expect(line.sections?.parts).toEqual([
      { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
      { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [] },
    ]);
  });

  it('with Minus lit, as on his screen: nothing of the Combination is left on the half', async () => {
    const ui = ownersHalves();
    fireEvent.click(ui.action(/^Minus/));
    expect(
      within(ui.ingredients()).getByText('On this pizza: tap one to take it off'),
    ).toBeTruthy();
    for (const name of SEVEN) fireEvent.click(ui.topping(`${name}, included`));
    expect(within(ui.ingredients()).getAllByText('NO')).toHaveLength(7);
    expect(ui.topping('White Onion, included')).toBeTruthy();

    ui.tap('Combination');

    expect(ui.tile('Right half').textContent).toMatch(/^Right half\s?Cheese Pizza$/);
    expect(within(ui.ingredients()).queryByText('NO')).toBeNull();
    expect(within(ui.ingredients()).queryByText('Included')).toBeNull();
    // A plain half has nothing to take off: Minus goes out, and the grid offers toppings to
    // add again (lead, after the worker's question: an empty grid would read as a fault).
    expect(pressed(ui.action(/^Minus/))).toBe('false');
    expect(
      within(ui.ingredients()).queryByText('On this pizza: tap one to take it off'),
    ).toBeNull();
    const line = await ui.next();
    expect(line.sections?.parts[1]).toEqual({
      portion: 'RIGHT',
      itemId: 'pizza_cheese',
      modifiers: [],
    });
  });

  it('choosing Cheese Pizza for the half gives the very same pizza', async () => {
    const ui = ownersHalves();
    fireEvent.click(ui.topping('Pepperoni, included')); // no pepperoni
    ui.tap('Cheese Pizza');
    expect(ui.tile('Right half').textContent).toMatch(/^Right half\s?Cheese Pizza$/);
    expect(pressed(ui.tile('Combination'))).toBe('false');
    const cheese = await ui.next();
    cleanup();

    const again = ownersHalves();
    fireEvent.click(again.topping('Pepperoni, included'));
    again.tap('Combination');
    expect(await again.next()).toEqual(cheese);
  });

  it('a second tap puts the specialty back; another specialty still replaces it', () => {
    const ui = ownersHalves();
    ui.tap('Combination');
    expect(ui.tile('Right half').textContent).toMatch(/^Right half\s?Cheese Pizza$/);
    ui.tap('Combination');
    expect(ui.tile('Right half').textContent).toMatch(/^Right half\s?Combination$/);
    expect(pressed(ui.tile('Combination'))).toBe('true');
    ui.tap('Vegetarian Combo');
    expect(ui.tile('Right half').textContent).toMatch(/^Right half\s?Vegetarian Combo$/);
    expect(pressed(ui.tile('Combination'))).toBe('false');
    expect(ui.tile('Left half').textContent).toMatch(/^Left half\s?Combination$/);
  });

  it('keyboard: the tile is a toggle button that keeps the focus, and Space is its own', () => {
    const ui = ownersHalves();
    const combination = ui.tile('Combination');
    expect(combination.tagName).toBe('BUTTON');
    expect(combination.type).toBe('button');
    expect(combination.disabled).toBe(false);
    combination.focus();
    expect(document.activeElement).toBe(combination);
    // The builder takes Enter (Next) and digits; Space is left to the button it is on. A
    // real button turns Space into a click; jsdom does not, so the click is sent here.
    expect(fireEvent.keyDown(combination, { key: ' ', cancelable: true })).toBe(true);
    fireEvent.click(combination);
    expect(pressed(ui.tile('Combination'))).toBe('false');
    expect(pressed(ui.tile('Cheese Pizza'))).toBe('true');
    // Still the same button, still focused: pressing it again puts the specialty back.
    expect(ui.tile('Combination')).toBe(combination);
    expect(document.activeElement).toBe(combination);
    fireEvent.click(combination);
    expect(pressed(combination)).toBe('true');
    expect(pressed(ui.tile('Cheese Pizza'))).toBe('false');
  });

  it('a pizza reopened from the ticket: the right half comes off, the rest stays as saved', async () => {
    const left = {
      portion: 'LEFT' as const,
      itemId: 'pizza_combination',
      modifiers: [mod('mushroom', 'EXTRA')],
    };
    const saved: CartLine = {
      lineId: 'line-9',
      itemId: 'pizza_cheese',
      variantId: 'xlarge',
      quantity: 2,
      modifiers: [mod('crust_pan')],
      sections: {
        style: 'HALVES',
        parts: [
          left,
          {
            portion: 'RIGHT',
            itemId: 'pizza_combination',
            modifiers: SEVEN.map((name) => mod(name.toLowerCase().replace(' ', '_'), 'REMOVE')),
          },
        ],
      },
      note: 'Well done',
    };
    const ui = open({ initial: saved });
    expect(ui.heading()).toBe('Extra Large pizza, halves × 2');
    ui.tap('Right half');
    expect(within(ui.ingredients()).getAllByText('NO').length).toBeGreaterThan(0);
    expect(pressed(ui.tile('Combination'))).toBe('true');
    ui.tap('Combination');
    expect(ui.tile('Right half').textContent).toMatch(/^Right half\s?Cheese Pizza$/);
    expect(ui.tile('Left half').textContent).toMatch(/^Left half\s?Combination$/);
    expect(await ui.next()).toEqual({
      lineId: 'line-9',
      itemId: 'pizza_cheese',
      variantId: 'xlarge',
      quantity: 2,
      modifiers: [mod('crust_pan')],
      sections: {
        style: 'HALVES',
        parts: [left, { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [] }],
      },
      note: 'Well done',
    });
  });
});

describe('the same tap on a whole pizza', () => {
  it('takes the specialty off, and its tile stays in sight on its page', async () => {
    const ui = open();
    ui.size('Medium');
    expect(ui.heading()).toBe('Medium Cheese Pizza');
    // Pesto Chicken is past the first page of specialties.
    let turns = 0;
    while (within(ui.band()).queryByRole('button', { name: /^Pesto Chicken/ }) === null) {
      fireEvent.click(within(ui.band()).getByRole('button', { name: /^More specialties/ }));
      turns += 1;
    }
    expect(turns).toBeGreaterThan(0);
    ui.tap('Pesto Chicken');
    expect(ui.heading()).toBe('Medium Pesto Chicken');
    expect(pressed(ui.tile('Pesto Chicken'))).toBe('true');
    expect(within(ui.ingredients()).getByText('Forced choice: Bacon, pick one')).toBeTruthy();

    ui.tap('Pesto Chicken');

    expect(ui.heading()).toBe('Medium Cheese Pizza');
    // The page did not start over: the tile he tapped is still under his finger, now off.
    expect(pressed(ui.tile('Pesto Chicken'))).toBe('false');
    expect(within(ui.band()).queryByRole('button', { name: /^Cheese Pizza/ })).toBeNull();
    expect(within(ui.ingredients()).queryByText(/Forced choice/)).toBeNull();
    expect(within(ui.ingredients()).getByText('Ingredients')).toBeTruthy();
    expect(await ui.next()).toEqual({
      itemId: 'pizza_cheese',
      variantId: 'medium',
      quantity: 1,
      modifiers: [],
    });
  });

  it('leaves no "NO" behind and keeps a topping that was added (as Cheese Pizza does)', async () => {
    const ui = open();
    ui.size('Large');
    ui.tap('Combination');
    fireEvent.click(ui.topping('Black Olives, included'));
    expect(ui.topping('Black Olives, removed')).toBeTruthy();
    fireEvent.click(ui.topping('Ham'));
    ui.tap('Combination');
    expect(ui.heading()).toBe('Large Cheese Pizza');
    expect(pressed(ui.tile('Combination'))).toBe('false');
    expect(pressed(ui.tile('Cheese Pizza'))).toBe('true');
    expect(ui.everyIngredient().filter((cell) => /removed|included/.test(cell))).toEqual([]);
    expect(await ui.next()).toEqual({
      itemId: 'pizza_cheese',
      variantId: 'large',
      quantity: 1,
      modifiers: [mod('ham')],
    });
  });
});

describe('the full-screen builder gets the same', () => {
  it('a half: the chosen specialty’s tile takes it off', async () => {
    const ui = renderBuilder('pizza_combination');
    ui.split('Halves');
    ui.section('Right half');
    ui.tap('Black Olives'); // no olives on the right half
    ui.pizza('Combination');
    const sections = within(screen.getByRole('group', { name: 'Section' }));
    expect(sections.getByRole('button', { name: /^Left half\s?Combination$/ })).toBeTruthy();
    expect(sections.getByRole('button', { name: /^Right half\s?Cheese Pizza$/ })).toBeTruthy();
    const pizzas = within(screen.getByRole('group', { name: 'Pizza' }));
    expect(pressed(pizzas.getByRole('button', { name: /^Combination/ }))).toBe('false');
    expect(pressed(pizzas.getByRole('button', { name: /^Cheese Pizza/ }))).toBe('true');
    expect(ui.topping('Black Olives').getAttribute('aria-label')).toBe('Black Olives');
    expect(await ui.finish()).toEqual({
      itemId: 'pizza_cheese',
      variantId: 'large',
      quantity: 1,
      modifiers: [],
      sections: {
        style: 'HALVES',
        parts: [
          { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [] },
          { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [] },
        ],
      },
    });
  });

  it('a whole pizza: the same', async () => {
    const ui = renderBuilder('pizza_combination');
    expect(screen.getByRole('heading', { name: 'Large Combination' })).toBeTruthy();
    ui.pizza('Combination');
    expect(screen.getByRole('heading', { name: 'Large Cheese Pizza' })).toBeTruthy();
    expect(await ui.finish()).toEqual({
      itemId: 'pizza_cheese',
      variantId: 'large',
      quantity: 1,
      modifiers: [],
    });
  });
});

describe('where the tap must change nothing', () => {
  it('a builder locked to a lunch special’s slot: one plain tile, and it works as before', async () => {
    const seed: CartLine = {
      itemId: 'pizza_cheese',
      variantId: 'personal',
      quantity: 1,
      modifiers: [],
    };
    const ui = open({ initial: seed, locked: true });
    expect(within(ui.band()).getAllByRole('button')).toHaveLength(1);
    expect(pressed(ui.tile('Cheese Pizza'))).toBe('true');
    expect(ui.action(/^Split/).disabled).toBe(true);
    fireEvent.click(ui.topping('Pepperoni'));
    expect(ui.topping('Pepperoni, on the whole pizza')).toBeTruthy();

    ui.tap('Cheese Pizza');

    expect(within(ui.band()).getAllByRole('button')).toHaveLength(1);
    expect(pressed(ui.tile('Cheese Pizza'))).toBe('true');
    expect(ui.heading()).toBe('Personal Cheese Pizza');
    expect(ui.topping('Pepperoni, on the whole pizza')).toBeTruthy();
    expect(ui.action(/^Split/).disabled).toBe(true);
    expect(await ui.next()).toEqual({
      itemId: 'pizza_cheese',
      variantId: 'personal',
      quantity: 1,
      modifiers: [mod('pepperoni')],
    });
  });

  it('the plain pizza is sold out in the size (Q-80): the specialty stays, with a note', () => {
    const doc: MenuDocument = {
      ...menu,
      items: menu.items.map((i) =>
        i.id === 'pizza_cheese'
          ? {
              ...i,
              variants: i.variants.map((v) =>
                v.sizeKey === 'large' ? { ...v, available: false } : v,
              ),
            }
          : i,
      ),
    };
    // Reopened from the ticket: a Large Combination, on a day the Large Cheese Pizza is off.
    const ui = open({
      doc,
      itemId: 'pizza_combination',
      initial: { itemId: 'pizza_combination', variantId: 'large', quantity: 1, modifiers: [] },
    });
    expect(ui.heading()).toBe('Large Combination');
    expect(ui.tile('Cheese Pizza').disabled).toBe(true);
    ui.tap('Combination');
    expect(ui.heading()).toBe('Large Combination');
    expect(pressed(ui.tile('Combination'))).toBe('true');
    expect(ui.builder.getByRole('status').textContent).toContain(
      'Cheese Pizza is sold out in Large.',
    );
  });
});
