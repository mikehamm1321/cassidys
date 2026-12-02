import { describe, expect, it } from 'vitest';
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { CartLine } from '@cassidys/contracts';
import { LONG_PRESS_MS } from '../../src/builder';
import { hold, mod, renderBuilder } from './harness';

const pressed = (button: HTMLElement) => button.getAttribute('aria-pressed') === 'true';

describe('PizzaBuilder interactions', () => {
  it('cycles a whole-pizza topping WHOLE → LEFT → RIGHT → off (BLUEPRINT §13.4)', async () => {
    const ui = renderBuilder('pizza_cheese');
    ui.tap('Pepperoni');
    expect(ui.topping('Pepperoni').getAttribute('aria-label')).toBe(
      'Pepperoni, on the whole pizza',
    );
    await waitFor(() => {
      expect(ui.fake.last().modifiers).toEqual([mod('pepperoni')]);
    });
    ui.tap('Pepperoni');
    expect(ui.topping('Pepperoni').getAttribute('aria-label')).toBe('Pepperoni, on the left half');
    ui.tap('Pepperoni');
    expect(ui.topping('Pepperoni').getAttribute('aria-label')).toBe('Pepperoni, on the right half');
    await waitFor(() => {
      expect(ui.fake.last().modifiers).toEqual([mod('pepperoni', 'ADD', 'RIGHT')]);
    });
    ui.tap('Pepperoni');
    expect(ui.topping('Pepperoni').getAttribute('aria-label')).toBe('Pepperoni');
    expect(pressed(ui.topping('Pepperoni'))).toBe(false);
  });

  it('inside a section a tap only toggles; the section carries the portion', () => {
    const ui = renderBuilder('pizza_cheese');
    ui.split('Halves');
    ui.tap('Mushroom');
    expect(ui.topping('Mushroom').getAttribute('aria-label')).toBe('Mushroom, on this section');
    ui.tap('Mushroom');
    expect(ui.topping('Mushroom').getAttribute('aria-label')).toBe('Mushroom');
  });

  it('long-press opens the sheet and Extra sets the EXTRA action', async () => {
    const ui = renderBuilder('pizza_cheese');
    const wrapper = ui.topping('Pepperoni').closest('.pb-topping');
    if (wrapper === null) throw new Error('topping wrapper missing');
    fireEvent.pointerDown(wrapper, { button: 0, pointerType: 'touch' });
    // Flush the timer-driven React update before releasing the pointer/asserting the sheet.
    await act(async () => {
      await hold(LONG_PRESS_MS + 50);
    });
    fireEvent.pointerUp(wrapper);
    const dialog = screen.getByRole('dialog', { name: 'Pepperoni' });
    expect(within(dialog).getByText('Not on this pizza')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Extra' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(ui.topping('Pepperoni').getAttribute('aria-label')).toBe(
      'Pepperoni, extra on the whole pizza',
    );
    const line = await ui.finish();
    expect(line.modifiers).toEqual([mod('pepperoni', 'EXTRA')]);
  });

  it('a short press is an ordinary tap; the "…" button opens the same sheet for mouse users', async () => {
    const ui = renderBuilder('pizza_cheese');
    const wrapper = ui.topping('Pepperoni').closest('.pb-topping');
    if (wrapper === null) throw new Error('topping wrapper missing');
    fireEvent.pointerDown(wrapper, { button: 0, pointerType: 'touch' });
    await hold(50);
    fireEvent.pointerUp(wrapper);
    fireEvent.click(ui.topping('Pepperoni'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(pressed(ui.topping('Pepperoni'))).toBe(true);
    ui.more('Mushroom', 'Light');
    expect(ui.topping('Mushroom').getAttribute('aria-label')).toBe(
      'Mushroom, light on the whole pizza',
    );
  });

  it('Personal pizzas hide the split picker', () => {
    const ui = renderBuilder('pizza_cheese');
    expect(screen.getByRole('group', { name: 'Split' })).toBeTruthy();
    ui.size('Personal');
    expect(screen.queryByRole('group', { name: 'Split' })).toBeNull();
    expect(screen.getByText('Personal pizzas are sold whole')).toBeTruthy();
  });

  it('switching a split pizza to Personal collapses it to the first section with a note', async () => {
    const ui = renderBuilder('pizza_cheese');
    ui.split('Halves');
    ui.pizza('Hawaiian');
    ui.size('Personal');
    expect(screen.getByRole('status', { name: 'Notices' }).textContent).toContain(
      'Personal pizzas are sold whole',
    );
    const line = await ui.finish();
    expect(line.sections).toBeUndefined();
    expect(line.itemId).toBe('pizza_hawaiian');
    expect(line.variantId).toBe('personal');
  });

  it('switching to Small drops strawberries with a note and keeps the other toppings', async () => {
    const ui = renderBuilder('pizza_cheese');
    ui.tap('Strawberries');
    ui.tap('Pepperoni');
    ui.size('Small');
    expect(screen.getByRole('status', { name: 'Notices' }).textContent).toContain(
      'Strawberries is not offered on Small; removed.',
    );
    expect(
      within(screen.getByRole('group', { name: 'Toppings' })).queryByRole('button', {
        name: /^Strawberries/,
      }),
    ).toBeNull();
    const line = await ui.finish();
    expect(line.variantId).toBe('small');
    expect(line.modifiers).toEqual([mod('pepperoni')]);
  });

  // 108d14e, changed by the owner's note 1 of 2026-11-25: the half shows the whole pizza's
  // topping as on it, and a tap there takes it off that half only, with a note.
  it('a topping on the whole pizza tapped on a half comes off that half only, with a note', async () => {
    const ui = renderBuilder('pizza_cheese');
    ui.split('Halves');
    ui.section('Whole');
    ui.tap('Pepperoni');
    ui.section('Left half');
    expect(ui.topping('Pepperoni, on this section')).toBeTruthy();
    ui.tap('Pepperoni');
    expect(screen.getByRole('status', { name: 'Notices' }).textContent).toContain(
      'Only the left half changed; Pepperoni stays on the right half.',
    );
    const line = await ui.finish();
    expect(line.modifiers).toEqual([]);
    expect(line.sections?.parts).toEqual([
      { portion: 'LEFT', itemId: 'pizza_cheese', modifiers: [] },
      { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [mod('pepperoni')] },
    ]);
  });

  it('a whole specialty with "no olives" emits a REMOVE modifier and keeps the specialty as the item', async () => {
    const ui = renderBuilder('pizza_combination');
    expect(ui.topping('Black Olives').getAttribute('aria-label')).toBe('Black Olives, included');
    ui.tap('Black Olives');
    expect(ui.topping('Black Olives').getAttribute('aria-label')).toBe('Black Olives, removed');
    expect(within(ui.topping('Black Olives')).getByText('NO')).toBeTruthy();
    const line = await ui.finish();
    expect(line).toEqual({
      itemId: 'pizza_combination',
      variantId: 'large',
      quantity: 1,
      modifiers: [mod('black_olives', 'REMOVE')],
    });
  });

  it('priced whole-pizza options show their add-on and non-default choices are emitted', async () => {
    const ui = renderBuilder('pizza_cheese');
    const crust = within(screen.getByRole('group', { name: 'Crust' }));
    expect(pressed(crust.getByRole('button', { name: /^Regular crust/ }))).toBe(true);
    expect(crust.getByRole('button', { name: /^Pan crust\s?\+\$3\.10$/ })).toBeTruthy();
    ui.option('Crust', 'Pan crust');
    ui.size('Small');
    expect(crust.getByRole('button', { name: /^Pan crust\s?\+\$1\.80$/ })).toBeTruthy();
    const line = await ui.finish();
    expect(line.modifiers).toEqual([mod('crust_pan')]);
  });

  it('ignores modified or repeated quantity/add keys and lets the topping sheet own Escape', async () => {
    const ui = renderBuilder('pizza_cheese');
    await waitFor(() => {
      expect(ui.doneButton().disabled).toBe(false);
    });
    for (const extra of [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { repeat: true },
    ]) {
      fireEvent.keyDown(ui.root, { key: '8', ...extra });
      fireEvent.keyDown(ui.root, { key: 'Enter', ...extra });
    }
    expect(within(ui.root).getByLabelText('Quantity', { selector: 'output' }).textContent).toBe(
      '1',
    );
    expect(ui.onDone).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'More for Pepperoni' }));
    const sheet = screen.getByRole('dialog');
    fireEvent.keyDown(sheet, { key: 'Escape' });
    expect(ui.onCancel).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('leaves repeated digits and Enter in a pizza note to the text field', () => {
    const ui = renderBuilder('pizza_cheese');
    const note = within(ui.root).getByRole('textbox');
    for (const key of ['8', 'Enter']) {
      expect(fireEvent.keyDown(note, { key, repeat: true, cancelable: true })).toBe(true);
    }
    expect(ui.onDone).not.toHaveBeenCalled();
    expect(within(ui.root).getByLabelText('Quantity', { selector: 'output' }).textContent).toBe(
      '1',
    );
  });

  it('Esc cancels; Enter is Done only once the price is ok; digits set the quantity', async () => {
    const ui = renderBuilder('pizza_cheese');
    fireEvent.keyDown(ui.root, { key: 'Enter' });
    expect(ui.onDone).not.toHaveBeenCalled();
    fireEvent.keyDown(ui.root, { key: '1' });
    fireEvent.keyDown(ui.root, { key: '2' });
    expect(screen.getByRole('status', { name: 'Quantity' }).textContent).toBe('12');
    fireEvent.click(screen.getByRole('button', { name: 'More' }));
    expect(screen.getByRole('status', { name: 'Quantity' }).textContent).toBe('13');
    await waitFor(() => {
      if (ui.doneButton().disabled) throw new Error('still pricing');
    });
    expect(screen.getByRole('status', { name: 'Line total' }).textContent).toBe('$324.87');
    fireEvent.keyDown(ui.root, { key: 'Enter' });
    expect(ui.onDone).toHaveBeenCalledTimes(1);
    expect(ui.onDone.mock.calls[0]?.[0]?.quantity).toBe(13);
    fireEvent.keyDown(ui.root, { key: 'Escape' });
    expect(ui.onCancel).toHaveBeenCalledTimes(1);
  });

  it('quotes the current line after each change, shows the breakdown, and a failed quote disables Done', async () => {
    const ui = renderBuilder('pizza_cheese', {
      failWhen: (line) =>
        line.modifiers.some((m) => m.modifierId === 'anchovies') ? 'No anchovies today' : null,
    });
    await waitFor(() => {
      expect(screen.getByRole('status', { name: 'Unit price' }).textContent).toBe('$24.99');
    });
    const breakdown = within(screen.getByRole('list', { name: 'Price breakdown' }));
    expect(breakdown.getByText('Pepperoni').parentElement?.textContent).toBe('Pepperoni$3.10');
    expect(breakdown.getByText('Regular crust').parentElement?.className).toBe('pb-component-free');

    ui.tap('Anchovies');
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe('No anchovies today');
    });
    expect(ui.doneButton().disabled).toBe(true);
    fireEvent.keyDown(ui.root, { key: 'Enter' });
    expect(ui.onDone).not.toHaveBeenCalled();
    expect(ui.fake.last().modifiers).toEqual([mod('anchovies')]);

    ui.more('Anchovies', 'Take off');
    expect(ui.topping('Anchovies').getAttribute('aria-label')).toBe('Anchovies');
    await waitFor(() => {
      if (ui.doneButton().disabled) throw new Error('still disabled');
    });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(ui.fake.last().modifiers).toEqual([]);
    // Debounced: four taps did not mean four quotes.
    expect(ui.fake.lines.length).toBeLessThanOrEqual(3);
  });

  it('editing an initial line restores every control and round-trips it unchanged', async () => {
    const initial: CartLine = {
      lineId: 'line-7',
      itemId: 'pizza_cheese',
      variantId: 'large',
      quantity: 3,
      modifiers: [mod('crust_pan'), mod('extra_cheese')],
      sections: {
        style: 'HALVES',
        parts: [
          { portion: 'LEFT', itemId: 'pizza_combination', modifiers: [mod('mushroom', 'EXTRA')] },
          { portion: 'RIGHT', itemId: 'pizza_cheese', modifiers: [mod('pepperoni')] },
        ],
      },
      note: 'Well done',
    };
    const ui = renderBuilder('pizza_cheese', { initial });
    const sizes = within(screen.getByRole('group', { name: 'Size' }));
    expect(pressed(sizes.getByRole('button', { name: /^Large/ }))).toBe(true);
    expect(
      pressed(
        within(screen.getByRole('group', { name: 'Crust' })).getByRole('button', {
          name: /^Pan crust/,
        }),
      ),
    ).toBe(true);
    expect(
      pressed(
        within(screen.getByRole('group', { name: 'Cheese' })).getByRole('button', {
          name: /^Extra cheese/,
        }),
      ),
    ).toBe(true);
    expect(
      pressed(
        within(screen.getByRole('group', { name: 'Split' })).getByRole('button', {
          name: 'Halves',
        }),
      ),
    ).toBe(true);
    const sections = within(screen.getByRole('group', { name: 'Section' }));
    expect(sections.getByRole('button', { name: /^Left half\s?Combination$/ })).toBeTruthy();
    expect(sections.getByRole('button', { name: /^Right half\s?Cheese Pizza$/ })).toBeTruthy();
    expect(ui.topping('Mushroom').getAttribute('aria-label')).toBe(
      'Mushroom, extra on this section',
    );
    ui.section('Right half');
    expect(ui.topping('Pepperoni').getAttribute('aria-label')).toBe('Pepperoni, on this section');
    expect(screen.getByRole('status', { name: 'Quantity' }).textContent).toBe('3');
    expect(screen.getByLabelText<HTMLTextAreaElement>('Note').value).toBe('Well done');
    const line = await ui.finish();
    expect(line).toEqual(initial);
  });

  it('changing the split style keeps sections by position and tells the cashier what was dropped', () => {
    const ui = renderBuilder('pizza_combination');
    ui.split('Thirds');
    ui.section('Third 2');
    ui.pizza('Hawaiian');
    ui.section('Third 3');
    ui.pizza('Cheese Pizza');
    ui.split('Halves');
    const sections = within(screen.getByRole('group', { name: 'Section' }));
    expect(sections.getByRole('button', { name: /^Left half\s?Combination$/ })).toBeTruthy();
    expect(sections.getByRole('button', { name: /^Right half\s?Hawaiian$/ })).toBeTruthy();
    expect(screen.getByRole('status', { name: 'Notices' }).textContent).toContain(
      '1 section was dropped.',
    );
    ui.split('Whole');
    expect(screen.getByRole('heading', { name: 'Large Combination' })).toBeTruthy();
  });
});
