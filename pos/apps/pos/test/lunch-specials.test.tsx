import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  Adjustment,
  CartLine,
  MenuItem,
  OrderEditEvent,
  OrderSnapshot,
} from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { ApiError } from '../src/api';
import { OrderEntryScreen } from '../src/order/OrderEntryScreen';
import {
  comboRefusal,
  fitsSlot,
  inSpecialWindow,
  lunchTiles,
  removeSpecialEvents,
  slotChoices,
  windowWords,
} from '../src/order/lunch/lunchSpecials';
import { menuView } from '../src/order/menuView';
import { ticketSpecials } from '../src/order/ticketView';
import { memoryOutbox } from '../src/outbox';
import type { LocalOrder, OutboxStore } from '../src/outbox/types';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import { draftSnapshot, envelope, FakeHub, ORDER_ID, pricedLine } from './fake-hub';

/**
 * Owner, 2026-11-14: "then there should be a button for lunch specials", and the flyer: four
 * specials, Mondays to Fridays 11am-4pm. The screen only chooses; the hub prices and judges.
 */
const menu = cassidysMenu('loc_hub');
const view = menuView(menu, { onePizzaGroup: true });
const REVISE = `/v1/orders/${ORDER_ID}/revise`;
const TZ = 'America/Los_Angeles';
// 2026-11-16 is a Monday (Pacific Standard Time in November).
const MONDAY_NOON = new Date('2026-11-16T12:00:00-08:00');
const SATURDAY_NOON = new Date('2026-11-21T12:00:00-08:00');

const combo = (id: string) => {
  const c = menu.combos.find((x) => x.id === id);
  if (c === undefined) throw new Error(`no ${id}`);
  return c;
};
const slot = (comboId: string, slotId: string) => {
  const s = combo(comboId).slots.find((x) => x.id === slotId);
  if (s === undefined) throw new Error(`no ${slotId}`);
  return s;
};

describe('which specials the sheet offers, and when (display only; the hub decides)', () => {
  it('the four flyer specials, named and priced as the menu has them', () => {
    expect(lunchTiles(menu, 'COUNTER', MONDAY_NOON, TZ)).toEqual([
      { comboId: 'lunch_pizza_soda', label: 'Personal pizza and soda', priceCents: 899 },
      { comboId: 'lunch_sandwich_soda', label: 'Sandwich and soda', priceCents: 1149 },
      {
        comboId: 'lunch_pizza_salad_soda',
        label: 'Personal pizza, salad and soda',
        priceCents: 1399,
      },
      { comboId: 'lunch_sandwich_salad_soda', label: 'Sandwich, salad and soda', priceCents: 1459 },
    ]);
  });

  it.each([
    ['2026-11-16T11:00:00-08:00', undefined],
    ['2026-11-16T15:59:00-08:00', undefined],
    ['2026-11-16T16:00:00-08:00', 'Monday to Friday, 11am to 4pm'],
    ['2026-11-16T10:59:00-08:00', 'Monday to Friday, 11am to 4pm'],
    ['2026-11-21T12:00:00-08:00', 'Monday to Friday, 11am to 4pm'],
  ])('at %s the tiles say %s', (at, reason) => {
    for (const tile of lunchTiles(menu, 'COUNTER', new Date(at), TZ))
      expect(tile.disabledReason).toBe(reason);
  });

  // The engine's rule since 108d14e: the small hours of a listed day are the night before.
  it.each([
    ['2026-11-20T23:00:00-08:00', true], // Friday 11pm
    ['2026-11-21T01:00:00-08:00', true], // Saturday 1am: still Friday night
    ['2026-11-21T02:00:00-08:00', false], // until 2am, not at it
    ['2026-11-20T01:00:00-08:00', false], // Friday 1am is Thursday night
    ['2026-11-19T23:00:00-08:00', false], // Thursday 11pm
    ['2026-11-20T21:59:00-08:00', false],
  ])('a Friday 10pm to 2am special at %s: %s', (at, inside) => {
    const late = {
      ...combo('lunch_pizza_soda'),
      days: ['FRI' as const],
      startTime: '22:00',
      endTime: '02:00',
    };
    expect(inSpecialWindow(late, new Date(at), TZ)).toBe(inside);
  });

  it('none for a website order: the storefront has no combo flow yet', () => {
    expect(lunchTiles(menu, 'WEB', MONDAY_NOON, TZ)).toEqual([]);
    expect(lunchTiles(menu, 'PHONE', MONDAY_NOON, TZ)).toHaveLength(4);
  });

  it('a special with something sold out says so', () => {
    const soldOut = structuredClone(menu);
    for (const i of soldOut.items)
      if (i.id === 'soda_16oz' || i.id === 'fountain_soda') i.available = false;
    expect(lunchTiles(soldOut, 'COUNTER', MONDAY_NOON, TZ)[0]?.disabledReason).toBe(
      'Sold out: Soda',
    );
  });

  it('says the window in plain words', () => {
    expect(windowWords(combo('lunch_pizza_soda'))).toBe('Monday to Friday, 11am to 4pm');
    expect(windowWords({ ...combo('lunch_pizza_soda'), days: ['SAT'], startTime: '11:30' })).toBe(
      'Saturday, 11:30am to 4pm',
    );
  });

  it('a slot’s items: the six sandwiches, the two sodas, the Personal cheese pizza only', () => {
    expect(
      slotChoices(menu, slot('lunch_sandwich_soda', 'sandwich')).map((i) => i.id),
    ).toHaveLength(6);
    expect(slotChoices(menu, slot('lunch_pizza_soda', 'soda')).map((i) => i.id)).toEqual([
      'soda_16oz',
      'fountain_soda',
    ]);
    const pizza = slotChoices(menu, slot('lunch_pizza_soda', 'pizza'));
    expect(pizza.map((i) => [i.id, i.variants.map((v) => v.id)])).toEqual([
      ['pizza_cheese', ['personal']],
    ]);
  });

  it('a specialty or another size is not the special’s pizza', () => {
    const s = slot('lunch_pizza_soda', 'pizza');
    const line = (itemId: string, variantId: string): CartLine => ({
      itemId,
      variantId,
      quantity: 1,
      modifiers: [],
    });
    expect(fitsSlot(menu, s, line('pizza_cheese', 'personal'))).toBe(true);
    expect(fitsSlot(menu, s, line('pizza_cheese', 'small'))).toBe(false);
    expect(fitsSlot(menu, s, line('pizza_combination', 'personal'))).toBe(false);
  });

  it('reads the hub’s refusal of a special in its own words', () => {
    const refused = new ApiError(422, 'ORDER_NOT_PRICEABLE', 'The order cannot be priced', {
      errors: [
        {
          code: 'COMBO_INVALID',
          message:
            'Lunch special: Sandwich and soda is only offered Mon/Tue/Wed/Thu/Fri 11:00–16:00',
        },
      ],
    });
    expect(comboRefusal(refused)).toBe(
      'Lunch special: Sandwich and soda is only offered Mon/Tue/Wed/Thu/Fri 11:00–16:00',
    );
    expect(comboRefusal(new Error('x'))).toBeUndefined();
  });
});

// ---- the hub, as the order screen sees it ----

/** Made-up but consistent cents, the way the hub would send them (never worked out on screen). */
const PRICE: Readonly<Record<string, number>> = {
  pizza_cheese: 814,
  soda_16oz: 269,
  fountain_soda: 269,
  sandwich_turkey: 989,
  sandwich_pastrami: 989,
  salad: 979,
  garlic_bread: 399,
};
const SAVING: Readonly<Record<string, number>> = {
  lunch_pizza_soda: -184,
  lunch_sandwich_soda: -109,
};

/** When the order on screen was started (the hub's `createdAt`): the specials are judged then. */
let startedAt = MONDAY_NOON.toISOString();

function hubSnapshot(lines: CartLine[], revision: number): OrderSnapshot {
  const base = draftSnapshot({ type: 'PICKUP' }, revision) as unknown as OrderSnapshot;
  const priced = lines.map((l) => pricedLine(menu, l, PRICE[l.itemId] ?? 100));
  const groups = new Map<string, { comboId: string; instance: string; lineIds: string[] }>();
  for (const l of lines) {
    if (l.combo === undefined) continue;
    const key = `${l.combo.comboId}:${l.combo.instance}`;
    const g = groups.get(key) ?? {
      comboId: l.combo.comboId,
      instance: l.combo.instance,
      lineIds: [],
    };
    g.lineIds.push(l.lineId ?? '');
    groups.set(key, g);
  }
  const adjustments: Adjustment[] = [...groups.values()].map((g) => ({
    id: `combo:${g.comboId}:${g.instance}`,
    kind: 'COMBO',
    label: combo(g.comboId).name,
    cents: SAVING[g.comboId] ?? -1,
    lineIds: g.lineIds,
    requiresManager: false,
  }));
  const subtotal = priced.reduce((s, l) => s + l.extendedCents, 0);
  const discount = adjustments.reduce((s, a) => s - a.cents, 0);
  return {
    ...base,
    createdAt: startedAt,
    cart: { ...base.cart, lines },
    quote: {
      ...QuoteOkSchema.parse(base.quote),
      lines: priced,
      adjustments,
      subtotalCents: subtotal,
      discountCents: discount,
      totalCents: subtotal - discount,
    },
  };
}

const tag = (comboId: string, slotId: string, instance = 'i1') => ({ comboId, instance, slotId });
const SPECIAL: CartLine[] = [
  {
    lineId: 'sw',
    itemId: 'sandwich_turkey',
    variantId: 'regular',
    quantity: 1,
    modifiers: [
      { modifierId: 'sw_american', action: 'ADD', portion: 'WHOLE', quantity: 1 },
      { modifierId: 'side_chips', action: 'ADD', portion: 'WHOLE', quantity: 1 },
    ],
    combo: tag('lunch_sandwich_soda', 'sandwich'),
  },
  {
    lineId: 'so',
    itemId: 'soda_16oz',
    variantId: 'regular',
    quantity: 1,
    modifiers: [{ modifierId: 'coke', action: 'ADD', portion: 'WHOLE', quantity: 1 }],
    combo: tag('lunch_sandwich_soda', 'soda'),
  },
];
const BREAD: CartLine = {
  lineId: 'gb',
  itemId: 'garlic_bread',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};

let hub: FakeHub;
let outbox: OutboxStore;
let snapshot: OrderSnapshot;

function setUp(start: CartLine[] = []) {
  snapshot = hubSnapshot(start, 2);
  hub
    .on('POST', REVISE, (call) => {
      const body = call.body as { events: OrderEditEvent[] };
      let lines = [...snapshot.cart.lines];
      for (const e of body.events) {
        if (e.type === 'LineAdded') lines.push(e.line);
        if (e.type === 'LineVoided') lines = lines.filter((l) => l.lineId !== e.lineId);
        if (e.type === 'LineChanged')
          lines = lines.map((l) => (l.lineId === e.lineId ? e.line : l));
      }
      snapshot = hubSnapshot(lines, snapshot.revision + 1);
      return { status: 200, body: snapshot };
    })
    .on('GET', `/v1/orders/${ORDER_ID}`, () => ({ status: 200, body: snapshot }))
    .install();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(MONDAY_NOON);
  startedAt = MONDAY_NOON.toISOString();
  hub = new FakeHub();
  outbox = memoryOutbox();
});
afterEach(() => {
  vi.useRealTimers();
  delete (globalThis as { fetch?: unknown }).fetch;
});

/** The pizza builder as the shell opens it: each opening waits for the test to answer it. */
function fakeBuilder() {
  const opened: {
    item: MenuItem;
    initial: CartLine | undefined;
    settle: (l?: CartLine) => void;
  }[] = [];
  const buildPizza = vi.fn(
    (item: MenuItem, initial?: CartLine, _quantity?: number, _edit?: unknown, _lock?: unknown) =>
      new Promise<CartLine | undefined>((resolve) => {
        opened.push({ item, initial, settle: resolve });
      }),
  );
  return { buildPizza, opened };
}

function renderEntry(props: Partial<React.ComponentProps<typeof OrderEntryScreen>> = {}) {
  const client = createOrderClient(outbox);
  let current = localFromSnapshot(snapshot);
  const onOrderChanged = vi.fn((next: LocalOrder) => {
    current = next;
    result.rerender(ui());
  });
  const ui = () => (
    <ToastProvider>
      <OrderEntryScreen
        order={current}
        menu={menu}
        client={client}
        sp1
        // Not the Pizza tab, which opens a fresh builder by itself.
        initialCategoryId="drinks"
        onOrderChanged={onOrderChanged}
        onSent={vi.fn()}
        onDone={vi.fn()}
        onDiscarded={vi.fn()}
        {...props}
      />
    </ToastProvider>
  );
  const result = render(ui());
  return result;
}

const revises = () =>
  hub.callsTo('POST', REVISE).map((c) => (c.body as { events: OrderEditEvent[] }).events);
const ticket = () => within(screen.getByRole('complementary', { name: 'Ticket' }));
const openSheet = () => {
  const actions = screen.getByRole('group', { name: 'Order actions' });
  fireEvent.click(within(actions).getByRole('button', { name: 'Lunch specials' }));
  return within(screen.getByRole('dialog', { name: 'Lunch specials' }));
};
const press = (dialog: string, name: string | RegExp) => {
  fireEvent.click(
    within(screen.getByRole('dialog', { name: dialog })).getByRole('button', { name }),
  );
};

describe('the Lunch specials button', () => {
  it('sits beside Discounts and opens four large tiles with the flyer prices', () => {
    setUp();
    renderEntry();
    const actions = within(screen.getByRole('group', { name: 'Order actions' }));
    const names = actions.getAllByRole('button').map((b) => b.textContent);
    expect(names.indexOf('Lunch specials')).toBe(names.indexOf('Discounts') + 1);
    const sheet = openSheet();
    const tile = sheet.getByRole('button', { name: /Personal pizza and soda/ });
    expect(tile.textContent).toContain('$8.99');
    expect(tile.className).toContain('ui-target-lg');
    expect(sheet.getByRole('button', { name: /^Sandwich and soda/ }).textContent).toContain(
      '$11.49',
    );
    expect(
      sheet.getByRole('button', { name: /Personal pizza, salad and soda/ }).textContent,
    ).toContain('$13.99');
    expect(sheet.getByRole('button', { name: /Sandwich, salad and soda/ }).textContent).toContain(
      '$14.59',
    );
  });

  it('on a Saturday the tiles are off and say when the specials are', () => {
    vi.setSystemTime(SATURDAY_NOON);
    startedAt = SATURDAY_NOON.toISOString();
    setUp();
    renderEntry();
    const sheet = openSheet();
    const tile = sheet.getByRole('button', { name: /^Sandwich and soda/ });
    expect(tile.hasAttribute('disabled')).toBe(true);
    expect(tile.textContent).toContain('Monday to Friday, 11am to 4pm');
    fireEvent.click(tile);
    expect(screen.queryByRole('dialog', { name: 'Lunch special: Sandwich and soda' })).toBeNull();
  });

  it('an order started at 3:58 still offers them at 4:30; one started at 4:00 does not', () => {
    vi.setSystemTime(new Date('2026-11-16T16:30:00-08:00'));
    startedAt = new Date('2026-11-16T15:58:00-08:00').toISOString();
    setUp();
    const first = renderEntry();
    const open = openSheet().getByRole('button', { name: /^Sandwich and soda/ });
    expect(open.hasAttribute('disabled')).toBe(false);
    first.unmount();
    startedAt = new Date('2026-11-16T16:00:00-08:00').toISOString();
    vi.setSystemTime(new Date('2026-11-16T12:00:00-08:00'));
    setUp();
    renderEntry();
    const late = openSheet().getByRole('button', { name: /^Sandwich and soda/ });
    expect(late.hasAttribute('disabled')).toBe(true);
  });

  it('not the next day: an order started Friday at lunch offers none on Saturday evening', () => {
    vi.setSystemTime(new Date('2026-11-21T19:00:00-08:00'));
    startedAt = new Date('2026-11-20T12:00:00-08:00').toISOString();
    setUp();
    renderEntry();
    const tile = openSheet().getByRole('button', { name: /^Sandwich and soda/ });
    expect(tile.hasAttribute('disabled')).toBe(true);
  });
});

describe('ringing up a special, one question at a time', () => {
  it('Sandwich and soda: the sandwich and its questions, then the soda; one change with both', async () => {
    setUp();
    renderEntry();
    fireEvent.click(openSheet().getByRole('button', { name: /^Sandwich and soda/ }));
    const step = () =>
      within(screen.getByRole('dialog', { name: 'Lunch special: Sandwich and soda' }));
    expect(step().getByText('1 of 2: Sandwich')).toBeTruthy();
    // The pastrami says what it adds (the menu's upgrade); nothing is priced here.
    expect(step().getByRole('button', { name: /Pastrami Sandwich/ }).textContent).toContain(
      '+$1.00',
    );
    fireEvent.click(step().getByRole('button', { name: /Turkey Sandwich/ }));
    // One each in a special: the panel shows no − and +.
    expect(step().queryByRole('button', { name: 'Fewer' })).toBeNull();
    expect(step().queryByRole('button', { name: /^One more/ })).toBeNull();
    // The sandwich keeps its own questions: cheese, chips or salad, then the last page.
    fireEvent.click(step().getByRole('button', { name: /American cheese/ }));
    fireEvent.click(step().getByRole('button', { name: /^Chips/ }));
    fireEvent.click(step().getByRole('button', { name: /^Next/ }));
    expect(step().getByText('2 of 2: Soda')).toBeTruthy();
    expect(revises()).toEqual([]);
    fireEvent.click(step().getByRole('button', { name: /16 oz Bottled Soda/ }));
    fireEvent.click(step().getByRole('button', { name: /^Coke/ }));
    fireEvent.click(step().getByRole('button', { name: /^Next/ }));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    const events = revises()[0] ?? [];
    expect(events.map((e) => e.type)).toEqual(['LineAdded', 'LineAdded']);
    const added = events.flatMap((e) => (e.type === 'LineAdded' ? [e.line] : []));
    expect(added.map((l) => [l.itemId, l.quantity, l.combo?.comboId, l.combo?.slotId])).toEqual([
      ['sandwich_turkey', 1, 'lunch_sandwich_soda', 'sandwich'],
      ['soda_16oz', 1, 'lunch_sandwich_soda', 'soda'],
    ]);
    // One special: both lines share one instance.
    expect(added[0]?.combo?.instance).toBe(added[1]?.combo?.instance);
    expect(added[0]?.modifiers.map((m) => m.modifierId)).toEqual(['sw_american', 'side_chips']);
    expect(screen.queryByRole('dialog', { name: 'Lunch special: Sandwich and soda' })).toBeNull();
    // The ticket groups them under the special, then the hub's saving; not again in the totals.
    await waitFor(() => {
      expect(ticket().getByText('Special saving')).toBeTruthy();
    });
    const group = ticket().getByRole('group', {
      name: 'Special: Lunch special: Sandwich and soda',
    });
    expect(group).toBeTruthy();
    expect(ticket().getAllByText('-$1.09')).toHaveLength(1);
    expect(ticket().getByText('$9.89')).toBeTruthy();
    expect(ticket().getByText('$2.69')).toBeTruthy();
  });

  it('Personal pizza and soda: the pizza builder offers the Personal only; a fountain soda needs no question', async () => {
    setUp();
    const { buildPizza, opened } = fakeBuilder();
    renderEntry({ buildPizza });
    fireEvent.click(openSheet().getByRole('button', { name: /Personal pizza and soda/ }));
    await waitFor(() => {
      expect(opened).toHaveLength(1);
    });
    expect(opened[0]?.item.variants.map((v) => v.sizeKey)).toEqual(['personal']);
    // Locked: no specialty tiles, only the Personal, no split (the builder's own option).
    expect(buildPizza.mock.calls[0]?.[4]).toEqual({ sizeKeys: ['personal'] });
    expect(opened[0]?.initial).toMatchObject({ itemId: 'pizza_cheese', variantId: 'personal' });
    // The sheet steps aside while the builder is open beside the ticket.
    expect(screen.queryByRole('dialog', { name: /Lunch special/ })).toBeNull();
    await act(async () => {
      opened[0]?.settle({
        itemId: 'pizza_cheese',
        variantId: 'personal',
        quantity: 1,
        modifiers: [{ modifierId: 'pepperoni', action: 'ADD', portion: 'WHOLE', quantity: 1 }],
      });
      await Promise.resolve();
    });
    const step = within(
      await screen.findByRole('dialog', { name: 'Lunch special: Personal pizza and soda' }),
    );
    expect(step.getByText('2 of 2: Soda')).toBeTruthy();
    fireEvent.click(step.getByRole('button', { name: /Fountain Soda/ }));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    const added = (revises()[0] ?? []).flatMap((e) => (e.type === 'LineAdded' ? [e.line] : []));
    expect(added.map((l) => [l.itemId, l.variantId, l.combo?.slotId])).toEqual([
      ['pizza_cheese', 'personal', 'pizza'],
      ['fountain_soda', 'regular', 'soda'],
    ]);
  });

  it('a specialty from the builder is not the special’s pizza: it says so and asks again; Cancel drops the special', async () => {
    setUp();
    const { buildPizza, opened } = fakeBuilder();
    renderEntry({ buildPizza });
    fireEvent.click(openSheet().getByRole('button', { name: /Personal pizza and soda/ }));
    await waitFor(() => {
      expect(opened).toHaveLength(1);
    });
    await act(async () => {
      opened[0]?.settle({
        itemId: 'pizza_combination',
        variantId: 'personal',
        quantity: 1,
        modifiers: [],
      });
      await Promise.resolve();
    });
    expect(await screen.findByText('Not the special’s pizza')).toBeTruthy();
    await waitFor(() => {
      expect(opened).toHaveLength(2);
    });
    await act(async () => {
      opened[1]?.settle(undefined);
      await Promise.resolve();
    });
    expect(screen.queryByRole('dialog', { name: /Lunch special/ })).toBeNull();
    expect(revises()).toEqual([]);
  });

  it('Cancel special leaves the ticket as it was', () => {
    setUp([BREAD]);
    renderEntry();
    fireEvent.click(openSheet().getByRole('button', { name: /^Sandwich and soda/ }));
    const name = 'Lunch special: Sandwich and soda';
    fireEvent.click(
      within(screen.getByRole('dialog', { name })).getByRole('button', { name: /Ham Sandwich/ }),
    );
    press(name, /Swiss cheese/);
    press(name, /^Chips/);
    press(name, /^Next/);
    // On the soda now; the sandwich is not on the ticket.
    const dialog = within(screen.getByRole('dialog', { name }));
    const cancel = dialog.getAllByRole('button', { name: 'Cancel special' })[0];
    if (cancel === undefined) throw new Error('no Cancel special');
    fireEvent.click(cancel);
    expect(screen.queryByRole('dialog', { name })).toBeNull();
    expect(revises()).toEqual([]);
    expect(ticket().queryByText(/Ham Sandwich/)).toBeNull();
  });

  it('shows the hub’s refusal plainly when the hub’s clock says the specials are over', async () => {
    vi.setSystemTime(new Date('2026-11-16T15:59:30-08:00'));
    setUp();
    renderEntry();
    hub.on('POST', REVISE, () =>
      envelope(
        422,
        'ORDER_NOT_PRICEABLE',
        'The order cannot be priced as it stands; fix the listed problems and retry',
        {
          details: {
            errors: [
              {
                code: 'COMBO_INVALID',
                message:
                  'Lunch special: Sandwich and soda is only offered Mon/Tue/Wed/Thu/Fri 11:00–16:00',
                path: 'lines.0.combo',
                suggestions: [],
              },
            ],
          },
        },
      ),
    );
    fireEvent.click(openSheet().getByRole('button', { name: /^Sandwich and soda/ }));
    const name = 'Lunch special: Sandwich and soda';
    press(name, /Turkey Sandwich/);
    press(name, /American cheese/);
    press(name, /^Chips/);
    press(name, /^Next/);
    press(name, /Fountain Soda/);
    expect(
      await screen.findByText(
        'Lunch special: Sandwich and soda is only offered Mon/Tue/Wed/Thu/Fri 11:00–16:00',
      ),
    ).toBeTruthy();
    expect(ticket().queryByText(/Turkey Sandwich/)).toBeNull();
  });
});

describe('a special on the ticket', () => {
  it('its lines have no bin of their own; the special’s bin takes all of it off in one change', async () => {
    setUp([BREAD, ...SPECIAL]);
    renderEntry();
    const bins = ticket()
      .getAllByRole('button', { name: /^Remove / })
      .map((b) => b.getAttribute('aria-label'));
    expect(bins).toEqual(['Remove Garlic Bread', 'Remove Lunch special: Sandwich and soda']);
    fireEvent.click(
      ticket().getByRole('button', { name: 'Remove Lunch special: Sandwich and soda' }),
    );
    await waitFor(() => {
      expect(revises()).toEqual([
        [
          { type: 'LineVoided', lineId: 'sw', reason: 'removed before sending' },
          { type: 'LineVoided', lineId: 'so', reason: 'removed before sending' },
        ],
      ]);
    });
    await waitFor(() => {
      expect(ticket().queryByText('Special saving')).toBeNull();
    });
    expect(ticket().getByText('Garlic Bread')).toBeTruthy();
  });

  it('a tap on its soda reopens the soda’s question; the change keeps the line in the special', async () => {
    setUp([...SPECIAL]);
    renderEntry();
    fireEvent.click(ticket().getByRole('button', { name: /16 oz Bottled Soda/ }));
    const name = 'Lunch special: Sandwich and soda';
    const dialog = within(screen.getByRole('dialog', { name }));
    expect(dialog.getByText('Change: Soda')).toBeTruthy();
    expect(dialog.getByRole('button', { name: /^Coke/ }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(dialog.getByRole('button', { name: /^Sprite/ }));
    fireEvent.click(dialog.getByRole('button', { name: /^Next/ }));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    const [event] = revises()[0] ?? [];
    expect(event).toMatchObject({
      type: 'LineChanged',
      lineId: 'so',
      line: {
        lineId: 'so',
        itemId: 'soda_16oz',
        quantity: 1,
        combo: { comboId: 'lunch_sandwich_soda', instance: 'i1', slotId: 'soda' },
        modifiers: [{ modifierId: 'sprite' }],
      },
    });
  });

  it('a tap on its pizza reopens the builder seeded with the line; Remove there takes the special off', async () => {
    const pizza: CartLine = {
      lineId: 'pz',
      itemId: 'pizza_cheese',
      variantId: 'personal',
      quantity: 1,
      modifiers: [{ modifierId: 'ham', action: 'ADD', portion: 'WHOLE', quantity: 1 }],
      combo: tag('lunch_pizza_soda', 'pizza', 'p1'),
    };
    const soda: CartLine = {
      lineId: 'fs',
      itemId: 'fountain_soda',
      variantId: 'regular',
      quantity: 1,
      modifiers: [],
      combo: tag('lunch_pizza_soda', 'soda', 'p1'),
    };
    setUp([pizza, soda]);
    const edits: (() => void)[] = [];
    const opened: CartLine[] = [];
    const buildPizza = vi.fn(
      (_item: MenuItem, initial?: CartLine, _q?: number, edit?: { onRemove: () => void }) =>
        new Promise<CartLine | undefined>((resolve) => {
          if (initial !== undefined) opened.push(initial);
          if (edit !== undefined)
            edits.push(() => {
              resolve(undefined);
              edit.onRemove();
            });
        }),
    );
    renderEntry({ buildPizza });
    fireEvent.click(ticket().getByRole('button', { name: /Personal Cheese Pizza/ }));
    await waitFor(() => {
      expect(opened).toHaveLength(1);
    });
    expect(opened[0]).toMatchObject({ lineId: 'pz', modifiers: [{ modifierId: 'ham' }] });
    await act(async () => {
      edits[0]?.();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(revises()).toEqual([
        [
          { type: 'LineVoided', lineId: 'pz', reason: 'removed before sending' },
          { type: 'LineVoided', lineId: 'fs', reason: 'removed before sending' },
        ],
      ]);
    });
  });
});

describe('the ticket’s special groups (ticketView)', () => {
  it('groups by special in ticket order with the hub’s saving, only while the hub’s snapshot is shown', () => {
    const order = localFromSnapshot(hubSnapshot([BREAD, ...SPECIAL], 3));
    expect(ticketSpecials(order, view)).toEqual([
      {
        key: 'lunch_sandwich_soda\u0000i1',
        comboId: 'lunch_sandwich_soda',
        instance: 'i1',
        name: 'Lunch special: Sandwich and soda',
        lineIds: ['sw', 'so'],
        saving: { id: 'combo:lunch_sandwich_soda:i1', cents: -109 },
      },
    ]);
    const waiting: LocalOrder = { ...order, queued: 1 };
    expect(ticketSpecials(waiting, view)[0]?.saving).toBeUndefined();
    expect(removeSpecialEvents(order, 'lunch_sandwich_soda\u0000i1', true)).toEqual([
      { type: 'LineVoided', lineId: 'sw', reason: 'removed after sending' },
      { type: 'LineVoided', lineId: 'so', reason: 'removed after sending' },
    ]);
  });
});

describe('the item options panel filling a special’s slot', () => {
  it('hides − and + (one each); on its own it keeps them', async () => {
    const { ItemOptionsPanel } = await import('../src/order/ItemOptionsPanel');
    const soda = menu.items.find((i) => i.id === 'soda_16oz');
    if (soda === undefined) throw new Error('no soda');
    const onAdd = vi.fn();
    const { unmount } = render(
      <ItemOptionsPanel view={view} item={soda} onAdd={onAdd} onClose={vi.fn()} oneEach />,
    );
    expect(screen.queryByRole('button', { name: 'Fewer' })).toBeNull();
    expect(screen.queryByRole('button', { name: /^One more/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Coke/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Next/ }));
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ quantity: 1 }));
    unmount();
    render(<ItemOptionsPanel view={view} item={soda} onAdd={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Fewer' })).toBeTruthy();
  });
});

describe('a special on a sent order', () => {
  it('its bin asks a manager once (ORDER_VOID_SENT) and sends the whole special again approved', async () => {
    setUp([...SPECIAL]);
    snapshot = { ...snapshot, fulfillmentStatus: 'ACCEPTED', displayNumber: 12 };
    const approved = hub.calls.length;
    hub
      .on('POST', REVISE, (call) => {
        const body = call.body as { overrideId?: string; events: OrderEditEvent[] };
        if (body.overrideId !== 'ov-1')
          return envelope(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
            details: {
              permission: 'ORDER_VOID_SENT',
              overridable: true,
              challenge: 'c'.repeat(64),
            },
          });
        const ids = new Set(
          body.events.flatMap((e) => (e.type === 'LineVoided' ? [e.lineId] : [])),
        );
        const lines = snapshot.cart.lines.filter((l) => !ids.has(l.lineId ?? ''));
        snapshot = {
          ...hubSnapshot(lines, snapshot.revision + 1),
          fulfillmentStatus: 'ACCEPTED',
          displayNumber: 12,
        };
        return { status: 200, body: snapshot };
      })
      .on('POST', '/v1/auth/override', () => ({
        status: 201,
        body: {
          overrideId: 'ov-1',
          approvedBy: { id: 'e-mgr', displayName: 'Manager (dev)', roleId: 'MANAGER' },
          permission: 'ORDER_VOID_SENT',
          expiresAt: '2026-11-16T20:05:00.000Z',
        },
      }));
    renderEntry();
    fireEvent.click(
      ticket().getByRole('button', { name: 'Remove Lunch special: Sandwich and soda' }),
    );
    const ask = await screen.findByRole('dialog', { name: /Manager approval needed/ });
    expect(ask.textContent).toContain('remove Lunch special: Sandwich and soda');
    for (const d of '9999') fireEvent.click(within(ask).getByRole('button', { name: d }));
    fireEvent.click(within(ask).getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(revises()).toHaveLength(2);
    });
    const voids = [
      { type: 'LineVoided', lineId: 'sw', reason: 'removed after sending' },
      { type: 'LineVoided', lineId: 'so', reason: 'removed after sending' },
    ];
    expect(revises()).toEqual([voids, voids]);
    expect(hub.calls.length).toBeGreaterThan(approved);
    await waitFor(() => {
      expect(ticket().queryByText('Lunch special: Sandwich and soda')).toBeNull();
    });
  });
});
