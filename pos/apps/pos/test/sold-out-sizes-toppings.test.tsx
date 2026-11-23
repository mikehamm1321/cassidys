import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { tappableSizeKeys, type MenuDocument } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { PizzaBuilder } from '../src/builder';
import { lunchTiles } from '../src/order/lunch/lunchSpecials';
import { OptionsSheet } from '../src/order/OptionsSheet';
import { menuView } from '../src/order/menuView';
import { SoldOutSheet, sizeRows } from '../src/order/SoldOutSheet';
import { FakeHub, envelope } from './fake-hub';
import { fakeQuote } from './builder/harness';

/**
 * Q-80 (owner, 2026-11-22): sizes and toppings can be marked sold out in one tap too, only by
 * a manager; a cashier's terminal asks for a manager's PIN. The builder shows what is out.
 */
const menu = cassidysMenu('loc_hub');
const VERSION = '019a4b2c-0000-7000-8000-0000000000aa';
const CHALLENGE = 'e'.repeat(64);
const OVERRIDE_ID = '0190a000-0000-7000-8000-00000000d0aa';
const WAIT = { timeout: 5000 };
const SIZE_URL = '/v1/menu/sizes/large/availability';
const TOPPING_URL = '/v1/menu/modifiers/mushroom/availability';

const sizeAnswer = (available: boolean) => ({
  status: 200,
  body: {
    sizeKey: 'large',
    available,
    menuVersionId: VERSION,
    version: 5,
    changed: true,
    itemIds: ['pizza_cheese'],
  },
});
const toppingAnswer = (available: boolean) => ({
  status: 200,
  body: { modifierId: 'mushroom', available, menuVersionId: VERSION, version: 5, changed: true },
});

function withOut(change: (doc: MenuDocument) => void): MenuDocument {
  const doc = structuredClone(menu);
  change(doc);
  return doc;
}
const largeOut = (doc: MenuDocument) => {
  for (const i of doc.items)
    for (const v of i.variants) if (v.sizeKey === 'large') v.available = false;
};
const mushroomOut = (doc: MenuDocument) => {
  const m = doc.modifiers.find((x) => x.id === 'mushroom');
  if (m !== undefined) m.available = false;
};
const row = (name: string) =>
  screen.getByText(name, { selector: 'li span' }).closest('li') as HTMLElement;

describe('the sold out sheet: sizes and toppings (Q-80)', () => {
  let hub: FakeHub;
  beforeEach(() => {
    hub = new FakeHub();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('lists real sizes only, never the "Regular" of one-size items', () => {
    const keys = sizeRows(menu).map((r) => r.sizeKey);
    expect(keys).toContain('large');
    expect(keys).not.toContain('regular');
  });

  it('lists exactly the sizes the hub accepts (one rule: a size some pizza comes in)', () => {
    expect(new Set(sizeRows(menu).map((r) => r.sizeKey))).toEqual(tappableSizeKeys(menu));
  });

  it('says that Back in stock undoes this tap only: a back-office mark stays (R-89)', () => {
    render(<SoldOutSheet menu={menu} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sizes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark Large sold out' }));
    expect(
      screen.getByText(
        /Back in stock later turns Large back on for the items this turns off; one turned off in the back office stays off\.$/,
      ),
    ).toBeTruthy();
  });

  it('says plainly what a size tap does, then marks it out through the hub', async () => {
    hub.on('POST', SIZE_URL, () => sizeAnswer(false)).install();
    const onChanged = vi.fn();
    render(<SoldOutSheet menu={menu} onChanged={onChanged} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sizes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark Large sold out' }));
    expect(
      screen.getByText(
        /^Large is sold out on every terminal, the website and phone orders until you turn it back on\./,
      ),
    ).toBeTruthy();
    expect(hub.callsTo('POST', SIZE_URL)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Mark sold out' }));
    expect(
      await screen.findByText('Large is sold out. It is no longer offered.', {}, WAIT),
    ).toBeTruthy();
    expect(hub.callsTo('POST', SIZE_URL)[0]?.body).toEqual({ available: false });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(
      within(row('Large')).getByRole('button', { name: 'Put Large back in stock' }),
    ).toBeTruthy();
  });

  it('a topping: marked out after the question, and back with one tap', async () => {
    hub
      .on('POST', TOPPING_URL, (call) =>
        toppingAnswer((call.body as { available: boolean }).available),
      )
      .install();
    render(<SoldOutSheet menu={menu} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Toppings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark Mushroom sold out' }));
    expect(screen.getByText(/Pizzas that come with it are made without it/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Mark sold out' }));
    const back = await screen.findByRole('button', { name: 'Put Mushroom back in stock' }, WAIT);
    fireEvent.click(back);
    expect(await screen.findByText('Mushroom is back in stock.', {}, WAIT)).toBeTruthy();
    expect(hub.callsTo('POST', TOPPING_URL).map((c) => c.body)).toEqual([
      { available: false },
      { available: true },
    ]);
  });

  it("on a cashier's terminal a manager types their PIN, and that one change goes through", async () => {
    hub
      .on('POST', SIZE_URL, (call) =>
        (call.body as { overrideId?: string }).overrideId === undefined
          ? envelope(403, 'PERMISSION_DENIED', 'Only a manager can mark a size sold out or back', {
              details: { permission: 'MENU_PUBLISH', overridable: true, challenge: CHALLENGE },
            })
          : sizeAnswer(false),
      )
      .on('POST', '/v1/auth/override', () => ({
        status: 201,
        body: {
          overrideId: OVERRIDE_ID,
          approvedBy: { id: '0190a000-0000-7000-8000-00000000e001', displayName: 'Riley' },
          permission: 'MENU_PUBLISH',
          expiresAt: '2026-11-22T20:02:00.000Z',
        },
      }))
      .install();
    render(<SoldOutSheet menu={menu} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sizes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark Large sold out' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark sold out' }));
    expect(await screen.findByRole('group', { name: 'Manager PIN' }, WAIT)).toBeTruthy();
    expect(screen.getByText(/mark this sold out or back in stock/)).toBeTruthy();
    for (const digit of ['2', '2', '2', '2'])
      fireEvent.click(screen.getByRole('button', { name: digit }));
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(
      await screen.findByText('Large is sold out. It is no longer offered.', {}, WAIT),
    ).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/auth/override')[0]?.body).toMatchObject({
      permission: 'MENU_PUBLISH',
      challenge: CHALLENGE,
    });
    const calls = hub.callsTo('POST', SIZE_URL);
    expect(calls[1]?.body).toEqual({ available: false, overrideId: OVERRIDE_ID });
  });

  const largeOf = (doc: MenuDocument, itemId: string) =>
    doc.items.find((i) => i.id === itemId)?.variants.find((x) => x.sizeKey === 'large');

  it('a size off for one item in the back office says so, and is still in stock to mark out', () => {
    const partial = withOut((doc) => {
      const v = largeOf(doc, 'pizza_cheese');
      if (v !== undefined) v.available = false;
    });
    expect(sizeRows(partial).find((r) => r.sizeKey === 'large')).toMatchObject({
      out: false,
      partly: true,
    });
    render(<SoldOutSheet menu={partial} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sizes' }));
    expect(within(row('Large')).getByText('Out on some items')).toBeTruthy();
    expect(within(row('Large')).getByRole('button', { name: 'Mark Large sold out' })).toBeTruthy();
  });

  it('a size the tap turned off is out, whatever one item has in the back office', () => {
    const tapped = withOut((doc) => {
      for (const i of doc.items)
        for (const v of i.variants)
          if (v.sizeKey === 'large') {
            v.available = false;
            if (i.id !== 'pizza_cheese') v.soldOutByTap = true;
          }
    });
    expect(sizeRows(tapped).find((r) => r.sizeKey === 'large')).toMatchObject({
      out: true,
      partly: false,
    });
    render(<SoldOutSheet menu={tapped} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sizes' }));
    expect(
      within(row('Large')).getByRole('button', { name: 'Put Large back in stock' }),
    ).toBeTruthy();
    // Tapped out on one item while the others sell (the editor brought them back): the tap
    // still has something to bring back, so the row offers it.
    const mixed = withOut((doc) => {
      const v = largeOf(doc, 'pizza_cheese');
      if (v !== undefined) {
        v.available = false;
        v.soldOutByTap = true;
      }
    });
    expect(sizeRows(mixed).find((r) => r.sizeKey === 'large')).toMatchObject({
      out: true,
      partly: false,
    });
  });

  it('a size turned off item by item in the back office: Back in stock says where to turn it on', async () => {
    // The hub changes nothing and answers that it is still out.
    hub
      .on('POST', SIZE_URL, () => ({
        status: 200,
        body: { ...sizeAnswer(false).body, changed: false },
      }))
      .install();
    const onChanged = vi.fn();
    render(<SoldOutSheet menu={withOut(largeOut)} onChanged={onChanged} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sizes' }));
    fireEvent.click(within(row('Large')).getByRole('button', { name: 'Put Large back in stock' }));
    expect(
      await screen.findByText(
        'Large is turned off item by item in the back office. Turn it on there (Items & sizes).',
        {},
        WAIT,
      ),
    ).toBeTruthy();
    expect(onChanged).not.toHaveBeenCalled();
    expect(
      within(row('Large')).getByRole('button', { name: 'Put Large back in stock' }),
    ).toBeTruthy();
  });
});

describe('the pizza builder shows what is sold out (Q-80)', () => {
  afterEach(() => {
    cleanup();
  });
  const mount = (doc: MenuDocument) => {
    const item = doc.items.find((i) => i.id === 'pizza_cheese');
    if (item === undefined) throw new Error('pizza_cheese');
    const fake = fakeQuote();
    render(
      <PizzaBuilder
        menu={doc}
        item={item}
        quote={fake.quote}
        onDone={vi.fn()}
        onCancel={vi.fn()}
      />,
    );
    return fake;
  };

  it('a sold-out size is labelled and cannot be chosen; the builder starts on one in stock', async () => {
    const fake = mount(withOut(largeOut));
    const sizes = within(screen.getByRole('group', { name: 'Size' }));
    const large = sizes.getByRole<HTMLButtonElement>('button', { name: /^Large(?![a-z ])/ });
    expect(large.disabled).toBe(true);
    expect(large.textContent).toMatch(/Sold out/);
    await waitFor(() => {
      expect(fake.last().variantId).not.toBe('large');
    });
  });

  it('a sold-out topping is labelled and cannot be added', () => {
    mount(withOut(mushroomOut));
    const tile = within(
      screen.getByRole('group', { name: 'Toppings' }),
    ).getByRole<HTMLButtonElement>('button', { name: 'Mushroom, sold out' });
    expect(tile.disabled).toBe(true);
    expect(tile.textContent).toMatch(/Sold out/);
  });
});

describe('a sized side with one size sold out (Q-80)', () => {
  afterEach(() => {
    cleanup();
  });

  it('shows the size sold out, cannot choose it, and starts on the one in stock', () => {
    const doc = withOut(largeOut);
    const twists = doc.items.find((i) => i.id === 'garlic_twists');
    if (twists === undefined) throw new Error('garlic_twists');
    const onAdd = vi.fn();
    render(<OptionsSheet view={menuView(doc)} item={twists} onAdd={onAdd} onClose={vi.fn()} />);
    const sizes = within(screen.getByRole('group', { name: 'Size' }));
    const large = sizes.getByRole<HTMLButtonElement>('button', { name: /^Large/ });
    expect(large.disabled).toBe(true);
    expect(large.textContent).toMatch(/Sold out/);
    const small = sizes.getByRole<HTMLButtonElement>('button', { name: /^Small/ });
    expect(small.getAttribute('aria-pressed')).toBe('true');
  });
});

describe('a lunch special whose only size is sold out (Q-80)', () => {
  it('says the pizza is sold out', () => {
    const doc = withOut((d) => {
      for (const i of d.items)
        for (const v of i.variants) if (v.sizeKey === 'personal') v.available = false;
    });
    const at = new Date('2026-11-16T12:00:00-08:00');
    const tile = lunchTiles(doc, 'COUNTER', at, 'America/Los_Angeles').find(
      (t) => t.comboId === 'lunch_pizza_soda',
    );
    expect(tile?.disabledReason).toMatch(/^Sold out: /);
    const normal = lunchTiles(menu, 'COUNTER', at, 'America/Los_Angeles').find(
      (t) => t.comboId === 'lunch_pizza_soda',
    );
    expect(normal?.disabledReason).toBeUndefined();
  });
});
