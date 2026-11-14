import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CartLine, OrderEditEvent, OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrderEntryScreen, type BuildPizza } from '../src/order/OrderEntryScreen';
import { memoryOutbox } from '../src/outbox';
import type { LocalOrder, OutboxStore } from '../src/outbox/types';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import { draftSnapshot, envelope, FakeHub, ORDER_ID, pricedLine } from './fake-hub';

/**
 * Wave 17 (owner, 2026-11-13): "sandwich type selected -> choice of cheese -> chips or salad
 * -> dressing -> list ingredients/add ons". One question at a time in the centre, and a
 * non-pizza line tapped on the ticket goes back to those same tiles.
 */
const menu = cassidysMenu('loc_hub');
const REVISE = `/v1/orders/${ORDER_ID}/revise`;

const add = (modifierId: string) => ({
  modifierId,
  action: 'ADD' as const,
  portion: 'WHOLE' as const,
  quantity: 1,
});
const SANDWICH: CartLine = {
  lineId: 'l-sand',
  itemId: 'sandwich_pastrami',
  variantId: 'regular',
  quantity: 2,
  modifiers: [add('sw_swiss'), add('side_salad'), add('ranch_dressing'), add('sw_onion')],
  note: 'Cut in half',
};
const HAM: CartLine = {
  lineId: 'l-ham',
  itemId: 'sandwich_ham',
  variantId: 'regular',
  quantity: 1,
  modifiers: [add('sw_american'), add('side_chips')],
};
const FOUNTAIN: CartLine = {
  lineId: 'l-fountain',
  itemId: 'fountain_soda',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};
const PIZZA: CartLine = {
  lineId: 'l-pizza',
  itemId: 'pizza_combination',
  variantId: 'large',
  quantity: 1,
  modifiers: [],
};

let hub: FakeHub;
let outbox: OutboxStore;
let snapshot: OrderSnapshot;

function priced(lines: CartLine[], base: OrderSnapshot): OrderSnapshot {
  const pricedLines = lines.map((l) => pricedLine(menu, l, 989));
  const subtotal = pricedLines.reduce((s, l) => s + l.extendedCents, 0);
  return {
    ...base,
    revision: base.revision + 1,
    cart: { ...base.cart, lines },
    quote: {
      ...QuoteOkSchema.parse(base.quote),
      lines: pricedLines,
      subtotalCents: subtotal,
      taxCents: 0,
      totalCents: subtotal,
    },
  };
}

function setUp(lines: CartLine[]) {
  const empty = draftSnapshot({ type: 'PICKUP' }) as unknown as OrderSnapshot;
  snapshot = priced(lines, empty);
  hub
    .on('POST', REVISE, (call) => {
      const body = call.body as { events: OrderEditEvent[] };
      let next = [...snapshot.cart.lines];
      for (const e of body.events) {
        if (e.type === 'LineAdded') next.push(e.line);
        if (e.type === 'LineChanged') next = next.map((l) => (l.lineId === e.lineId ? e.line : l));
        if (e.type === 'LineVoided') next = next.filter((l) => l.lineId !== e.lineId);
      }
      snapshot = priced(next, snapshot);
      return { status: 200, body: snapshot };
    })
    .on('GET', `/v1/orders/${ORDER_ID}`, () => ({ status: 200, body: snapshot }))
    .on('POST', '/v1/auth/override', () => envelope(401, 'PIN_INVALID', 'Wrong PIN'))
    .install();
}

beforeEach(() => {
  hub = new FakeHub();
  outbox = memoryOutbox();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

function renderEntry(extra: Partial<React.ComponentProps<typeof OrderEntryScreen>> = {}) {
  const client = createOrderClient(outbox);
  const ui = (order: LocalOrder) => (
    <ToastProvider>
      <OrderEntryScreen
        order={order}
        menu={menu}
        client={client}
        sp1
        onOrderChanged={(next) => {
          result.rerender(ui(next));
        }}
        onSent={vi.fn()}
        onDone={vi.fn()}
        onDiscarded={vi.fn()}
        {...extra}
      />
    </ToastProvider>
  );
  const result = render(ui(localFromSnapshot(snapshot)));
  return result;
}

const revises = () =>
  hub.callsTo('POST', REVISE).map((c) => (c.body as { events: OrderEditEvent[] }).events);
const ticket = () => within(screen.getByRole('complementary', { name: 'Ticket' }));
const tiles = (region: HTMLElement) =>
  within(region)
    .getAllByRole('button')
    .map((b) => b.textContent)
    .filter((text) => text !== 'Back' && text !== 'More');
const band = (panel: HTMLElement, name: string) => within(panel).getByRole('region', { name });
const tap = (region: HTMLElement, name: string | RegExp) => {
  fireEvent.click(within(region).getByRole('button', { name }));
};
const steps = (panel: HTMLElement) =>
  within(within(panel).getByRole('list', { name: 'Steps' }))
    .getAllByRole('button')
    .map((b) => b.textContent);
const step = (panel: HTMLElement, name: RegExp) =>
  within(within(panel).getByRole('list', { name: 'Steps' })).getByRole('button', { name });
const nextButton = (panel: HTMLElement) => within(panel).getByRole('button', { name: /^Next/ });

async function openSandwich(name: string) {
  fireEvent.click(screen.getByRole('button', { name: /^Sandwiches/ }));
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${name}`) }));
  return screen.findByRole('region', { name });
}

describe('a sandwich asks one question at a time, in the menu’s order', () => {
  it('meat sandwich: cheese, chips or salad, dressing (salad only), then extras', async () => {
    setUp([]);
    renderEntry();
    const panel = await openSandwich('Pastrami Sandwich');
    // Cheese first, alone, headed with the group's own name; nothing can be added yet.
    let b = band(panel, 'Forced choice: Cheese');
    expect(within(b).getByRole('heading', { name: /^Cheese/ })).toBeTruthy();
    expect(tiles(b)).toEqual(['American cheese', 'Swiss cheese', 'No cheese']);
    expect(nextButton(panel).hasAttribute('disabled')).toBe(true);
    expect(steps(panel)).toEqual(['Cheese', 'Side', 'Extras']);
    expect(step(panel, /^Cheese/).getAttribute('aria-current')).toBe('step');
    // A later step cannot be jumped to past an unanswered question.
    expect(step(panel, /^Extras/).hasAttribute('disabled')).toBe(true);

    tap(b, 'Swiss cheese');
    b = band(panel, 'Forced choice: Side');
    expect(within(b).getByRole('heading', { name: /^Side/ })).toBeTruthy();
    expect(tiles(b)).toEqual(['Chips', 'Side green salad']);
    expect(nextButton(panel).hasAttribute('disabled')).toBe(true);

    tap(b, 'Side green salad');
    b = band(panel, 'Forced choice: Dressing');
    expect(tiles(b)).toEqual(['Ranch', 'Thousand Island', 'Italian', 'Blue Cheese', 'No dressing']);
    expect(steps(panel)).toEqual([
      'Cheese: Swiss cheese',
      'Side: Side green salad',
      'Dressing',
      'Extras',
    ]);
    expect(nextButton(panel).hasAttribute('disabled')).toBe(true);

    tap(b, 'Ranch');
    b = band(panel, 'Choices');
    // Wave 18: the sandwich meats and pepperoni follow the first four extras.
    expect(tiles(b)).toEqual([
      'Extra cheese',
      'Onion',
      'Red onion',
      'Jalapeño',
      'Pastrami',
      'Salami',
      'Ham',
      'Turkey',
      'Pepperoni',
    ]);
    expect(within(b).getByRole('heading', { name: /^Extras/ })).toBeTruthy();
    tap(b, 'Onion');
    fireEvent.click(nextButton(panel));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    const [event] = revises()[0] ?? [];
    expect(event).toMatchObject({
      type: 'LineAdded',
      line: {
        itemId: 'sandwich_pastrami',
        variantId: 'regular',
        quantity: 1,
        modifiers: [add('sw_swiss'), add('side_salad'), add('ranch_dressing'), add('sw_onion')],
      },
    });
  });

  it('chips skips the dressing; going back to salad asks it; back to chips drops it', async () => {
    setUp([]);
    renderEntry();
    const panel = await openSandwich('Turkey Sandwich');
    tap(band(panel, 'Forced choice: Cheese'), 'American cheese');
    tap(band(panel, 'Forced choice: Side'), 'Chips');
    // Straight to the extras: the dressing is not asked with chips.
    expect(band(panel, 'Choices')).toBeTruthy();
    expect(within(panel).queryByRole('region', { name: 'Forced choice: Dressing' })).toBeNull();
    expect(steps(panel)).toEqual(['Cheese: American cheese', 'Side: Chips', 'Extras']);
    expect(nextButton(panel).hasAttribute('disabled')).toBe(false);

    // Back to the side: salad now, so the dressing is asked and must be answered.
    fireEvent.click(step(panel, /^Side/));
    tap(band(panel, 'Forced choice: Side'), 'Side green salad');
    tap(band(panel, 'Forced choice: Dressing'), 'Italian');
    expect(band(panel, 'Choices')).toBeTruthy();
    expect(steps(panel)).toContain('Dressing: Italian');

    // And back to chips: the dressing answer goes with the salad.
    fireEvent.click(step(panel, /^Side/));
    tap(band(panel, 'Forced choice: Side'), 'Chips');
    expect(band(panel, 'Choices')).toBeTruthy();
    expect(steps(panel).some((s) => s.startsWith('Dressing'))).toBe(false);

    // Salad once more: the old answer really went, so the dressing is asked afresh.
    fireEvent.click(step(panel, /^Side/));
    tap(band(panel, 'Forced choice: Side'), 'Side green salad');
    expect(band(panel, 'Forced choice: Dressing')).toBeTruthy();
    expect(steps(panel)).not.toContain('Dressing: Italian');
    fireEvent.click(step(panel, /^Side/));
    tap(band(panel, 'Forced choice: Side'), 'Chips');
    fireEvent.click(nextButton(panel));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]?.[0]).toMatchObject({
      type: 'LineAdded',
      line: { modifiers: [add('sw_american'), add('side_chips')] },
    });
  });

  it('a forced answer tapped again stays chosen and moves on; changing cheese keeps the rest', async () => {
    setUp([]);
    renderEntry();
    const panel = await openSandwich('Ham Sandwich');
    tap(band(panel, 'Forced choice: Cheese'), 'No cheese');
    tap(band(panel, 'Forced choice: Side'), 'Side green salad');
    tap(band(panel, 'Forced choice: Dressing'), 'Ranch');
    fireEvent.click(step(panel, /^Cheese/));
    const cheese = band(panel, 'Forced choice: Cheese');
    expect(
      within(cheese).getByRole('button', { name: 'No cheese' }).getAttribute('aria-pressed'),
    ).toBe('true');
    tap(cheese, 'Swiss cheese');
    // Everything after it is answered: back to the last page, answers kept.
    expect(band(panel, 'Choices')).toBeTruthy();
    expect(steps(panel)).toEqual([
      'Cheese: Swiss cheese',
      'Side: Side green salad',
      'Dressing: Ranch',
      'Extras',
    ]);
    fireEvent.click(step(panel, /^Side/));
    tap(band(panel, 'Forced choice: Side'), 'Side green salad');
    expect(band(panel, 'Choices')).toBeTruthy();
    expect(steps(panel)).toContain('Side: Side green salad');
  });

  it('Pizza Sandwich: optional cheese, side, dressing, then up to three toppings', async () => {
    setUp([]);
    renderEntry();
    const panel = await openSandwich('Pizza Sandwich');
    expect(steps(panel)).toEqual(['Cheese', 'Side', 'Toppings']);
    // The cheese is asked first but may be skipped.
    let b = band(panel, 'Choice: Cheese');
    expect(tiles(b)).toEqual(['Extra cheese', 'No cheese']);
    expect(nextButton(panel).hasAttribute('disabled')).toBe(false);
    fireEvent.click(nextButton(panel));
    b = band(panel, 'Forced choice: Side');
    tap(b, 'Side green salad');
    tap(band(panel, 'Forced choice: Dressing'), 'Blue Cheese');
    b = band(panel, 'Choices');
    expect(within(b).getByRole('heading', { name: 'Toppings, up to 3' })).toBeTruthy();
    expect(tiles(b)).toHaveLength(19);
    tap(b, 'Pepperoni');
    tap(b, 'Mushroom');
    tap(b, 'Linguica');
    expect(within(b).getByRole('heading', { name: 'Toppings, up to 3 (3 chosen)' })).toBeTruthy();
    // The limit is reached: the others wait until one comes off.
    expect(within(b).getByRole('button', { name: 'Salami' }).hasAttribute('disabled')).toBe(true);
    tap(b, 'Mushroom');
    expect(within(b).getByRole('button', { name: 'Salami' }).hasAttribute('disabled')).toBe(false);
    tap(b, 'Salami');
    fireEvent.click(nextButton(panel));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]?.[0]).toMatchObject({
      type: 'LineAdded',
      line: {
        itemId: 'sandwich_pizza',
        modifiers: [
          add('side_salad'),
          add('blue_cheese'),
          add('pepperoni'),
          add('linguica'),
          add('salami'),
        ],
      },
    });
  });

  it('a note for the item goes on the line, trimmed', async () => {
    setUp([]);
    renderEntry();
    const panel = await openSandwich('Ham Sandwich');
    tap(band(panel, 'Forced choice: Cheese'), 'American cheese');
    tap(band(panel, 'Forced choice: Side'), 'Chips');
    const noteButton = within(panel).getByRole('button', { name: /^Item note/ });
    expect(noteButton.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(noteButton);
    const field = within(panel).getByLabelText<HTMLTextAreaElement>('Note for this item');
    expect(field.maxLength).toBe(200);
    fireEvent.change(field, { target: { value: '  Toasted  ' } });
    fireEvent.click(nextButton(panel));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]?.[0]).toMatchObject({ type: 'LineAdded', line: { note: 'Toasted' } });
  });

  it('keyboard: Enter answers nothing on a forced step, adds on the last; Escape closes', async () => {
    setUp([]);
    renderEntry();
    const panel = await openSandwich('Salami Sandwich');
    expect(document.activeElement).toBe(panel);
    fireEvent.keyDown(panel, { key: 'Enter' });
    expect(band(panel, 'Forced choice: Cheese')).toBeTruthy();
    // Tiles and step chips are real buttons in the tab order.
    const swiss = within(band(panel, 'Forced choice: Cheese')).getByRole('button', {
      name: 'Swiss cheese',
    });
    expect(swiss.tagName).toBe('BUTTON');
    fireEvent.click(swiss);
    fireEvent.click(
      within(band(panel, 'Forced choice: Side')).getByRole('button', { name: 'Chips' }),
    );
    expect(step(panel, /^Cheese/).tagName).toBe('BUTTON');
    panel.focus();
    fireEvent.keyDown(panel, { key: 'Enter' });
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]?.[0]?.type).toBe('LineAdded');

    const again = await openSandwich('Salami Sandwich');
    fireEvent.keyDown(again, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Salami Sandwich' })).toBeNull();
    });
    expect(revises()).toHaveLength(1);
  });
});

describe('tapping a non-pizza line on the ticket opens its tiles in the centre', () => {
  const line = (name: RegExp) => ticket().getByRole('button', { name });

  it('seeded from the line; saving sends one LineChanged with the same id and no LineAdded', async () => {
    setUp([SANDWICH]);
    renderEntry();
    fireEvent.click(line(/×.*Pastrami Sandwich/));
    const panel = await screen.findByRole('region', { name: 'Pastrami Sandwich' });
    // Not a sheet on the right: the tiles in the centre, the line marked as open.
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(line(/×.*Pastrami Sandwich/).getAttribute('aria-current')).toBe('true');
    // Opens on the last page with every answer as the line has it.
    expect(within(panel).getByRole('heading', { name: /× 2/ })).toBeTruthy();
    expect(steps(panel)).toEqual([
      'Cheese: Swiss cheese',
      'Side: Side green salad',
      'Dressing: Ranch',
      'Extras (1)',
    ]);
    const extras = band(panel, 'Choices');
    expect(within(extras).getByRole('button', { name: 'Onion' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    expect(within(panel).getByText('Note: Cut in half')).toBeTruthy();
    // Chips instead of salad: the dressing goes.
    fireEvent.click(step(panel, /^Side/));
    tap(band(panel, 'Forced choice: Side'), 'Chips');
    fireEvent.click(nextButton(panel));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]).toEqual([
      {
        type: 'LineChanged',
        lineId: 'l-sand',
        line: {
          ...SANDWICH,
          modifiers: [add('sw_swiss'), add('side_chips'), add('sw_onion')],
        },
      },
    ]);
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Pastrami Sandwich' })).toBeNull();
    });
    expect(line(/×.*Pastrami Sandwich/).getAttribute('aria-current')).toBeNull();
  });

  it('quantity and note change through the panel', async () => {
    setUp([SANDWICH]);
    renderEntry();
    fireEvent.click(line(/×.*Pastrami Sandwich/));
    const panel = await screen.findByRole('region', { name: 'Pastrami Sandwich' });
    fireEvent.click(within(panel).getByRole('button', { name: /^One more/ }));
    fireEvent.click(within(panel).getByRole('button', { name: /^Item note/ }));
    const field = within(panel).getByLabelText<HTMLTextAreaElement>('Note for this item');
    expect(field.value).toBe('Cut in half');
    fireEvent.change(field, { target: { value: '' } });
    fireEvent.click(nextButton(panel));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    const { note: _note, ...withoutNote } = SANDWICH;
    expect(revises()[0]).toEqual([
      { type: 'LineChanged', lineId: 'l-sand', line: { ...withoutNote, quantity: 3 } },
    ]);
  });

  it('Cancel leaves the line as it was and sends nothing', async () => {
    setUp([SANDWICH]);
    renderEntry();
    fireEvent.click(line(/×.*Pastrami Sandwich/));
    const panel = await screen.findByRole('region', { name: 'Pastrami Sandwich' });
    tap(panel, 'Onion');
    fireEvent.click(within(panel).getByRole('button', { name: /^Cancel/ }));
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Pastrami Sandwich' })).toBeNull();
    });
    expect(hub.callsTo('POST', REVISE)).toHaveLength(0);
    expect(line(/×.*Pastrami Sandwich/).getAttribute('aria-current')).toBeNull();
  });

  it('Remove voids the line with the reason the line sheet gives', async () => {
    setUp([SANDWICH, HAM]);
    renderEntry();
    fireEvent.click(line(/×.*Pastrami Sandwich/));
    const panel = await screen.findByRole('region', { name: 'Pastrami Sandwich' });
    fireEvent.click(within(panel).getByRole('button', { name: 'Remove' }));
    await waitFor(() => {
      expect(revises()).toEqual([
        [{ type: 'LineVoided', lineId: 'l-sand', reason: 'removed before sending' }],
      ]);
    });
    await waitFor(() => {
      expect(ticket().queryByRole('button', { name: /Pastrami Sandwich/ })).toBeNull();
    });
  });

  it('a new item does not show Remove', async () => {
    setUp([]);
    renderEntry();
    const panel = await openSandwich('Ham Sandwich');
    expect(within(panel).queryByRole('button', { name: 'Remove' })).toBeNull();
  });

  it('another line tapped while one is open replaces it; only the open one is changed', async () => {
    setUp([SANDWICH, HAM]);
    renderEntry();
    fireEvent.click(line(/×.*Pastrami Sandwich/));
    await screen.findByRole('region', { name: 'Pastrami Sandwich' });
    fireEvent.click(line(/×.*Ham Sandwich/));
    const panel = await screen.findByRole('region', { name: 'Ham Sandwich' });
    expect(screen.queryByRole('region', { name: 'Pastrami Sandwich' })).toBeNull();
    expect(line(/×.*Ham Sandwich/).getAttribute('aria-current')).toBe('true');
    expect(line(/×.*Pastrami Sandwich/).getAttribute('aria-current')).toBeNull();
    tap(panel, 'Jalapeño');
    fireEvent.click(nextButton(panel));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]).toEqual([
      {
        type: 'LineChanged',
        lineId: 'l-ham',
        line: { ...HAM, modifiers: [...HAM.modifiers, add('sw_jalapeno')] },
      },
    ]);
  });

  it('a line with no choices at all keeps the small sheet', async () => {
    setUp([FOUNTAIN]);
    renderEntry();
    fireEvent.click(line(/×.*Fountain Soda/));
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByLabelText('Note for this item')).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: 'Remove' })).toBeTruthy();
    expect(within(sheet).getByRole('button', { name: 'One more' })).toBeTruthy();
  });

  it('an open pizza builder is cancelled first; its late answer adds nothing', async () => {
    setUp([SANDWICH, PIZZA]);
    const opened: ((line: CartLine | undefined) => void)[] = [];
    const buildPizza = vi.fn<BuildPizza>(
      () =>
        new Promise((resolve) => {
          opened.push(resolve);
        }),
    );
    const onCancelBuilder = vi.fn();
    renderEntry({ buildPizza, onCancelBuilder });
    // The Pizza tab opens a fresh builder by itself; then the pizza line is opened for a change.
    await waitFor(() => {
      expect(buildPizza).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(line(/×.*Large Combination/));
    expect(buildPizza).toHaveBeenCalledTimes(2);
    expect(onCancelBuilder).toHaveBeenCalledTimes(1);
    fireEvent.click(line(/×.*Pastrami Sandwich/));
    expect(onCancelBuilder).toHaveBeenCalledTimes(2);
    const panel = await screen.findByRole('region', { name: 'Pastrami Sandwich' });
    expect(line(/×.*Pastrami Sandwich/).getAttribute('aria-current')).toBe('true');
    expect(line(/×.*Large Combination/).getAttribute('aria-current')).toBeNull();
    // However late either builder answers, it changes nothing now.
    opened[0]?.({ ...PIZZA, lineId: 'l-late', quantity: 4 });
    opened[1]?.({ ...PIZZA, quantity: 5 });
    await new Promise((r) => setTimeout(r, 20));
    expect(hub.callsTo('POST', REVISE)).toHaveLength(0);
    expect(screen.getByRole('region', { name: 'Pastrami Sandwich' })).toBe(panel);
    expect(buildPizza).toHaveBeenCalledTimes(2);
    fireEvent.click(nextButton(panel));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]?.map((e) => e.type)).toEqual(['LineChanged']);
  });

  it('keyboard: the line is a button; Enter on the panel saves, Escape cancels', async () => {
    setUp([HAM]);
    renderEntry();
    const ham = line(/×.*Ham Sandwich/);
    expect(ham.tagName).toBe('BUTTON');
    fireEvent.click(ham);
    let panel = await screen.findByRole('region', { name: 'Ham Sandwich' });
    expect(document.activeElement).toBe(panel);
    fireEvent.keyDown(panel, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('region', { name: 'Ham Sandwich' })).toBeNull();
    });
    expect(hub.callsTo('POST', REVISE)).toHaveLength(0);
    fireEvent.click(line(/×.*Ham Sandwich/));
    panel = await screen.findByRole('region', { name: 'Ham Sandwich' });
    fireEvent.keyDown(panel, { key: 'Enter' });
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]).toEqual([{ type: 'LineChanged', lineId: 'l-ham', line: HAM }]);
  });
});
