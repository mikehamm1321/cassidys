import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CartLine, OrderEditEvent, OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrderEntryScreen } from '../src/order/OrderEntryScreen';
import { memoryOutbox } from '../src/outbox';
import type { LocalOrder, OutboxStore } from '../src/outbox/types';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import { draftSnapshot, envelope, FakeHub, ORDER_ID, pricedLine } from './fake-hub';

/**
 * Owner, 2026-11-23: "When I added something to the sandwich like pepperoni, there was no way
 * for me to remove it." An extra is an optional many-of choice: tapping its tile again takes it
 * off, on a new item and on a line opened again from the ticket.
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
  quantity: 1,
  modifiers: [add('sw_swiss'), add('side_salad'), add('ranch_dressing'), add('sw_onion')],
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

function renderEntry() {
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
      />
    </ToastProvider>
  );
  const result = render(ui(localFromSnapshot(snapshot)));
  return result;
}

const revises = () =>
  hub.callsTo('POST', REVISE).map((c) => (c.body as { events: OrderEditEvent[] }).events);
const ticket = () => within(screen.getByRole('complementary', { name: 'Ticket' }));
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
const extras = (panel: HTMLElement) => band(panel, 'Choices');
const pressed = (region: HTMLElement, name: string) =>
  within(region).getByRole('button', { name }).getAttribute('aria-pressed');

async function openSandwich(name: string) {
  fireEvent.click(screen.getByRole('button', { name: /^Sandwiches/ }));
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(`^${name}`) }));
  return screen.findByRole('region', { name });
}

describe('an extra added to a sandwich comes off by tapping its tile again', () => {
  it('new item: Pepperoni on, then off; the chip count and the line follow', async () => {
    setUp([]);
    renderEntry();
    const panel = await openSandwich('Salami Sandwich');
    tap(band(panel, 'Forced choice: Cheese'), 'Swiss cheese');
    tap(band(panel, 'Forced choice: Side'), 'Side green salad');
    tap(band(panel, 'Forced choice: Dressing'), 'Thousand Island');
    tap(extras(panel), 'Pepperoni');
    expect(pressed(extras(panel), 'Pepperoni')).toBe('true');
    expect(steps(panel)).toContain('Extras (1) · Comes with');
    tap(extras(panel), 'Pepperoni');
    expect(pressed(extras(panel), 'Pepperoni')).toBe('false');
    expect(steps(panel)).toContain('Extras · Comes with');
    fireEvent.click(nextButton(panel));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]?.[0]).toMatchObject({
      type: 'LineAdded',
      line: { modifiers: [add('sw_swiss'), add('side_salad'), add('thousand_island')] },
    });
  });

  it('a line opened from the ticket: its own extra comes off, and a new one too', async () => {
    setUp([SANDWICH]);
    renderEntry();
    fireEvent.click(ticket().getByRole('button', { name: /×.*Pastrami Sandwich/ }));
    const panel = await screen.findByRole('region', { name: 'Pastrami Sandwich' });
    expect(steps(panel)).toContain('Extras (1) · Comes with');
    tap(extras(panel), 'Onion');
    expect(pressed(extras(panel), 'Onion')).toBe('false');
    expect(steps(panel)).toContain('Extras · Comes with');
    tap(extras(panel), 'Pepperoni');
    expect(steps(panel)).toContain('Extras (1) · Comes with');
    tap(extras(panel), 'Pepperoni');
    expect(steps(panel)).toContain('Extras · Comes with');
  });

  it('a required single choice is changed by picking another, never tapped off', async () => {
    setUp([SANDWICH]);
    renderEntry();
    fireEvent.click(ticket().getByRole('button', { name: /×.*Pastrami Sandwich/ }));
    const panel = await screen.findByRole('region', { name: 'Pastrami Sandwich' });
    fireEvent.click(step(panel, /^Cheese/));
    // Tapping the answer already given leaves it given (it only moves on to the next step).
    tap(band(panel, 'Forced choice: Cheese'), 'Swiss cheese');
    expect(steps(panel)).toContain('Cheese: Swiss cheese');
    fireEvent.click(step(panel, /^Cheese/));
    expect(pressed(band(panel, 'Forced choice: Cheese'), 'Swiss cheese')).toBe('true');
    expect(nextButton(panel).hasAttribute('disabled')).toBe(false);
  });

  it('added with Pepperoni, then opened from the ticket: Pepperoni comes off and is saved off', async () => {
    setUp([]);
    renderEntry();
    const panel = await openSandwich('Salami Sandwich');
    tap(band(panel, 'Forced choice: Cheese'), 'Swiss cheese');
    tap(band(panel, 'Forced choice: Side'), 'Side green salad');
    tap(band(panel, 'Forced choice: Dressing'), 'Thousand Island');
    tap(extras(panel), 'Pepperoni');
    fireEvent.click(nextButton(panel));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    fireEvent.click(await ticket().findByRole('button', { name: /×.*Salami Sandwich/ }));
    const again = await screen.findByRole('region', { name: 'Salami Sandwich' });
    expect(steps(again)).toContain('Extras (1) · Comes with');
    expect(pressed(extras(again), 'Pepperoni')).toBe('true');
    tap(extras(again), 'Pepperoni');
    expect(steps(again)).toContain('Extras · Comes with');
    fireEvent.click(nextButton(again));
    await waitFor(() => {
      expect(revises()).toHaveLength(2);
    });
    expect(revises()[1]?.[0]).toMatchObject({
      type: 'LineChanged',
      line: { modifiers: [add('sw_swiss'), add('side_salad'), add('thousand_island')] },
    });
  });
});
