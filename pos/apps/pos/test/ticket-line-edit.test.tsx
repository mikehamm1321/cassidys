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
 * Wave 17 (owner, 2026-11-13): a pizza tapped on the ticket goes back to its ingredient
 * tiles in the centre, not a sheet on the right; notes are easy to find.
 */
const menu = cassidysMenu('loc_hub');
const REVISE = `/v1/orders/${ORDER_ID}/revise`;

const PIZZA: CartLine = {
  lineId: 'l-pizza',
  itemId: 'pizza_combination',
  variantId: 'large',
  quantity: 1,
  modifiers: [{ modifierId: 'mushroom', action: 'REMOVE', portion: 'WHOLE', quantity: 1 }],
  note: 'Well done',
};
const BREAD: CartLine = {
  lineId: 'l-bread',
  itemId: 'breadsticks',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};

let hub: FakeHub;
let outbox: OutboxStore;
let snapshot: OrderSnapshot;

/** The hub's answer for these lines: made-up but consistent cents. */
function priced(lines: CartLine[], base: OrderSnapshot): OrderSnapshot {
  const pricedLines = lines.map((l) =>
    pricedLine(menu, l, l.itemId === 'breadsticks' ? 849 : 2189),
  );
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

function setUp(lines: CartLine[], options: { sent?: boolean; managerForVoid?: boolean } = {}) {
  const empty = draftSnapshot({ type: 'PICKUP' }) as unknown as OrderSnapshot;
  snapshot = priced(lines, empty);
  if (options.sent === true)
    snapshot = { ...snapshot, fulfillmentStatus: 'IN_PRODUCTION', displayNumber: 5 };
  hub
    .on('POST', REVISE, (call) => {
      const body = call.body as { overrideId?: string; events: OrderEditEvent[] };
      if (
        options.managerForVoid === true &&
        body.overrideId !== 'ov-1' &&
        body.events.some((e) => e.type === 'LineVoided')
      )
        return envelope(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
          details: { permission: 'ORDER_VOID_SENT', overridable: true, challenge: 'a'.repeat(64) },
        });
      let next = [...snapshot.cart.lines];
      for (const e of body.events) {
        if (e.type === 'LineAdded') next.push(e.line);
        if (e.type === 'LineChanged') next = next.map((l) => (l.lineId === e.lineId ? e.line : l));
        if (e.type === 'LineVoided') next = next.filter((l) => l.lineId !== e.lineId);
        if (e.type === 'FulfillmentSet') snapshot = { ...snapshot, fulfillment: e.fulfillment };
      }
      snapshot = priced(next, snapshot);
      return { status: 200, body: snapshot };
    })
    .on('POST', '/v1/auth/override', (call) =>
      (call.body as { pin: string }).pin === '9999'
        ? {
            status: 201,
            body: {
              overrideId: 'ov-1',
              approvedBy: { id: 'e-mgr', displayName: 'Manager (dev)', roleId: 'MANAGER' },
              permission: 'ORDER_VOID_SENT',
              expiresAt: '2026-11-07T19:05:00.000Z',
            },
          }
        : envelope(401, 'PIN_INVALID', 'Wrong PIN'),
    )
    .on('GET', `/v1/orders/${ORDER_ID}`, () => ({ status: 200, body: snapshot }))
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
  const onOrderChanged = vi.fn((next: LocalOrder) => {
    result.rerender(ui(next));
  });
  const ui = (order: LocalOrder) => (
    <ToastProvider>
      <OrderEntryScreen
        order={order}
        menu={menu}
        client={client}
        onOrderChanged={onOrderChanged}
        onSent={vi.fn()}
        onDone={vi.fn()}
        onDiscarded={vi.fn()}
        {...extra}
      />
    </ToastProvider>
  );
  const result = render(ui(localFromSnapshot(snapshot)));
  return { ...result, onOrderChanged };
}

/** A builder the test answers by hand: each opening is recorded with its own resolve. */
function scriptedBuilder() {
  const opened: {
    item: string;
    initial: CartLine | undefined;
    quantity: number | undefined;
    edit: Parameters<BuildPizza>[3];
    resolve: (line: CartLine | undefined) => void;
  }[] = [];
  const buildPizza = vi.fn<BuildPizza>(
    (item, initial, quantity, edit) =>
      new Promise((resolve) => {
        opened.push({ item: item.id, initial, quantity, edit, resolve });
      }),
  );
  return { buildPizza, opened };
}

const ticket = () => within(screen.getByRole('complementary', { name: 'Ticket' }));
const pizzaLine = () => ticket().getByRole('button', { name: /×.*Large Combination/ });
const revises = () =>
  hub.callsTo('POST', REVISE).map((c) => (c.body as { events: OrderEditEvent[] }).events);

describe('tapping a pizza on the ticket opens its builder, not a sheet', () => {
  it('opens the builder seeded from the line; saving sends one LineChanged with the same id', async () => {
    setUp([PIZZA, BREAD]);
    const { buildPizza, opened } = scriptedBuilder();
    renderEntry({ buildPizza });
    fireEvent.click(pizzaLine());
    expect(buildPizza).toHaveBeenCalledTimes(1);
    expect(opened[0]?.item).toBe('pizza_combination');
    // Seeded with the whole line: size, toppings, note and quantity.
    expect(opened[0]?.initial).toEqual(PIZZA);
    expect(opened[0]?.edit?.onRemove).toBeTypeOf('function');
    // No sheet on the right for a pizza line.
    expect(screen.queryByRole('dialog')).toBeNull();
    // The tapped line is marked as the one open.
    expect(pizzaLine().getAttribute('aria-current')).toBe('true');

    opened[0]?.resolve({ ...PIZZA, quantity: 2, modifiers: [] });
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]).toEqual([
      { type: 'LineChanged', lineId: 'l-pizza', line: { ...PIZZA, quantity: 2, modifiers: [] } },
    ]);
    expect(
      revises()
        .flat()
        .some((e) => e.type === 'LineAdded'),
    ).toBe(false);
    await waitFor(() => {
      expect(pizzaLine().getAttribute('aria-current')).toBeNull();
    });
  });

  it('Cancel leaves the line as it was and sends nothing', async () => {
    setUp([PIZZA]);
    const { buildPizza, opened } = scriptedBuilder();
    renderEntry({ buildPizza });
    fireEvent.click(pizzaLine());
    opened[0]?.resolve(undefined);
    await waitFor(() => {
      expect(pizzaLine().getAttribute('aria-current')).toBeNull();
    });
    expect(hub.callsTo('POST', REVISE)).toHaveLength(0);
  });

  it('Remove from the builder voids the line, with the reason LineSheet gives', async () => {
    setUp([PIZZA, BREAD]);
    const { buildPizza, opened } = scriptedBuilder();
    renderEntry({ buildPizza });
    fireEvent.click(pizzaLine());
    // The builder closes itself (as cancelled), then asks for the removal.
    opened[0]?.resolve(undefined);
    opened[0]?.edit?.onRemove();
    await waitFor(() => {
      expect(revises()).toEqual([
        [{ type: 'LineVoided', lineId: 'l-pizza', reason: 'removed before sending' }],
      ]);
    });
    await waitFor(() => {
      expect(ticket().queryByRole('button', { name: /Large Combination/ })).toBeNull();
    });
  });

  it('on a sent order reopened from the board: edits are revisions, Remove asks a manager', async () => {
    setUp([PIZZA], { sent: true, managerForVoid: true });
    const { buildPizza, opened } = scriptedBuilder();
    renderEntry({ buildPizza });
    fireEvent.click(pizzaLine());
    opened[0]?.resolve({ ...PIZZA, note: 'Cut in squares' });
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]?.[0]).toMatchObject({ type: 'LineChanged', lineId: 'l-pizza' });

    await waitFor(() => {
      expect(pizzaLine().getAttribute('aria-current')).toBeNull();
    });
    fireEvent.click(pizzaLine());
    opened[1]?.resolve(undefined);
    opened[1]?.edit?.onRemove();
    const approval = await screen.findByRole('dialog', { name: /Manager approval needed/ });
    for (const d of '9999') fireEvent.click(within(approval).getByRole('button', { name: d }));
    fireEvent.click(within(approval).getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(revises()).toHaveLength(3);
    });
    expect(revises()[2]).toEqual([
      { type: 'LineVoided', lineId: 'l-pizza', reason: 'removed after sending' },
    ]);
  });

  it('opening an edit while the Pizza tab’s builder is open cancels that one and adds nothing', async () => {
    setUp([PIZZA]);
    const { buildPizza, opened } = scriptedBuilder();
    const onCancelBuilder = vi.fn();
    renderEntry({ buildPizza, onCancelBuilder });
    // A fresh pizza is open (as the Pizza tab opens one by itself).
    fireEvent.click(screen.getByRole('button', { name: /^Cheese Pizza/ }));
    expect(buildPizza).toHaveBeenCalledTimes(1);
    fireEvent.click(pizzaLine());
    expect(onCancelBuilder).toHaveBeenCalledTimes(1);
    expect(buildPizza).toHaveBeenCalledTimes(2);
    expect(opened[1]?.initial).toEqual(PIZZA);
    // However late the first builder answers, it adds nothing now.
    opened[0]?.resolve({ ...PIZZA, lineId: 'l-late', itemId: 'pizza_cheese', modifiers: [] });
    await Promise.resolve();
    // The edit is still open after the first one settled.
    expect(pizzaLine().getAttribute('aria-current')).toBe('true');
    opened[1]?.resolve({ ...PIZZA, quantity: 3 });
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]?.map((e) => e.type)).toEqual(['LineChanged']);
    await new Promise((r) => setTimeout(r, 20));
    expect(
      revises()
        .flat()
        .some((e) => e.type === 'LineAdded'),
    ).toBe(false);
  });

  it('opening another line while one is being edited cancels the first edit', async () => {
    const SECOND: CartLine = {
      ...PIZZA,
      lineId: 'l-second',
      itemId: 'pizza_all_meat',
      modifiers: [],
    };
    setUp([PIZZA, SECOND]);
    const { buildPizza, opened } = scriptedBuilder();
    const onCancelBuilder = vi.fn();
    renderEntry({ buildPizza, onCancelBuilder });
    fireEvent.click(pizzaLine());
    fireEvent.click(ticket().getByRole('button', { name: /×.*Large All Meat Combo/ }));
    expect(onCancelBuilder).toHaveBeenCalledTimes(1);
    expect(opened[1]?.initial).toEqual(SECOND);
    opened[0]?.resolve({ ...PIZZA, quantity: 9 });
    opened[1]?.resolve({ ...SECOND, quantity: 2 });
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]).toEqual([
      { type: 'LineChanged', lineId: 'l-second', line: { ...SECOND, quantity: 2 } },
    ]);
  });

  it('a new pizza still being built is not thrown away by a tap on the ticket', () => {
    setUp([PIZZA]);
    const { buildPizza } = scriptedBuilder();
    const onCancelBuilder = vi.fn();
    renderEntry({
      buildPizza,
      onCancelBuilder,
      draftLine: {
        line: {
          lineId: 'draft',
          itemId: 'pizza_cheese',
          variantId: 'large',
          quantity: 1,
          modifiers: [],
        },
        priced: undefined,
        pending: false,
      },
    });
    fireEvent.click(screen.getByRole('button', { name: /^Cheese Pizza/ }));
    fireEvent.click(pizzaLine());
    expect(onCancelBuilder).not.toHaveBeenCalled();
    expect(buildPizza).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Finish this pizza first')).toBeTruthy();
  });

  it('keyboard: the ticket line is a real button in the tab order', () => {
    setUp([PIZZA]);
    const { buildPizza } = scriptedBuilder();
    renderEntry({ buildPizza });
    const line = pizzaLine();
    expect(line.tagName).toBe('BUTTON');
    expect(line.getAttribute('tabindex')).toBeNull();
    line.focus();
    expect(document.activeElement).toBe(line);
    // Enter and Space on a focused button are a click.
    fireEvent.click(line);
    expect(buildPizza).toHaveBeenCalledTimes(1);
  });

  it('without a builder a pizza line still opens the line sheet', async () => {
    setUp([PIZZA]);
    renderEntry();
    fireEvent.click(pizzaLine());
    expect(await screen.findByRole('dialog')).toBeTruthy();
  });
});

describe('a note per item', () => {
  it('shows the line’s note on the ticket under its changes', () => {
    setUp([PIZZA]);
    renderEntry();
    expect(within(pizzaLine()).getByText('Note: Well done')).toBeTruthy();
  });

  it('round-trips through the line sheet: typed, saved as LineChanged, shown, and seeded again', async () => {
    setUp([BREAD]);
    renderEntry();
    const bread = () => ticket().getByRole('button', { name: /×.*Bread Sticks/ });
    fireEvent.click(bread());
    let sheet = await screen.findByRole('dialog');
    const field = within(sheet).getByLabelText<HTMLTextAreaElement>('Note for this item');
    expect(field.maxLength).toBe(200);
    // Keyboard: the field takes focus by Tab like any other control.
    field.focus();
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value: '  <b>extra</b> crispy  ' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]).toEqual([
      {
        type: 'LineChanged',
        lineId: 'l-bread',
        line: { ...BREAD, note: '<b>extra</b> crispy' },
      },
    ]);
    // Shown trimmed, as plain text: never as markup.
    expect(await within(bread()).findByText('Note: <b>extra</b> crispy')).toBeTruthy();
    expect(bread().querySelector('b')).toBeNull();

    fireEvent.click(bread());
    sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByLabelText<HTMLTextAreaElement>('Note for this item').value).toBe(
      '<b>extra</b> crispy',
    );
    // Cleared: the note goes, nothing else changes.
    fireEvent.change(within(sheet).getByLabelText('Note for this item'), {
      target: { value: '   ' },
    });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(revises()).toHaveLength(2);
    });
    expect(revises()[1]).toEqual([{ type: 'LineChanged', lineId: 'l-bread', line: BREAD }]);
  });

  it('Done with the note unchanged sends nothing; a quantity change keeps the typed note', async () => {
    setUp([BREAD]);
    renderEntry();
    const bread = () => ticket().getByRole('button', { name: /×.*Bread Sticks/ });
    fireEvent.click(bread());
    let sheet = await screen.findByRole('dialog');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(hub.callsTo('POST', REVISE)).toHaveLength(0);

    fireEvent.click(bread());
    sheet = await screen.findByRole('dialog');
    fireEvent.change(within(sheet).getByLabelText('Note for this item'), {
      target: { value: 'No salt' },
    });
    fireEvent.click(within(sheet).getByRole('button', { name: 'One more' }));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]).toEqual([
      { type: 'LineChanged', lineId: 'l-bread', line: { ...BREAD, quantity: 2, note: 'No salt' } },
    ]);
  });
});

describe('the order note', () => {
  it('is a real button, and a saved note shows under the header, tappable to edit', async () => {
    setUp([BREAD]);
    renderEntry();
    const button = ticket().getByRole('button', { name: 'Order note' });
    expect(button.tagName).toBe('BUTTON');
    expect(button.textContent).toContain('Order note');
    fireEvent.click(button);
    let sheet = await screen.findByRole('dialog', { name: 'Order note' });
    fireEvent.change(within(sheet).getByRole('textbox'), { target: { value: 'Call on arrival' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save note' }));
    const shown = await ticket().findByRole('button', { name: /^Order note: .*Call on arrival/ });
    expect(within(shown).getByText('“Call on arrival”')).toBeTruthy();
    fireEvent.click(shown);
    sheet = await screen.findByRole('dialog', { name: 'Order note' });
    expect(within(sheet).getByDisplayValue('Call on arrival')).toBeTruthy();
  });
});
