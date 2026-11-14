import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type {
  CartLine,
  OrderEditEvent,
  OrderSnapshot,
  PricedOrderSnapshot,
} from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { PizzaBuilder } from '../src/builder';
import { OrderEntryScreen, type BuildPizza } from '../src/order/OrderEntryScreen';
import { Ticket } from '../src/order/Ticket';
import type { TicketLineView } from '../src/order/ticketView';
import { memoryOutbox } from '../src/outbox';
import type { LocalOrder, OutboxStore } from '../src/outbox/types';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import { draftSnapshot, envelope, FakeHub, ORDER_ID, pricedLine } from './fake-hub';

/**
 * Owner, 2026-11-14: "I didn't see a clear way to cancel an item, for example I made a pizza,
 * clicked discard and it ended the whole ticket instead of that one item." Every ticket line
 * gets its own bin; the order's button says it throws away the order.
 */
const menu = cassidysMenu('loc_hub');
const REVISE = `/v1/orders/${ORDER_ID}/revise`;
const CANCEL = `/v1/orders/${ORDER_ID}/cancel`;
const noop = () => undefined;

const PIZZA: CartLine = {
  lineId: 'l-pizza',
  itemId: 'pizza_combination',
  variantId: 'large',
  quantity: 1,
  modifiers: [],
};
const BREAD: CartLine = {
  lineId: 'l-bread',
  itemId: 'breadsticks',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};

// ---- The Ticket on its own ----

const view = (lineId: string, name: string): TicketLineView => ({
  lineId,
  quantity: 1,
  name,
  modifiers: '',
  priced: undefined,
});

function ticketAlone(
  props: Partial<React.ComponentProps<typeof Ticket>> & { lines: TicketLineView[] },
) {
  const order = localFromSnapshot(
    draftSnapshot({ type: 'PICKUP' }, 2) as unknown as PricedOrderSnapshot,
  );
  render(
    <Ticket
      order={order}
      busy={false}
      sent={false}
      onLine={noop}
      onToggleComplimentary={noop}
      onNote={noop}
      onSend={noop}
      onDone={noop}
      onDiscard={noop}
      onCancelOrder={noop}
      {...props}
    />,
  );
  return within(screen.getByRole('complementary', { name: 'Ticket' }));
}

describe('a bin on every ticket line', () => {
  it('names the line, sits beside the row (not inside it) and carries the touch-size class', () => {
    const t = ticketAlone({
      lines: [view('l-1', 'Large Combination'), view('l-2', 'Bread Sticks')],
      onRemoveLine: noop,
    });
    for (const name of ['Large Combination', 'Bread Sticks']) {
      const bin = t.getByRole('button', { name: `Remove ${name}` });
      expect(bin.className).toContain('pos-ticket-remove');
      expect(bin.getAttribute('type')).toBe('button');
      // A sibling of the row's own button: a tap on it can never be a tap on the row.
      expect(bin.closest('.pos-ticket-line')).toBeNull();
      const row = bin.closest('li');
      expect(row?.querySelector('.pos-ticket-line')?.textContent).toContain(name);
      // At the right end of the row: the last thing in it.
      expect(row?.lastElementChild).toBe(bin);
    }
  });

  it('removes that one line and does not open it; the row still opens the line', () => {
    const onLine = vi.fn();
    const onRemoveLine = vi.fn();
    const t = ticketAlone({
      lines: [view('l-1', 'Large Combination'), view('l-2', 'Bread Sticks')],
      onLine,
      onRemoveLine,
    });
    fireEvent.click(t.getByRole('button', { name: 'Remove Bread Sticks' }));
    expect(onRemoveLine).toHaveBeenCalledTimes(1);
    expect(onRemoveLine).toHaveBeenCalledWith('l-2', 'Bread Sticks');
    expect(onLine).not.toHaveBeenCalled();
    fireEvent.click(t.getByRole('button', { name: /×.*Bread Sticks/ }));
    expect(onLine).toHaveBeenCalledWith('l-2');
    expect(onRemoveLine).toHaveBeenCalledTimes(1);
  });

  it('is off while the order is busy', () => {
    const t = ticketAlone({ lines: [view('l-1', 'Bread Sticks')], busy: true, onRemoveLine: noop });
    expect(t.getByRole('button', { name: 'Remove Bread Sticks' }).hasAttribute('disabled')).toBe(
      true,
    );
  });

  it('shows no bin without a remove action (other screens that show a ticket)', () => {
    const t = ticketAlone({ lines: [view('l-1', 'Bread Sticks')] });
    expect(t.queryByRole('button', { name: /^Remove/ })).toBeNull();
  });

  it('the pizza being built has a bin that cancels only that pizza', () => {
    const onRemoveDraft = vi.fn();
    const onRemoveLine = vi.fn();
    const onLine = vi.fn();
    const t = ticketAlone({
      lines: [view('l-1', 'Bread Sticks')],
      draft: view('draft', 'Medium Cheese Pizza'),
      onLine,
      onRemoveLine,
      onRemoveDraft,
    });
    const row = t.getByLabelText('Being added: Medium Cheese Pizza');
    fireEvent.click(within(row).getByRole('button', { name: 'Remove Medium Cheese Pizza' }));
    expect(onRemoveDraft).toHaveBeenCalledTimes(1);
    expect(onRemoveLine).not.toHaveBeenCalled();
    expect(onLine).not.toHaveBeenCalled();
    // The order's own buttons were not touched.
    expect(t.getByRole('button', { name: 'Remove Bread Sticks' })).toBeTruthy();
  });
});

// ---- The order screen: the bin goes through the same remove path as the builder's Remove ----

let hub: FakeHub;
let outbox: OutboxStore;
let snapshot: OrderSnapshot;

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
      }
      snapshot = priced(next, snapshot);
      return { status: 200, body: snapshot };
    })
    .on('POST', CANCEL, () => ({
      status: 200,
      body: { ...snapshot, fulfillmentStatus: 'CANCELLED' },
    }))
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

/** The order screen; `props` can change between renders (the shell's draft preview does). */
function renderEntry(first: Partial<React.ComponentProps<typeof OrderEntryScreen>> = {}) {
  const client = createOrderClient(outbox);
  let props = first;
  let current = localFromSnapshot(snapshot);
  const onDiscarded = vi.fn();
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
        onOrderChanged={onOrderChanged}
        onSent={vi.fn()}
        onDone={vi.fn()}
        onDiscarded={onDiscarded}
        {...props}
      />
    </ToastProvider>
  );
  const result = render(ui());
  const update = (next: Partial<React.ComponentProps<typeof OrderEntryScreen>>) => {
    props = { ...props, ...next };
    result.rerender(ui());
  };
  return { ...result, onDiscarded, update };
}

function scriptedBuilder() {
  const opened: {
    edit: Parameters<BuildPizza>[3];
    resolve: (line: CartLine | undefined) => void;
  }[] = [];
  const buildPizza = vi.fn<BuildPizza>(
    (_item, _initial, _quantity, edit) =>
      new Promise((resolve) => {
        opened.push({ edit, resolve });
      }),
  );
  return { buildPizza, opened };
}

const ticket = () => within(screen.getByRole('complementary', { name: 'Ticket' }));
const revises = () =>
  hub.callsTo('POST', REVISE).map((c) => (c.body as { events: OrderEditEvent[] }).events);

describe('the bin on the order screen', () => {
  it('takes the one line off as Remove does, without opening it', async () => {
    setUp([PIZZA, BREAD]);
    const { buildPizza } = scriptedBuilder();
    const { onDiscarded } = renderEntry({ buildPizza });
    fireEvent.click(ticket().getByRole('button', { name: 'Remove Large Combination' }));
    await waitFor(() => {
      expect(revises()).toEqual([
        [{ type: 'LineVoided', lineId: 'l-pizza', reason: 'removed before sending' }],
      ]);
    });
    // Not opened for editing, no sheet, the order kept.
    expect(buildPizza).not.toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onDiscarded).not.toHaveBeenCalled();
    expect(hub.callsTo('POST', CANCEL)).toHaveLength(0);
    await waitFor(() => {
      expect(ticket().queryByRole('button', { name: 'Remove Large Combination' })).toBeNull();
    });
    expect(ticket().getByRole('button', { name: 'Remove Bread Sticks' })).toBeTruthy();
  });

  it('on a sent order the hub’s rule and the manager PIN apply, as for Remove', async () => {
    setUp([PIZZA, BREAD], { sent: true, managerForVoid: true });
    renderEntry();
    fireEvent.click(ticket().getByRole('button', { name: 'Remove Bread Sticks' }));
    const approval = await screen.findByRole('dialog', { name: /Manager approval needed/ });
    for (const d of '9999') fireEvent.click(within(approval).getByRole('button', { name: d }));
    fireEvent.click(within(approval).getByRole('button', { name: 'Approve' }));
    await waitFor(() => {
      expect(revises()).toHaveLength(2);
    });
    expect(revises()[1]).toEqual([
      { type: 'LineVoided', lineId: 'l-bread', reason: 'removed after sending' },
    ]);
  });

  it('a new pizza’s bin cancels that pizza only: the builder closes, nothing is sent', () => {
    setUp([BREAD]);
    const onCancelBuilder = vi.fn();
    const { onDiscarded } = renderEntry({
      onCancelBuilder,
      draftLine: {
        line: { ...PIZZA, lineId: 'l-new', variantId: 'medium' },
        priced: undefined,
        pending: true,
      },
    });
    const row = ticket().getByLabelText(/^Being added:/);
    fireEvent.click(within(row).getByRole('button', { name: /^Remove / }));
    expect(onCancelBuilder).toHaveBeenCalledTimes(1);
    expect(hub.callsTo('POST', REVISE)).toHaveLength(0);
    expect(hub.callsTo('POST', CANCEL)).toHaveLength(0);
    expect(onDiscarded).not.toHaveBeenCalled();
    expect(ticket().getByRole('button', { name: 'Remove Bread Sticks' })).toBeTruthy();
  });

  it('the bin on a line open in the builder closes the builder, then takes that line off', async () => {
    setUp([PIZZA, BREAD]);
    const { buildPizza, opened } = scriptedBuilder();
    const onCancelBuilder = vi.fn(() => {
      // The shell settles the open builder as cancelled.
      opened.at(-1)?.resolve(undefined);
    });
    const { update } = renderEntry({ buildPizza, onCancelBuilder });
    fireEvent.click(ticket().getByRole('button', { name: /×.*Large Combination/ }));
    expect(buildPizza).toHaveBeenCalledTimes(1);
    // The shell's preview of the pizza being changed takes the line's place on the ticket.
    update({ draftLine: { line: PIZZA, priced: undefined, pending: true } });
    const row = ticket().getByLabelText(/^Being changed:/);
    fireEvent.click(within(row).getByRole('button', { name: /^Remove / }));
    expect(onCancelBuilder).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(revises()).toEqual([
        [{ type: 'LineVoided', lineId: 'l-pizza', reason: 'removed before sending' }],
      ]);
    });
    // Never both changed and removed.
    expect(
      revises()
        .flat()
        .some((e) => e.type === 'LineChanged'),
    ).toBe(false);
  });
});

describe('words that say what they throw away', () => {
  it('Discard order (Esc) asks “Discard the whole order?” and opens on Keep order', async () => {
    setUp([BREAD]);
    const { onDiscarded } = renderEntry();
    const discard = screen.getByRole('button', { name: 'Discard order' });
    expect(discard.getAttribute('aria-keyshortcuts')).toBe('Esc');
    fireEvent.click(discard);
    const confirm = await screen.findByRole('dialog', { name: 'Discard the whole order?' });
    const keep = within(confirm).getByRole('button', { name: 'Keep order' });
    expect(document.activeElement).toBe(keep);
    fireEvent.click(keep);
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(hub.callsTo('POST', CANCEL)).toHaveLength(0);
    expect(onDiscarded).not.toHaveBeenCalled();

    // Esc still asks, and the sheet's Discard throws the order away.
    fireEvent.keyDown(window, { key: 'Escape' });
    const again = await screen.findByRole('dialog', { name: 'Discard the whole order?' });
    expect(document.activeElement).toBe(within(again).getByRole('button', { name: 'Keep order' }));
    fireEvent.click(within(again).getByRole('button', { name: 'Discard' }));
    await waitFor(() => {
      expect(onDiscarded).toHaveBeenCalledTimes(1);
    });
    expect(hub.callsTo('POST', CANCEL)[0]?.body).toMatchObject({ reason: 'discarded' });
  });
});

describe('the pizza builder’s Cancel item', () => {
  const pizza = menu.items.find((i) => i.id === 'pizza_cheese');
  const quote = () => new Promise<never>(noop);

  for (const embedded of [true, false]) {
    it(`is named Cancel item and keeps Esc (${embedded ? 'beside the ticket' : 'full screen'})`, () => {
      if (pizza === undefined) throw new Error('no cheese pizza in the test menu');
      const onCancel = vi.fn();
      render(
        <PizzaBuilder
          menu={menu}
          item={pizza}
          quote={quote}
          onDone={noop}
          onCancel={onCancel}
          embedded={embedded}
        />,
      );
      const builder = screen.getByRole('region', { name: 'Pizza builder' });
      expect(within(builder).queryByRole('button', { name: 'Cancel' })).toBeNull();
      const cancel = within(builder).getByRole('button', { name: 'Cancel item' });
      expect(cancel.getAttribute('aria-keyshortcuts')).toBe('Esc');
      fireEvent.click(cancel);
      expect(onCancel).toHaveBeenCalledTimes(1);
      fireEvent.keyDown(builder, { key: 'Escape' });
      expect(onCancel).toHaveBeenCalledTimes(2);
    });
  }
});

// ---- The stylesheets ----

const css = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');
const px = (rule: RegExp, text: string): number => Number(rule.exec(text)?.[1]);

describe('the stylesheets', () => {
  const lines = css('../src/order/ticket-lines.css');
  const look = css('../src/look.css');

  it('the bin is at least 44 px wide and 56 px tall', () => {
    expect(px(/\.pos-ticket-remove \{[^}]*min-width: (\d+)px/, lines)).toBeGreaterThanOrEqual(44);
    expect(px(/\.pos-ticket-remove \{[^}]*min-height: (\d+)px/, lines)).toBeGreaterThanOrEqual(56);
  });

  it('each picture tile of a paged grid is its own size container', () => {
    expect(look).toMatch(
      /\.pb-band-ingredients\.ui-paged-grid > \.ui-tile-pictured:has\(\.food-photo\),[^{]*\.pos-items-band\.ui-paged-grid > \.ui-tile-pictured:has\(\.food-photo\) \{\s*container-type: size;/,
    );
  });

  it('an ingredient or extra photo scales with its tile: 32 px floor, up to 110 px', () => {
    const rule =
      /\.pb-band-ingredients\.ui-paged-grid > \.pb-topping > \.ui-tile-pictured \.food-photo \{([^}]*)\}/.exec(
        look,
      )?.[1] ?? '';
    expect(rule).toMatch(/--food-photo: 110px/);
    expect(rule).toMatch(
      /height: clamp\(\s*32px,\s*min\(100cqh - var\(--food-photo-name\), 100cqw - var\(--food-photo-price\)\),\s*var\(--food-photo\)\s*\)/,
    );
    expect(rule).toMatch(/min-height: 32px/);
  });

  it('the items row photo is as tall as its tile, without a viewport breakpoint', () => {
    expect(look).toMatch(
      /\.pos-items-band\.ui-paged-grid > \.ui-tile-pictured \.food-photo \{[^}]*height: clamp\(32px, min\(100cqh, \d+cqw\)/,
    );
    expect(look).not.toMatch(
      /@media[^{]*\{\s*\.pos-app \.pos-items-band \.ui-tile-pictured \.food-photo/,
    );
  });

  it('a step’s tiles stop at 280 px; the photo is 56 to 160 px; a wordmark is sized by the tile’s width', () => {
    expect(look).toMatch(
      /\.pb-band\.pos-step-grid\.ui-paged-grid > \.ui-tile \{\s*max-height: 280px;/,
    );
    const photo =
      /\.pb-band\.pos-step-grid\.ui-paged-grid > \.ui-tile-pictured \.food-photo \{([^}]*)\}/.exec(
        look,
      )?.[1] ?? '';
    expect(px(/--food-photo: (\d+)px/, photo)).toBeGreaterThanOrEqual(72);
    expect(photo).toMatch(
      /height: clamp\(56px, min\(100cqh - [^,]+, 100cqw\), var\(--food-photo\)\)/,
    );
    expect(photo).toMatch(/min-height: 56px/);
    expect(look).toMatch(
      /\.pb-band\.pos-step-grid\.ui-paged-grid > \.ui-tile-pictured \.food-photo-logo \{[^}]*width: min\(100cqw,/,
    );
  });
});
