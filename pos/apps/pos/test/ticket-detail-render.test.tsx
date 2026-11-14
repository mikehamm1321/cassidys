import { describe, expect, it } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { PricedOrderSnapshot as OrderSnapshot } from '@cassidys/contracts';
import { Ticket } from '../src/order/Ticket';
import type { TicketLineView } from '../src/order/ticketView';
import { localFromSnapshot } from '../src/sync';
import { draftSnapshot } from './fake-hub';

const noop = () => undefined;

function ticket(lines: TicketLineView[]) {
  const order = localFromSnapshot(draftSnapshot({ type: 'PICKUP' }, 2) as unknown as OrderSnapshot);
  render(
    <Ticket
      order={order}
      lines={lines}
      busy={false}
      sent={false}
      onLine={noop}
      onToggleComplimentary={noop}
      onNote={noop}
      onSend={noop}
      onDone={noop}
      onDiscard={noop}
      onCancelOrder={noop}
    />,
  );
  return screen.getByRole('complementary', { name: 'Ticket' });
}

const base = { lineId: 'l-1', quantity: 1, name: 'Large Combination', priced: undefined };

describe('a pizza line on the ticket', () => {
  it('shows the recipe, minus and plus lines with the hub price, and the half headings', () => {
    const t = ticket([
      {
        ...base,
        modifiers: 'NO MUSHROOM',
        detail: [
          {
            heading: 'Left half: Combination',
            ingredients: ['Salami', 'Pepperoni'],
            changes: [{ sign: '-', text: 'Mushroom' }],
          },
          {
            heading: 'Right half: Italian Delight',
            ingredients: ['Sausage'],
            changes: [{ sign: '+', text: 'Bacon', cents: 310 }],
          },
          { heading: 'Whole pizza', ingredients: [], changes: [{ sign: '', text: 'Light Sauce' }] },
        ],
      },
    ]);
    expect(within(t).getByText('Left half: Combination')).toBeTruthy();
    // Owner, 2026-11-13: one ingredient per line, not a box of text.
    expect(within(t).getByText('Salami')).toBeTruthy();
    expect(within(t).getByText('Pepperoni')).toBeTruthy();
    expect(within(t).getByText('- Mushroom')).toBeTruthy();
    expect(within(t).getByText('+ Bacon $3.10')).toBeTruthy();
    expect(within(t).getByText('Light Sauce')).toBeTruthy();
    expect(within(t).getByText('Whole pizza')).toBeTruthy();
    // The kitchen words are replaced, not shown twice.
    expect(within(t).queryByText('NO MUSHROOM')).toBeNull();
  });

  /** The rows under one block heading (or the whole pizza), in screen order. */
  const rowsOf = (block: Element | undefined) =>
    [...(block?.querySelectorAll('.pos-ticket-recipe, .pos-ticket-change') ?? [])].map(
      (r) => r.textContent,
    );

  it('lists a whole pizza’s ingredients one per row, in recipe order, then its changes', () => {
    const t = ticket([
      {
        ...base,
        modifiers: '',
        detail: [
          {
            ingredients: ['Salami', 'Pepperoni', 'Bell Pepper'],
            changes: [{ sign: '-', text: 'Mushroom' }],
          },
        ],
      },
    ]);
    const blocks = t.querySelectorAll('.pos-ticket-block');
    expect(blocks).toHaveLength(1);
    expect(rowsOf(blocks[0])).toEqual(['Salami', 'Pepperoni', 'Bell Pepper', '- Mushroom']);
    // Each ingredient is its own row, never one joined paragraph.
    expect(within(t).queryByText(/Salami, Pepperoni/)).toBeNull();
  });

  it('lists each half of a split pizza under its own heading, one ingredient per row', () => {
    const t = ticket([
      {
        ...base,
        modifiers: '',
        detail: [
          { heading: 'Left half: Hawaiian', ingredients: ['Ham', 'Pineapple'], changes: [] },
          {
            heading: 'Right half: All Meat Combo',
            ingredients: ['Salami', 'Pepperoni', 'Linguica'],
            changes: [{ sign: '+', text: 'Bacon', cents: 310 }],
          },
        ],
      },
    ]);
    const blocks = [...t.querySelectorAll('.pos-ticket-block')];
    expect(blocks.map((b) => b.querySelector('.pos-ticket-block-head')?.textContent)).toEqual([
      'Left half: Hawaiian',
      'Right half: All Meat Combo',
    ]);
    expect(rowsOf(blocks[0])).toEqual(['Ham', 'Pineapple']);
    expect(rowsOf(blocks[1])).toEqual(['Salami', 'Pepperoni', 'Linguica', '+ Bacon $3.10']);
  });

  it('shows a line’s note under its changes, trimmed and as plain text', () => {
    const t = ticket([
      { ...base, modifiers: 'NO MUSHROOM', note: '<i>cut</i> in squares' },
      { ...base, lineId: 'l-2', name: 'Bread Sticks', modifiers: '' },
    ]);
    const note = within(t).getByText('Note: <i>cut</i> in squares');
    expect(note.className).toContain('pos-ticket-line-note');
    expect(t.querySelector('i')).toBeNull();
    expect(within(t).getAllByText(/^Note:/)).toHaveLength(1);
  });

  it('marks the line open in the builder as selected', () => {
    const order = localFromSnapshot(
      draftSnapshot({ type: 'PICKUP' }, 2) as unknown as OrderSnapshot,
    );
    render(
      <Ticket
        order={order}
        lines={[base, { ...base, lineId: 'l-2', name: 'Large Hawaiian' }].map((l) => ({
          ...l,
          modifiers: '',
        }))}
        selectedLineId="l-2"
        busy={false}
        sent={false}
        onLine={noop}
        onToggleComplimentary={noop}
        onNote={noop}
        onSend={noop}
        onDone={noop}
        onDiscard={noop}
        onCancelOrder={noop}
      />,
    );
    expect(
      screen.getByRole('button', { name: /Large Hawaiian/ }).getAttribute('aria-current'),
    ).toBe('true');
    expect(
      screen.getByRole('button', { name: /Large Combination/ }).getAttribute('aria-current'),
    ).toBeNull();
  });

  it('keeps the kitchen words for a line with no detail', () => {
    const t = ticket([{ ...base, name: 'Turkey Sandwich', modifiers: 'Wheat bread, no tomato' }]);
    expect(within(t).getByText('Wheat bread')).toBeTruthy();
    expect(within(t).getByText('no tomato')).toBeTruthy();
  });
});
