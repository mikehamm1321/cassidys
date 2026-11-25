import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CartLine, OrderEditEvent, OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { App } from '../src/App';
import { memoryOutbox } from '../src/outbox';
import { DEVICE_TOKEN, FakeHub, ORDER_ID, draftSnapshot, pricedLine } from './fake-hub';

/**
 * Owner, 2026-11-13: "When a pizza that was already added is selected, it needs to go back
 * to listing its ingredients' buttons in the table on the right like when they first place
 * the order." The real shell and builder: a tap on the ticket line opens the same builder,
 * seeded from the line, in place of the Pizza tab's fresh one.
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

let hub: FakeHub;
let snapshot: OrderSnapshot;

function priced(lines: CartLine[], base: OrderSnapshot): OrderSnapshot {
  const pricedLines = lines.map((l) => pricedLine(menu, l, 2189));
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

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  snapshot = priced([PIZZA], draftSnapshot({ type: 'PICKUP' }) as unknown as OrderSnapshot);
  hub = new FakeHub()
    .withAuth()
    .withOrders()
    // The order on screen already has a pizza on it.
    .on('POST', '/v1/orders', () => ({ status: 201, body: snapshot }))
    .on('GET', `/v1/orders/${ORDER_ID}`, () => ({ status: 200, body: snapshot }))
    .on('POST', REVISE, (call) => {
      let lines = [...snapshot.cart.lines];
      for (const e of (call.body as { events: OrderEditEvent[] }).events) {
        if (e.type === 'LineAdded') lines.push(e.line);
        if (e.type === 'LineChanged')
          lines = lines.map((l) => (l.lineId === e.lineId ? e.line : l));
        if (e.type === 'LineVoided') lines = lines.filter((l) => l.lineId !== e.lineId);
      }
      snapshot = priced(lines, snapshot);
      return { status: 200, body: snapshot };
    })
    // The builder's own price check is away: the pizza is saved unpriced (M3-T13).
    .on('POST', '/v1/orders/quote', { status: 0 });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function openOrder(): Promise<void> {
  localStorage.setItem('cassidys.pos.deviceToken', DEVICE_TOKEN);
  hub.install();
  render(<App outbox={memoryOutbox()} />);
  await screen.findByRole('heading', { name: 'Sign in' });
  for (const d of '1234') fireEvent.click(screen.getByRole('button', { name: d }));
  await act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    return Promise.resolve();
  });
  await screen.findByRole('heading', { name: 'Main menu' });
  await act(() => Promise.resolve());
  fireEvent.keyDown(window, { key: 'F6' });
  // The Pizza tab's own fresh builder is open, size first.
  const builder = await screen.findByRole('region', { name: 'Pizza builder' });
  expect(within(builder).getByRole('heading', { name: 'Pizza' })).toBeTruthy();
}

const ticket = () => within(screen.getByRole('complementary', { name: 'Ticket' }));
const line = () => ticket().getByRole('button', { name: /×.*Large Combination/ });
const builder = () => screen.getByRole('region', { name: 'Pizza builder' });
const revises = () =>
  hub.callsTo('POST', REVISE).map((c) => (c.body as { events: OrderEditEvent[] }).events);

/** The editing builder has come up, seeded from the line. */
async function editing(): Promise<HTMLElement> {
  await within(builder()).findByRole('heading', { name: /Large Combination/ });
  return builder();
}

async function nextEnabled(region: HTMLElement): Promise<void> {
  await waitFor(() => {
    expect(within(region).getByRole('button', { name: /^Next/ }).hasAttribute('disabled')).toBe(
      false,
    );
  });
}

describe('tapping a pizza on the ticket (wave 17)', () => {
  it('opens its ingredient tiles in the centre, seeded from the line; Next sends one LineChanged', async () => {
    await openOrder();
    fireEvent.click(line());
    const region = await editing();
    expect(screen.queryByRole('dialog')).toBeNull();
    // Seeded: the size, the removed topping, the note.
    const ingredients = within(region).getByRole('region', { name: 'Ingredients' });
    expect(within(ingredients).getByRole('button', { name: /^Pepperoni/ })).toBeTruthy();
    expect(within(region).getByText('Note: Well done')).toBeTruthy();
    // The line is shown as the one being changed, in its own place.
    expect(
      ticket().getByLabelText('Being changed: Large Combination').getAttribute('aria-current'),
    ).toBe('true');
    // The note control is a labelled button; Remove is offered while editing.
    const actions = within(region).getByRole('group', { name: 'Pizza actions' });
    expect(within(actions).getByRole('button', { name: /^Pizza note/ })).toBeTruthy();
    expect(within(actions).getByRole('button', { name: 'Remove' })).toBeTruthy();

    fireEvent.click(within(actions).getByRole('button', { name: /^One more/ }));
    await nextEnabled(region);
    fireEvent.click(within(actions).getByRole('button', { name: /^Next/ }));
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    const events = revises()[0] ?? [];
    expect(events.map((e) => e.type)).toEqual(['LineChanged']);
    expect(events[0]).toMatchObject({
      lineId: 'l-pizza',
      line: {
        lineId: 'l-pizza',
        itemId: 'pizza_combination',
        variantId: 'large',
        quantity: 2,
        note: 'Well done',
        modifiers: [{ modifierId: 'mushroom', action: 'REMOVE' }],
      },
    });
    // A fresh pizza waits again; nothing else was sent (the Pizza tab's builder added nothing).
    await within(await screen.findByRole('region', { name: 'Pizza builder' })).findByRole(
      'heading',
      { name: 'Pizza' },
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(revises()).toHaveLength(1);
  });

  it('the pizza note has the preset buttons; a tap adds to the note (note 2)', async () => {
    await openOrder();
    fireEvent.click(line());
    const region = await editing();
    const actions = within(region).getByRole('group', { name: 'Pizza actions' });
    fireEvent.click(within(actions).getByRole('button', { name: /^Pizza note/ }));
    const presets = within(region).getByRole('group', { name: 'Note presets' });
    fireEvent.click(within(presets).getByRole('button', { name: 'Pesto as sauce' }));
    const field = within(region).getByLabelText<HTMLTextAreaElement>('Note for this pizza');
    expect(field.value).toBe('Well done, Pesto as sauce');
    fireEvent.click(within(presets).getByRole('button', { name: 'Pesto as sauce' }));
    expect(field.value).toBe('Well done');
  });

  it('Remove in the builder takes the line off', async () => {
    await openOrder();
    fireEvent.click(line());
    const region = await editing();
    fireEvent.click(
      within(within(region).getByRole('group', { name: 'Pizza actions' })).getByRole('button', {
        name: 'Remove',
      }),
    );
    await waitFor(() => {
      expect(revises()).toEqual([
        [{ type: 'LineVoided', lineId: 'l-pizza', reason: 'removed before sending' }],
      ]);
    });
    await ticket().findByText('Nothing on the ticket yet.');
  });

  it('keyboard: the line takes focus, the builder opens focused, Escape leaves the line as it was', async () => {
    await openOrder();
    line().focus();
    expect(document.activeElement).toBe(line());
    fireEvent.click(line());
    const region = await editing();
    await waitFor(() => {
      expect(document.activeElement).toBe(region);
    });
    fireEvent.keyDown(region, { key: 'Escape' });
    await within(await screen.findByRole('region', { name: 'Pizza builder' })).findByRole(
      'heading',
      { name: 'Pizza' },
    );
    expect(hub.callsTo('POST', REVISE)).toHaveLength(0);
    expect(line().getAttribute('aria-current')).toBeNull();
    expect(within(line()).getByText('Note: Well done')).toBeTruthy();
  });

  it('keyboard: Enter in the editing builder saves the change', async () => {
    await openOrder();
    fireEvent.click(line());
    const region = await editing();
    fireEvent.keyDown(region, { key: '3' });
    await within(region).findByText('× 3');
    await nextEnabled(region);
    fireEvent.keyDown(region, { key: 'Enter' });
    await waitFor(() => {
      expect(revises()).toHaveLength(1);
    });
    expect(revises()[0]?.[0]).toMatchObject({
      type: 'LineChanged',
      lineId: 'l-pizza',
      line: { quantity: 3 },
    });
  });
});
