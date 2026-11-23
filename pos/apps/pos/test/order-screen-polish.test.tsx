import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import type {
  FulfillmentStatus,
  MenuModifierGroup,
  PaymentStatus,
  PricedOrderSnapshot as OrderSnapshot,
} from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { owedLabel } from '../src/board/actions';
import { ItemOptionsPanel } from '../src/order/ItemOptionsPanel';
import { Ticket } from '../src/order/Ticket';
import { menuView } from '../src/order/menuView';
import { choiceHint, stepGridShape } from '../src/order/useItemOptions';
import { localFromSnapshot } from '../src/sync';
import { draftSnapshot } from './fake-hub';

/**
 * Wave 18 (w61): the order screen after the lead's walk at 1280x800. Layout itself needs a
 * browser; these pin the structure and the class names the stylesheet sizes from.
 */
const view = menuView(cassidysMenu('loc_hub'));
const noop = () => undefined;

function group(over: Partial<MenuModifierGroup>): MenuModifierGroup {
  return {
    id: 'g',
    name: 'Group',
    minSelect: 0,
    maxSelect: 1,
    sortOrder: 1,
    modifierIds: ['a'],
    defaultModifierIds: [],
    ...over,
  } as MenuModifierGroup;
}

describe('the words under a step say what the group allows', () => {
  it.each([
    [1, 1, 'pick one'],
    [0, 1, 'optional, pick one or press Next'],
    [0, 3, 'up to 3'],
    [1, null, 'pick at least 1'],
    [2, null, 'pick at least 2'],
    [0, null, 'optional, pick any or press Next'],
    [1, 3, 'pick at least 1, up to 3'],
    [2, 2, 'pick 2'],
  ] as const)('min %s, max %s: %s', (minSelect, maxSelect, words) => {
    expect(choiceHint(group({ minSelect, maxSelect }))).toBe(words);
  });
});

describe('a step’s grid is sized to its answers', () => {
  it.each([
    [1, { columns: 1, rows: 1, dense: false }],
    [2, { columns: 2, rows: 1, dense: false }],
    [3, { columns: 3, rows: 1, dense: false }],
    [5, { columns: 5, rows: 1, dense: false }],
    [6, { columns: 3, rows: 2, dense: false }],
    [7, { columns: 4, rows: 2, dense: false }],
    [14, { columns: 7, rows: 2, dense: false }],
    [15, { columns: 7, rows: 3, dense: true }],
    [19, { columns: 7, rows: 3, dense: true }],
  ] as const)('%s answers', (count, shape) => {
    expect(stepGridShape(count)).toEqual(shape);
  });

  it('never pages a step of up to fourteen answers', () => {
    for (let n = 1; n <= 14; n += 1) {
      const { columns, rows } = stepGridShape(n);
      expect(columns * rows).toBeGreaterThanOrEqual(n);
    }
  });
});

/** The track count of a PagedGrid's `repeat(n, minmax(0, 1fr))` (jsdom writes `0px`). */
function tracks(template: string): number {
  const match = /^repeat\((\d+), minmax\(0(?:px)?, 1fr\)\)$/.exec(template);
  if (match === null) throw new Error(`unexpected template ${template}`);
  return Number(match[1]);
}

function panel(itemId: string) {
  const item = view.item(itemId);
  if (item === undefined) throw new Error(itemId);
  render(<ItemOptionsPanel view={view} item={item} onAdd={noop} onClose={noop} />);
  return screen.getByRole('region', { name: item.name });
}

describe('the sandwich steps on the centre panel', () => {
  it('the cheese step: three tiles across one row, the large-tile grid', () => {
    const p = panel('sandwich_ham');
    const band = within(p).getByRole('region', { name: 'Forced choice: Cheese' });
    const grid = within(band).getByRole('group', { name: 'Choices' });
    expect(grid.classList.contains('pos-step-grid')).toBe(true);
    expect(grid.classList.contains('pos-step-grid-dense')).toBe(false);
    expect(tracks(grid.style.gridTemplateColumns)).toBe(3);
    expect(tracks(grid.style.gridTemplateRows)).toBe(1);
    // No padding cells: the three tiles fill the band.
    expect(grid.querySelectorAll('.ui-paged-empty')).toHaveLength(0);
    expect(within(band).getByRole('heading').textContent).toBe('Cheese · pick one');
  });

  it('the side step: two tiles across', () => {
    const p = panel('sandwich_ham');
    fireEvent.click(within(p).getByRole('button', { name: 'American cheese' }));
    const grid = within(within(p).getByRole('region', { name: 'Forced choice: Side' })).getByRole(
      'group',
      { name: 'Choices' },
    );
    expect(tracks(grid.style.gridTemplateColumns)).toBe(2);
    expect(tracks(grid.style.gridTemplateRows)).toBe(1);
  });

  it('the Pizza Sandwich’s optional cheese says it may be skipped', () => {
    const p = panel('sandwich_pizza');
    const band = within(p).getByRole('region', { name: 'Choice: Cheese' });
    expect(within(band).getByRole('heading').textContent).toBe(
      'Cheese · optional, pick one or press Next',
    );
  });

  it('the last page keeps the dense seven-by-three grid: nineteen toppings on one page', () => {
    const p = panel('sandwich_pizza');
    fireEvent.click(within(p).getByRole('button', { name: /^Next/ }));
    fireEvent.click(within(p).getByRole('button', { name: 'Chips' }));
    const grid = within(within(p).getByRole('region', { name: 'Choices' })).getByRole('group', {
      name: 'Choices',
    });
    expect(grid.classList.contains('pos-step-grid')).toBe(false);
    expect(tracks(grid.style.gridTemplateColumns)).toBe(7);
    expect(tracks(grid.style.gridTemplateRows)).toBe(3);
    expect(within(grid).queryByRole('button', { name: /^More/ })).toBeNull();
  });

  it('the step chips and the action corner carry classes, not inline sizes', () => {
    const p = panel('sandwich_ham');
    const chips = within(p).getByRole('list', { name: 'Steps' });
    expect(chips.getAttribute('style')).toBeNull();
    expect(chips.classList.contains('pos-step-chips')).toBe(true);
    for (const chip of within(chips).getAllByRole('button')) {
      expect(chip.getAttribute('style')).toBeNull();
    }
    const corner = within(p).getByRole('group', { name: 'Item actions' });
    expect(corner.getAttribute('style')).toBeNull();
    expect(corner.classList.contains('pos-item-corner')).toBe(true);
    expect(corner.classList.contains('pos-item-corner-edit')).toBe(false);
  });

  it('editing a line: the corner gains the Remove column class', () => {
    const item = view.item('sandwich_ham');
    if (item === undefined) throw new Error('ham');
    render(
      <ItemOptionsPanel
        view={view}
        item={item}
        initial={{
          lineId: 'l-1',
          itemId: 'sandwich_ham',
          variantId: 'regular',
          quantity: 1,
          modifiers: [],
        }}
        onAdd={noop}
        onRemove={noop}
        onClose={noop}
      />,
    );
    const corner = screen.getByRole('group', { name: 'Item actions' });
    expect(corner.classList.contains('pos-item-corner-edit')).toBe(true);
    expect(corner.getAttribute('style')).toBeNull();
  });
});

describe('the ticket header stays one row', () => {
  function head(extra: Partial<React.ComponentProps<typeof Ticket>> = {}, sent = false) {
    const order = localFromSnapshot(
      draftSnapshot({ type: 'PICKUP' }, 2) as unknown as OrderSnapshot,
    );
    render(
      <Ticket
        order={{ ...order, queued: 2 }}
        lines={[]}
        busy={false}
        sent={sent}
        onLine={noop}
        onToggleComplimentary={noop}
        onNote={noop}
        onSend={noop}
        onDone={noop}
        onDiscard={noop}
        onCancelOrder={noop}
        onChangeToDelivery={noop}
        {...extra}
      />,
    );
    const ticket = screen.getByRole('complementary', { name: 'Ticket' });
    const header = ticket.querySelector('.pos-ticket-head');
    if (header === null) throw new Error('no header');
    return header as HTMLElement;
  }

  it('type label, Delivery switch and Order note share one non-wrapping row', () => {
    const header = head();
    const row = header.querySelector('.pos-ticket-head-row');
    expect(row).not.toBeNull();
    const what = row?.querySelector('.pos-ticket-head-what');
    expect(what?.textContent).toContain('Pickup');
    const r = within(row as HTMLElement);
    expect(r.getByRole('button', { name: 'Change to delivery' })).toBeTruthy();
    const note = r.getByRole('button', { name: 'Order note' });
    // The note keeps its picture and its words.
    expect(note.textContent).toContain('Order note');
    expect(note.querySelector('svg')).not.toBeNull();
    expect(note.classList.contains('pos-ticket-note-open')).toBe(true);
  });

  it('changes waiting for the hub sit under the row, not in it', () => {
    const header = head();
    const pending = within(header).getByRole('status');
    expect(pending.textContent).toContain('2 changes waiting for the hub');
    expect(header.querySelector('.pos-ticket-head-row')?.contains(pending)).toBe(false);
  });
});

const PAYMENTS: readonly PaymentStatus[] = [
  'UNPAID',
  'PARTIALLY_PAID',
  'PAID',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
  'COMPED',
  'DISPUTED',
];
const SENT: readonly FulfillmentStatus[] = [
  'ACCEPTED',
  'IN_PRODUCTION',
  'READY',
  'OUT_FOR_DELIVERY',
  'PICKED_UP',
  'SERVED',
  'DELIVERED',
  'COMPLETED',
];

describe('the board says when money is still owed', () => {
  it.each(SENT)('a sent order (%s): Unpaid, Partly paid, else nothing', (status) => {
    const words = PAYMENTS.map((p) => owedLabel(status, p));
    expect(words).toEqual(['Unpaid', 'Partly paid', null, null, null, null, null]);
  });

  it.each(['DRAFT', 'CANCELLED'] as const)('%s: never Unpaid', (status) => {
    for (const p of PAYMENTS) {
      if (p === 'PARTIALLY_PAID') continue;
      expect(owedLabel(status, p)).toBeNull();
    }
  });

  it('a part-paid order says so at any stage, as before', () => {
    expect(owedLabel('DRAFT', 'PARTIALLY_PAID')).toBe('Partly paid');
    expect(owedLabel('CANCELLED', 'PARTIALLY_PAID')).toBe('Partly paid');
  });
});

const css = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

describe('the stylesheet sizes the pictures', () => {
  const look = css('../src/look.css');

  it('a step’s tiles hold a large photo (72 px or more) above the label', () => {
    const rule =
      /\.pos-step-grid \.ui-tile-pictured \.food-photo \{[^}]*--food-photo: (\d+)px/.exec(look);
    expect(Number(rule?.[1])).toBeGreaterThanOrEqual(72);
    expect(look).toMatch(/\.pos-step-grid \.ui-tile-pictured \.food-photo \{[^}]*min-height: 56px/);
  });

  it('the pizza builder’s ingredient photo never drops under 32 px', () => {
    expect(look).toMatch(
      /\.pb-band-ingredients \.ui-tile-pictured \.food-photo \{[^}]*min-height: 32px/,
    );
    // The name is held to two lines so the photo keeps its room.
    expect(look).toMatch(
      /\.pb-band-ingredients \.ui-tile-pictured \.ui-tile-label \{[^}]*-webkit-line-clamp: 2/,
    );
  });

  it('D-8: on a narrow screen an item’s name is held to two lines and its price to one', () => {
    const narrow =
      /D-8:[\s\S]*?@media \(max-width: 1150px\) \{([\s\S]*?)\n\}\n/.exec(look)?.[1] ?? '';
    expect(narrow).toMatch(
      /\.pos-items-band \.ui-tile-pictured \.ui-tile-label \{[^}]*-webkit-line-clamp: 2/,
    );
    expect(narrow).toMatch(
      /\.pos-items-band \.ui-tile-pictured \.ui-tile-detail \{[^}]*white-space: nowrap/,
    );
    // The photo gives way to the words, and never drops under 32 px.
    expect(narrow).toMatch(/\.food-photo \{\s*height: clamp\(32px, min\(100cqh, 25cqw\), 40px\)/);
  });

  it('D-3: the pizza’s two rows of ingredients keep a readable name on a narrow screen', () => {
    const size =
      /\.pb-band-two-rows \.ui-tile-pictured \.ui-tile-label \{[^}]*font-size: (\d+)px/.exec(look);
    expect(Number(size?.[1])).toBeGreaterThanOrEqual(13);
    // A chosen tile's name: dark words on a light strip.
    expect(look).toMatch(
      /\.ui-tile-selected\.ui-tile-pictured \.ui-tile-label \{[^}]*background: var\(--pos-white\)/,
    );
  });
});
