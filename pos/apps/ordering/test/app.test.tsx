import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CartLine } from '@cassidys/contracts';
import { App } from '../src/App';
import { MENU } from './fixtures';

/**
 * M8-T03b/T04b: a customer orders on the storefront. The ordering service is scripted here;
 * every price on screen is one it sent.
 */
interface Call {
  method: string;
  path: string;
  body: unknown;
  key: string | null;
}

const ORDER = '019a4b2c-0000-7000-8000-0000000000a1';
const PRICES: Record<string, number> = { personal: 1000, large: 3000, regular: 269 };

describe('ordering online (M8-T03b, M8-T04b)', () => {
  let calls: Call[];
  let store: Record<string, unknown>;
  let orderAnswers: (() => Response)[];
  let status: Record<string, unknown>;
  let quoteFails: string | null;
  let dearer: number;
  let menuVersionNow: string;
  let menu: typeof MENU;
  let statusAnswer: (() => Response) | null;
  /** How many menu reads fail before one works (w87). */
  let menuFails: number;
  /** The shop's hours are over: a quote without a chosen time is refused, as the engine does. */
  let closedNow: boolean;
  const json = (body: unknown, code = 200) =>
    new Response(JSON.stringify(body), {
      status: code,
      headers: { 'content-type': 'application/json' },
    });
  const refusal = (code: number, name: string, message: string, details?: unknown) =>
    json({ error: { code: name, message, retryable: false, details } }, code);
  const priced = (lines: CartLine[]) => {
    const subtotal = lines.reduce((n, l) => n + (PRICES[l.variantId] ?? 0) * l.quantity, 0);
    return {
      ok: true,
      lines: lines.map((l) => ({
        lineId: l.lineId,
        itemId: l.itemId,
        quantity: l.quantity,
        extendedCents: (PRICES[l.variantId] ?? 0) * l.quantity,
        kitchen: { name: l.itemId, modifiers: [] },
      })),
      adjustments: [],
      fees: [],
      taxes: [],
      complimentary: [
        { ruleId: 'ranch', label: 'Ranch', quantity: 1, declined: false, reasons: [] },
      ],
      subtotalCents: subtotal,
      discountCents: 0,
      feeCents: 0,
      taxCents: 100,
      totalCents: subtotal + 100 + dearer,
    };
  };

  beforeEach(() => {
    localStorage.clear();
    calls = [];
    quoteFails = null;
    dearer = 0;
    menuVersionNow = 'v';
    menu = MENU;
    statusAnswer = null;
    menuFails = 0;
    closedNow = false;
    store = {
      name: "Cassidy's Pizza",
      phone: '555-0100',
      accepting: true,
      reason: 'OK',
      delivery: false,
    };
    status = {
      orderId: ORDER,
      status: 'ACCEPTED',
      fulfillmentType: 'PICKUP',
      totalCents: 3100,
      displayNumber: 41,
      refusedReason: null,
    };
    orderAnswers = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string, init?: RequestInit) => {
        const body =
          typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
        const headers = new Headers(init?.headers);
        calls.push({
          method: init?.method ?? 'GET',
          path: input,
          body,
          key: headers.get('idempotency-key'),
        });
        if (input === '/v1/store') return Promise.resolve(json(store));
        if (input === '/v1/menu' && menuFails > 0) {
          menuFails -= 1;
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        if (input === '/v1/menu')
          return Promise.resolve(
            json({
              versionId: menuVersionNow,
              timeZone: 'America/Los_Angeles',
              document: menu,
            }),
          );
        if (input === '/v1/quote') {
          if (quoteFails !== null)
            return Promise.resolve(
              json({
                ok: false,
                errors: [{ code: 'ITEM_UNAVAILABLE', message: quoteFails, suggestions: [] }],
              }),
            );
          // A delivery adds its area's fee, as the shop's engine would.
          const asked = body as {
            cart: { lines: CartLine[] };
            deliveryZoneId?: string;
            scheduledAt?: string;
          };
          if (closedNow && asked.scheduledAt === undefined)
            return Promise.resolve(
              json({
                ok: false,
                errors: [
                  {
                    code: 'STORE_CLOSED',
                    message: 'The store is open 11:00–22:00; it is 23:00 now',
                    path: 'context.at',
                    suggestions: [],
                  },
                ],
              }),
            );
          const fee = menu.delivery.zones.find((z) => z.id === asked.deliveryZoneId)?.feeCents ?? 0;
          const answer = priced(asked.cart.lines);
          return Promise.resolve(
            json({ ...answer, feeCents: fee, totalCents: answer.totalCents + fee }),
          );
        }
        if (input === '/v1/orders') {
          const next = orderAnswers.shift();
          if (next === undefined)
            return Promise.resolve(
              json({ orderId: ORDER, statusToken: 't'.repeat(43), status: 'RECEIVED' }, 201),
            );
          try {
            return Promise.resolve(next());
          } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error('failed'));
          }
        }
        if (input.startsWith('/v1/orders/')) {
          if (statusAnswer === null) return Promise.resolve(json(status));
          try {
            return Promise.resolve(statusAnswer());
          } catch (error) {
            return Promise.reject(error instanceof Error ? error : new Error('failed'));
          }
        }
        return Promise.resolve(refusal(404, 'NOT_FOUND', 'Not found'));
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const sheet = () => screen.getByRole('dialog');
  const addCombo = async () => {
    fireEvent.click(await screen.findByRole('button', { name: /Combination/ }));
    fireEvent.click(within(sheet()).getByRole('radio', { name: /Large/ }));
    fireEvent.click(await within(sheet()).findByRole('button', { name: 'Add to order · $30.00' }));
  };
  const checkout = async () => {
    fireEvent.click(await screen.findByRole('button', { name: /View order/ }));
    fireEvent.change(await screen.findByLabelText('Name for the order'), {
      target: { value: 'Pat' },
    });
    fireEvent.change(screen.getByLabelText(/Mobile number/), {
      target: { value: '(503) 555-0142' },
    });
  };
  const orderCalls = () => calls.filter((c) => c.path === '/v1/orders');

  it('shows the menu with the shop`s name and phone, sold-out items marked', async () => {
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Pizza' })).toBeTruthy();
    expect(screen.getByText("Cassidy's Pizza")).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Call 555-0100' }).getAttribute('href')).toBe(
      'tel:5550100',
    );
    expect(screen.getByRole('button', { name: /Combination.*from \$10\.00/ })).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>('button', { name: /Water.*Sold out today/ }).disabled,
    ).toBe(true);
    expect(screen.queryByText('Fountain Soda')).toBeNull();
  });

  it('builds an item with the shop`s price, asks for a required choice first, and adds it', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: /Bottled Soda/ }));
    // Nothing is priced or added before the flavor is chosen.
    const add = within(sheet()).getByRole<HTMLButtonElement>('button', { name: 'Choose flavor' });
    expect(add.disabled).toBe(true);
    expect(calls.some((c) => c.path === '/v1/quote')).toBe(false);
    fireEvent.click(within(sheet()).getByRole('radio', { name: 'Sprite' }));
    fireEvent.click(within(sheet()).getByRole('button', { name: 'One more' }));
    fireEvent.click(await within(sheet()).findByRole('button', { name: 'Add to order · $5.38' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(await screen.findByRole('button', { name: 'View order · 2 items' })).toBeTruthy();
    const quoted = calls.filter((c) => c.path === '/v1/quote').at(-1)?.body as {
      fulfillmentType: string;
      cart: { lines: CartLine[] };
    };
    expect(quoted.fulfillmentType).toBe('PICKUP');
    expect(quoted.cart.lines[0]).toMatchObject({
      itemId: 'soda',
      quantity: 2,
      modifiers: [{ modifierId: 'sprite', action: 'ADD', portion: 'WHOLE' }],
    });
  });

  it('Tab stays inside an open item sheet, both ways round', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: /Bottled Soda/ }));
    const close = within(sheet()).getByRole('button', { name: 'Close' });
    expect(document.activeElement).toBe(close);
    // Back from the first stop goes to the last one in the sheet, not to the menu behind.
    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    const back = document.activeElement;
    expect(back).not.toBe(close);
    expect(back instanceof HTMLElement && sheet().contains(back)).toBe(true);
    // And forward from the last stop returns to the first.
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(close);
    // Focus that got out (a click behind) is brought back in.
    screen.getByRole<HTMLButtonElement>('button', { name: /Combination/ }).focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(sheet().contains(document.activeElement)).toBe(true);
  });

  it('choosing another item behind an open sheet starts that item fresh', async () => {
    render(<App />);
    // A keyboard reaches the menu behind the sheet: the pizza's size must not follow.
    fireEvent.click(await screen.findByRole('button', { name: /Combination/ }));
    fireEvent.click(within(sheet()).getByRole('radio', { name: /Large/ }));
    fireEvent.click(screen.getByRole('button', { name: /Bottled Soda/ }));
    expect(within(sheet()).getByRole('heading', { name: 'Bottled Soda' })).toBeTruthy();
    // The soda asks for its own required choice again, and nothing of the pizza is sent.
    expect(
      within(sheet()).getByRole<HTMLButtonElement>('button', { name: 'Choose flavor' }).disabled,
    ).toBe(true);
    fireEvent.click(within(sheet()).getByRole('radio', { name: 'Sprite' }));
    await within(sheet()).findByRole('button', { name: /Add to order/ });
    const quoted = calls.filter((c) => c.path === '/v1/quote').at(-1)?.body as {
      cart: { lines: CartLine[] };
    };
    const soda = quoted.cart.lines[0];
    expect(soda?.itemId).toBe('soda');
    expect(soda?.variantId).not.toBe('large');
  });

  it('a pizza: size, a half topping, something left off; the order remembers it after a reload', async () => {
    const first = render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: /Combination/ }));
    fireEvent.click(within(sheet()).getByRole('radio', { name: /Large/ }));
    fireEvent.click(within(sheet()).getByRole('checkbox', { name: 'Black Olives' }));
    fireEvent.click(within(sheet()).getByRole('button', { name: 'Left half' }));
    fireEvent.click(within(sheet()).getByRole('checkbox', { name: 'Mushroom' }));
    expect(
      within(sheet()).getByRole<HTMLInputElement>('checkbox', { name: /Bacon/ }).disabled,
    ).toBe(true);
    fireEvent.click(await within(sheet()).findByRole('button', { name: 'Add to order · $30.00' }));
    await screen.findByRole('button', { name: 'View order · 1 item' });
    first.unmount();
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: 'View order · 1 item' }));
    expect(await screen.findByText('1 × Large Combination')).toBeTruthy();
    expect(screen.getByText('left half: Black Olives, no Mushroom')).toBeTruthy();
    // The hub's quote here says the order earns 1 free Ranch. Owner 2026-11-24: "Remove from
    // everything except the delivery receipts": the cart shows the money and no free item.
    expect((await screen.findByText('Total, paid at pickup')).nextElementSibling?.textContent).toBe(
      '$31.00',
    );
    const totals = screen.getByText('Subtotal').closest('dl');
    expect(totals?.textContent).not.toMatch(/Free|Ranch|\$0\.00/);
    expect(totals?.firstElementChild?.textContent).toBe('Subtotal$30.00');
    expect(screen.queryByText(/Free:/)).toBeNull();
    expect(screen.queryByText(/Ranch/)).toBeNull();
  });

  it('places the order with the total the customer saw, then shows the shop`s answer', async () => {
    render(<App />);
    await addCombo();
    await checkout();
    const place = await screen.findByRole<HTMLButtonElement>('button', {
      name: 'Place order · $31.00 at pickup',
    });
    fireEvent.click(place);
    expect(await screen.findByRole('heading', { name: 'Order #41 accepted' })).toBeTruthy();
    expect(screen.getByText(/Pay/).textContent).toMatch(/\$31\.00/);
    const sent = orderCalls()[0];
    expect(sent?.key).toMatch(/\S{16,}/);
    expect(sent?.body).toMatchObject({
      fulfillment: { type: 'PICKUP' },
      customer: { name: 'Pat', phone: '+15035550142' },
      payment: 'AT_PICKUP',
      expectedTotalCents: 3100,
    });
    // The status is read with the order's own secret, in a header.
    expect(calls.some((c) => c.path === `/v1/orders/${ORDER}`)).toBe(true);
    // The order is finished: a new one starts from an empty cart.
    fireEvent.click(screen.getByRole('button', { name: 'Start a new order' }));
    expect(await screen.findByRole('heading', { name: 'Pizza' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /View order/ })).toBeNull();
  });

  describe('a text when the shop accepts the order (M8-T07b)', () => {
    // A text goes out only for what a person at the shop decided, never for an automatic
    // refusal, so the box promises no more than that.
    const box = () =>
      screen.queryByRole<HTMLInputElement>('checkbox', {
        name: /^Text me when the shop accepts or cancels my order$/,
      });

    it('is not offered, and nothing about texts is sent, while the shop cannot text', async () => {
      render(<App />);
      await addCombo();
      await checkout();
      expect(box()).toBeNull();
      fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
      await screen.findByRole('heading', { name: 'Order #41 accepted' });
      expect(orderCalls()[0]?.body).not.toHaveProperty('textOptIn');
    });

    it('is the customer`s own choice: off until ticked, and only a tick is sent', async () => {
      store = { ...store, texts: true };
      const first = render(<App />);
      await addCombo();
      await checkout();
      expect(box()?.checked).toBe(false);
      // Says what they are agreeing to: one text, about this order, to that number.
      expect(screen.getByText(/about this order only/i)).toBeTruthy();
      expect(screen.getByText(/when the shop accepts your order/i)).toBeTruthy();
      expect(screen.queryByText(/when the shop answers/i)).toBeNull();
      fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
      await screen.findByRole('heading', { name: 'Order #41 accepted' });
      expect(orderCalls()[0]?.body).not.toHaveProperty('textOptIn');
      first.unmount();

      localStorage.clear();
      calls = [];
      render(<App />);
      await addCombo();
      await checkout();
      const tick = box();
      if (tick === null) throw new Error('no checkbox');
      fireEvent.click(tick);
      expect(tick.checked).toBe(true);
      fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
      await screen.findByRole('heading', { name: 'Order #41 accepted' });
      expect(orderCalls()[0]?.body).toMatchObject({
        textOptIn: true,
        customer: { phone: '+15035550142' },
      });
    });

    it('a tick made before the shop stops offering texts is not sent', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        store = { ...store, texts: true };
        render(<App />);
        await addCombo();
        await checkout();
        const tick = box();
        if (tick === null) throw new Error('no checkbox');
        fireEvent.click(tick);
        // The shop switches texts off; the page asks how the shop is every 30 seconds.
        store = { ...store, texts: false };
        await vi.advanceTimersByTimeAsync(30_000);
        await waitFor(() => {
          expect(box()).toBeNull();
        });
        fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
        await screen.findByRole('heading', { name: 'Order #41 accepted' });
        expect(orderCalls()[0]?.body).not.toHaveProperty('textOptIn');
      } finally {
        vi.useRealTimers();
      }
    });

    it('the choice is part of the press: locked, and sent again unchanged after a reload', async () => {
      store = { ...store, texts: true };
      orderAnswers = [lost];
      const before = render(<App />);
      await addCombo();
      await checkout();
      const tick = box();
      if (tick === null) throw new Error('no checkbox');
      fireEvent.click(tick);
      fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
      await screen.findByRole('button', { name: 'Send again' });
      expect(box()?.disabled).toBe(true);
      before.unmount();
      // The shop has switched texts off since: the kept press still says what was sent.
      store = { ...store, texts: false };
      render(<App />);
      const again = await screen.findByRole('button', { name: 'Send again' });
      expect(box()?.checked).toBe(true);
      expect(box()?.disabled).toBe(true);
      fireEvent.click(again);
      await screen.findByRole('heading', { name: 'Order #41 accepted' });
      const [first, second] = orderCalls();
      expect(first?.body).toMatchObject({ textOptIn: true });
      expect(second?.key).toBe(first?.key);
      expect(second?.body).toEqual(first?.body);
    });

    it('a kept press whose choice cannot be read is dropped, never sent as a yes or a no', async () => {
      const press = (textOptIn: unknown) =>
        JSON.stringify({
          key: 'k',
          at: Date.now() - 60_000,
          checkout: {
            cart: {
              lines: [
                { lineId: 'a', itemId: 'combo', variantId: 'large', quantity: 1, modifiers: [] },
              ],
              couponCodes: [],
            },
            name: 'Pat',
            phone: '+15035550142',
            note: '',
            expectedTotalCents: 3100,
            textOptIn,
          },
        });
      for (const odd of ['yes', 1, false, null]) {
        localStorage.setItem('cassidys.order.press', press(odd));
        const page = render(<App />);
        expect(await screen.findByRole('heading', { name: 'Pizza' })).toBeTruthy();
        expect(localStorage.getItem('cassidys.order.press')).toBeNull();
        page.unmount();
      }
      localStorage.setItem('cassidys.order.press', press(true));
      render(<App />);
      expect(await screen.findByRole('button', { name: 'Send again' })).toBeTruthy();
    });
  });

  it('cannot be placed without a name and a real phone number', async () => {
    render(<App />);
    await addCombo();
    fireEvent.click(await screen.findByRole('button', { name: /View order/ }));
    const place = await screen.findByRole<HTMLButtonElement>('button', { name: /^Place order/ });
    await waitFor(() => {
      expect(place.textContent).toMatch(/\$31\.00/);
    });
    expect(place.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Name for the order'), { target: { value: 'Pat' } });
    fireEvent.change(screen.getByLabelText(/Mobile number/), { target: { value: '555-0142' } });
    expect(place.disabled).toBe(true);
    expect(screen.getByText('Enter a 10-digit US phone number.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText(/Mobile number/), { target: { value: '503 555 0142' } });
    expect(place.disabled).toBe(false);
  });

  const lost = () => {
    throw new TypeError('Failed to fetch');
  };

  it('after a lost reply the same press is sent again, never a second order', async () => {
    orderAnswers = [lost];
    render(<App />);
    await addCombo();
    await checkout();
    fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/will not be ordered twice/);
    // Until the shop answers, the order and the details stay exactly as they were sent.
    expect(screen.getByLabelText<HTMLInputElement>('Name for the order').disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>(/Mobile number/).disabled).toBe(true);
    expect(screen.getByLabelText<HTMLInputElement>(/Note for the shop/).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: 'Add more' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Send again' }));
    await screen.findByRole('heading', { name: 'Order #41 accepted' });
    const [first, second] = orderCalls();
    expect(second?.key).toBe(first?.key);
    expect(second?.body).toEqual(first?.body);
    expect(localStorage.getItem('cassidys.order.press')).toBeNull();
  });

  it('a reload after a lost reply still sends the same press, not a new order', async () => {
    orderAnswers = [lost];
    const before = render(<App />);
    await addCombo();
    await checkout();
    fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
    await screen.findByRole('button', { name: 'Send again' });
    before.unmount();
    // The page opens on the waiting press: the same details, locked, one thing to do.
    render(<App />);
    const again = await screen.findByRole('button', { name: 'Send again' });
    expect(screen.getByLabelText<HTMLInputElement>('Name for the order').value).toBe('Pat');
    expect(screen.getByRole('alert').textContent).toMatch(/will not be ordered twice/);
    fireEvent.click(again);
    await screen.findByRole('heading', { name: 'Order #41 accepted' });
    const [first, second] = orderCalls();
    expect(orderCalls()).toHaveLength(2);
    expect(second?.key).toBe(first?.key);
    expect(second?.body).toEqual(first?.body);
  });

  it('an error from something in between is not an answer; the shop`s own refusal is', async () => {
    orderAnswers = [
      () => json({}, 502),
      () => refusal(503, 'STORE_PAUSED', 'The shop is not taking online orders right now.'),
    ];
    render(<App />);
    await addCombo();
    await checkout();
    fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
    fireEvent.click(await screen.findByRole('button', { name: 'Send again' }));
    // The shop said no in its own words: nothing was ordered, the customer may change things.
    expect((await screen.findByRole('alert')).textContent).toMatch(/not taking online orders/);
    expect(screen.getByLabelText<HTMLInputElement>('Name for the order').disabled).toBe(false);
    expect(orderCalls()[1]?.key).toBe(orderCalls()[0]?.key);
    expect(localStorage.getItem('cassidys.order.press')).toBeNull();
  });

  it('a press kept too long, or one that cannot be read, is dropped', async () => {
    const press = (at: number) =>
      JSON.stringify({
        key: 'k',
        at,
        checkout: {
          cart: {
            lines: [
              { lineId: 'a', itemId: 'combo', variantId: 'large', quantity: 1, modifiers: [] },
            ],
            couponCodes: [],
          },
          name: 'Pat',
          phone: '+15035550142',
          note: '',
          expectedTotalCents: 3100,
        },
      });
    for (const kept of [press(Date.now() - 31 * 60_000), '{"key":"k"}', 'x']) {
      localStorage.setItem('cassidys.order.press', kept);
      const page = render(<App />);
      expect(await screen.findByRole('heading', { name: 'Pizza' })).toBeTruthy();
      // And it is gone from the phone, with the name and number in it.
      expect(localStorage.getItem('cassidys.order.press')).toBeNull();
      page.unmount();
    }
    localStorage.setItem('cassidys.order.press', press(Date.now() - 60_000));
    render(<App />);
    expect(await screen.findByRole('button', { name: 'Send again' })).toBeTruthy();
  });

  it('a changed price is asked for again and shown before anything is ordered', async () => {
    orderAnswers = [
      () => {
        dearer = 200;
        return refusal(409, 'PRICE_CHANGED', 'The total changed', { totalCents: 3300 });
      },
    ];
    render(<App />);
    await addCombo();
    await checkout();
    fireEvent.click(await screen.findByRole('button', { name: 'Place order · $31.00 at pickup' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /price changed.*place the order again/i,
    );
    // Still on the order page, nothing placed; the shop is asked again and its new total is
    // the one shown and the one the next press agrees to.
    fireEvent.click(await screen.findByRole('button', { name: 'Place order · $33.00 at pickup' }));
    await screen.findByRole('heading', { name: 'Order #41 accepted' });
    expect(orderCalls()[1]?.key).not.toBe(orderCalls()[0]?.key);
    expect(orderCalls()[1]?.body).toMatchObject({ expectedTotalCents: 3300 });
  });

  it('never shows the price of the choice before: the button waits for the shop', async () => {
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: /Combination/ }));
    // D-9: no size is chosen for the customer, so nothing is priced or can be added yet.
    const waiting = await within(sheet()).findByRole<HTMLButtonElement>('button', {
      name: 'Choose a size',
    });
    expect(waiting.disabled).toBe(true);
    for (const radio of within(sheet()).getAllByRole<HTMLInputElement>('radio', {
      name: /Personal|Large/,
    }))
      expect(radio.checked).toBe(false);
    fireEvent.click(within(sheet()).getByRole('radio', { name: /Personal/ }));
    await within(sheet()).findByRole('button', { name: 'Add to order · $10.00' });
    fireEvent.click(within(sheet()).getByRole('radio', { name: /Large/ }));
    expect(within(sheet()).queryByRole('button', { name: /\$10\.00/ })).toBeNull();
    expect(
      await within(sheet()).findByRole('button', { name: 'Add to order · $30.00' }),
    ).toBeTruthy();
  });

  it('what the phone kept is checked: a broken cart or order is dropped, not a blank page', async () => {
    for (const kept of ['{}', '"x"', '{"lines":[{"lineId":"a"}],"couponCodes":[]}', 'nonsense']) {
      localStorage.setItem('cassidys.order.cart', kept);
      localStorage.setItem('cassidys.order.placed', kept);
      const page = render(<App />);
      expect(await screen.findByRole('heading', { name: 'Pizza' })).toBeTruthy();
      expect(screen.queryByRole('button', { name: /View order/ })).toBeNull();
      page.unmount();
    }
    expect(calls.some((c) => c.path.startsWith('/v1/orders/'))).toBe(false);
  });

  it('an order the shop cannot find or read is over; a shop out of reach is said so', async () => {
    localStorage.setItem(
      'cassidys.order.placed',
      JSON.stringify({ orderId: 'not-an-order', statusToken: 't' }),
    );
    statusAnswer = () => refusal(400, 'INVALID', 'Bad request');
    const bad = render(<App />);
    expect(await screen.findByText('This order is no longer on file.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Start a new order' }));
    expect(localStorage.getItem('cassidys.order.placed')).toBeNull();
    bad.unmount();

    localStorage.setItem(
      'cassidys.order.placed',
      JSON.stringify({ orderId: ORDER, statusToken: 't' }),
    );
    statusAnswer = lost;
    render(<App />);
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /cannot reach the shop right now\. Still trying\. Please call 555-0100\./,
    );
    expect(screen.queryByRole('button', { name: 'Start a new order' })).toBeNull();
  });

  const ZONES = [
    { id: 'near', name: 'Near the shop', feeCents: 300, minimumSubtotalCents: 0, active: true },
    { id: 'far', name: 'Across the river', feeCents: 500, minimumSubtotalCents: 0, active: true },
    { id: 'old', name: 'Old area', feeCents: 100, minimumSubtotalCents: 0, active: false },
  ];
  const delivering = () => {
    store = { ...store, delivery: true };
    menu = { ...MENU, delivery: { ...MENU.delivery, zones: ZONES } };
  };
  const typeAddress = () => {
    const set = (label: RegExp | string, value: string) => {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    };
    set('Street address', ' 42 Oak Street ');
    set(/Apartment or unit/, 'Apt 3');
    set('City', 'Portland');
    set('State', 'OR');
    set('ZIP code', '97214');
    set(/Directions for the driver/, 'Side door');
  };

  it('offers delivery only while the shop takes it online', async () => {
    render(<App />);
    await addCombo();
    await checkout();
    expect(await screen.findByRole('button', { name: /^Place order · / })).toBeTruthy();
    expect(screen.queryByRole('radio', { name: 'Delivery' })).toBeNull();
    expect(screen.queryByLabelText('Street address')).toBeNull();
    expect(screen.getByText(/pick up at the shop · pay at pickup/)).toBeTruthy();
  });

  it('a delivery: area, address, the fee in the total, paid to the driver (M8-T06)', async () => {
    delivering();
    status = { ...status, fulfillmentType: 'DELIVERY', totalCents: 3600 };
    render(<App />);
    expect(await screen.findByText(/pickup or delivery · pay when you get it/)).toBeTruthy();
    await addCombo();
    await checkout();
    await screen.findByRole('button', { name: 'Place order · $31.00 at pickup' });
    fireEvent.click(screen.getByRole('radio', { name: 'Delivery' }));
    // No price until the area is known: never the pickup price on a delivery.
    const place = screen.getByRole<HTMLButtonElement>('button', { name: 'Place order' });
    expect(place.disabled).toBe(true);
    expect(screen.queryByText(/Total, paid/)).toBeNull();
    // Only areas the shop serves now are offered, each with its fee.
    const area = screen.getByLabelText<HTMLSelectElement>('Your delivery area');
    expect([...area.options].map((o) => o.textContent)).toEqual([
      'Choose your area',
      'Near the shop · delivery $3.00',
      'Across the river · delivery $5.00',
    ]);
    fireEvent.change(area, { target: { value: 'far' } });
    const withFee = await screen.findByRole<HTMLButtonElement>('button', {
      name: 'Place order · $36.00 to the driver',
    });
    expect(screen.getByText('Total, paid to the driver').nextElementSibling?.textContent).toBe(
      '$36.00',
    );
    // Not without an address.
    expect(withFee.disabled).toBe(true);
    typeAddress();
    expect(withFee.disabled).toBe(false);
    fireEvent.click(withFee);
    await screen.findByRole('heading', { name: 'Order #41 accepted' });
    expect(screen.getByText(/Pay the driver/).textContent).toMatch(/Pay the driver \$36\.00\./);
    expect(orderCalls()[0]?.body).toMatchObject({
      fulfillment: { type: 'DELIVERY', deliveryZoneId: 'far' },
      address: {
        line1: '42 Oak Street',
        line2: 'Apt 3',
        city: 'Portland',
        region: 'OR',
        postalCode: '97214',
        instructions: 'Side door',
      },
      payment: 'TO_DRIVER',
      expectedTotalCents: 3600,
    });
    const quotes = calls.filter((c) => c.path === '/v1/quote').map((c) => c.body);
    expect(quotes.at(-1)).toMatchObject({ fulfillmentType: 'DELIVERY', deliveryZoneId: 'far' });
  });

  it('back to pickup drops the fee and sends no address', async () => {
    delivering();
    render(<App />);
    await addCombo();
    await checkout();
    fireEvent.click(await screen.findByRole('radio', { name: 'Delivery' }));
    fireEvent.change(screen.getByLabelText('Your delivery area'), { target: { value: 'near' } });
    await screen.findByRole('button', { name: 'Place order · $34.00 to the driver' });
    typeAddress();
    fireEvent.click(screen.getByRole('radio', { name: 'Pickup at the shop' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Place order · $31.00 at pickup' }));
    await screen.findByRole('heading', { name: 'Order #41 accepted' });
    const body = orderCalls()[0]?.body as Record<string, unknown>;
    expect(body['fulfillment']).toEqual({ type: 'PICKUP' });
    expect(body['payment']).toBe('AT_PICKUP');
    expect('address' in body).toBe(false);
  });

  it('a delivery whose reply was lost is sent again whole after a reload, never as a pickup', async () => {
    delivering();
    orderAnswers = [lost];
    const before = render(<App />);
    await addCombo();
    await checkout();
    fireEvent.click(await screen.findByRole('radio', { name: 'Delivery' }));
    fireEvent.change(screen.getByLabelText('Your delivery area'), { target: { value: 'near' } });
    typeAddress();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Place order · $34.00 to the driver' }),
    );
    await screen.findByRole('button', { name: 'Send again' });
    before.unmount();
    // The shop stopped delivering meanwhile: the press that is out there is still a delivery.
    store = { ...store, delivery: false };
    render(<App />);
    const again = await screen.findByRole('button', { name: 'Send again' });
    expect(screen.getByLabelText<HTMLInputElement>('Street address').value).toBe('42 Oak Street');
    expect(screen.getByLabelText<HTMLInputElement>('Street address').disabled).toBe(true);
    // The choice itself is locked with the rest (the whole group is disabled).
    expect(
      (await screen.findByRole<HTMLFieldSetElement>('group', { name: 'How do you want it?' }))
        .disabled,
    ).toBe(true);
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Delivery' }).checked).toBe(true);
    fireEvent.click(again);
    await screen.findByRole('heading', { name: 'Order #41 accepted' });
    const [first, second] = orderCalls();
    expect(second?.key).toBe(first?.key);
    expect(second?.body).toEqual(first?.body);
    expect(second?.body).toMatchObject({ fulfillment: { type: 'DELIVERY' }, payment: 'TO_DRIVER' });

    // A kept delivery press that cannot be read whole is dropped, not sent as a pickup.
    localStorage.setItem(
      'cassidys.order.press',
      JSON.stringify({
        key: 'k',
        at: Date.now(),
        checkout: {
          cart: {
            lines: [
              { lineId: 'a', itemId: 'combo', variantId: 'large', quantity: 1, modifiers: [] },
            ],
            couponCodes: [],
          },
          name: 'Pat',
          phone: '+15035550142',
          note: '',
          expectedTotalCents: 3400,
          delivery: { zoneId: 'near', address: { line1: '42 Oak Street' } },
        },
      }),
    );
    cleanup();
    localStorage.removeItem('cassidys.order.placed');
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'Pizza' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send again' })).toBeNull();
  });

  it('an order for a later time carries that time; as soon as possible carries none (M8-T06b)', async () => {
    render(<App />);
    await addCombo();
    await checkout();
    const when = await screen.findByLabelText<HTMLSelectElement>('When do you want it?');
    expect(when.value).toBe('');
    expect(when.options[0]?.textContent).toBe('As soon as possible');
    // No hours on this menu: quarter hours for the next eight hours, in the shop's time.
    expect(when.options.length).toBeGreaterThan(20);
    expect(when.options[1]?.textContent).toMatch(
      /^(Today|Tomorrow) \d{1,2}:(00|15|30|45) (AM|PM)$/,
    );
    const wanted = when.options[3]?.value ?? '';
    expect(Date.parse(wanted)).toBeGreaterThan(Date.now() + 29 * 60_000);
    fireEvent.change(when, { target: { value: wanted } });
    status = { ...status, scheduledAt: wanted };
    fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
    await screen.findByRole('heading', { name: 'Order #41 accepted' });
    expect(orderCalls()[0]?.body).toMatchObject({
      fulfillment: { type: 'PICKUP', scheduledAt: wanted },
    });
    expect(screen.getByText(/It is for (Today|Tomorrow) \d/)).toBeTruthy();
  });

  it('tells the customer before checkout when "as soon as possible" is past the last-order time (w68)', async () => {
    menu = { ...MENU, lastOrder: { TUE: { allOrders: '21:50', delivery: '21:00' } } };
    // Only the clock is faked, so the screen's own timers and the test's waits still run.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // Tuesday 21:55 on the shop's clock: past 9:50 pm for pickup; tomorrow stays open.
      vi.setSystemTime(new Date('2026-11-11T05:55:00Z'));
      render(<App />);
      await addCombo();
      await checkout();
      const notice = await screen.findByText(
        'We stop taking orders at 9:50 pm. You can choose a time tomorrow, or call the shop.',
      );
      expect(notice.getAttribute('role')).toBe('status');
      const when = screen.getByLabelText<HTMLSelectElement>('When do you want it?');
      expect(when.options.length).toBeGreaterThan(1);
      // Nothing offered tonight is past the limit; a choice of time takes the notice away.
      expect(when.options[1]?.textContent).toMatch(/^Tomorrow /);
      fireEvent.change(when, { target: { value: when.options[1]?.value ?? '' } });
      expect(
        screen.queryByText(/We stop taking orders at 9:50 pm. You can choose a time tomorrow/),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a closed shop takes an order for later: it says to choose a time, and prices for that time (A6-04)', async () => {
    const day = [{ open: '11:00', close: '22:00' }];
    menu = {
      ...MENU,
      hours: { MON: day, TUE: day, WED: day, THU: day, FRI: day, SAT: day, SUN: day },
    };
    closedNow = true;
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-11T07:00:00Z')); // Tuesday 23:00 at the shop
      render(<App />);
      // The item is priced for a time the shop is open, so it can be added tonight.
      await addCombo();
      const sheetQuote = calls.find((c) => c.path === '/v1/quote')?.body as {
        scheduledAt?: string;
      };
      expect(sheetQuote.scheduledAt).toBe('2026-11-11T19:00:00.000Z'); // tomorrow 11:00
      await checkout();
      const notice = await screen.findByText(
        'We are closed now. Choose a time to order for later.',
      );
      expect(notice.getAttribute('role')).toBe('status');
      // Said once, in plain words: not the shop's engine wording as well.
      expect(screen.queryByText(/it is 23:00 now/)).toBeNull();
      const place = screen.getByRole<HTMLButtonElement>('button', { name: 'Place order' });
      expect(place.disabled).toBe(true);

      const when = screen.getByLabelText<HTMLSelectElement>('When do you want it?');
      expect(when.options[1]?.textContent).toBe('Tomorrow 11:00 AM');
      const wanted = when.options[2]?.value ?? '';
      fireEvent.change(when, { target: { value: wanted } });
      expect(screen.queryByText(/We are closed now/)).toBeNull();
      await waitFor(() => {
        const last = calls.filter((c) => c.path === '/v1/quote').at(-1)?.body as {
          scheduledAt?: string;
        };
        expect(last.scheduledAt).toBe(wanted);
      });
      fireEvent.click(await screen.findByRole('button', { name: /^Place order · \$31\.00/ }));
      await waitFor(() => {
        expect(orderCalls()[0]?.body).toMatchObject({ fulfillment: { scheduledAt: wanted } });
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('an open shop asks for the price as soon as possible, with no time (A6-04)', async () => {
    render(<App />);
    await addCombo();
    await checkout();
    await screen.findByRole('button', { name: /^Place order · / });
    const quotes = calls.filter((c) => c.path === '/v1/quote');
    expect(quotes.every((c) => !('scheduledAt' in (c.body as object)))).toBe(true);
    expect(screen.queryByText(/We are closed now/)).toBeNull();
  });

  it('says nothing while it is still before the last-order time (w68)', async () => {
    menu = { ...MENU, lastOrder: { TUE: { allOrders: '21:50', delivery: '21:00' } } };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-11T05:30:00Z')); // Tuesday 21:30
      render(<App />);
      await addCombo();
      await checkout();
      await screen.findByLabelText('When do you want it?');
      expect(screen.queryByText(/We stop taking/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a chosen time is part of the press: locked and sent again unchanged after a lost reply', async () => {
    orderAnswers = [lost];
    const before = render(<App />);
    await addCombo();
    await checkout();
    const when = await screen.findByLabelText<HTMLSelectElement>('When do you want it?');
    const wanted = when.options[2]?.value ?? '';
    fireEvent.change(when, { target: { value: wanted } });
    fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
    await screen.findByRole('button', { name: 'Send again' });
    before.unmount();
    render(<App />);
    const again = await screen.findByRole('button', { name: 'Send again' });
    const kept = await screen.findByLabelText<HTMLSelectElement>('When do you want it?');
    expect(kept.value).toBe(wanted);
    expect(kept.disabled).toBe(true);
    fireEvent.click(again);
    await screen.findByRole('heading', { name: 'Order #41 accepted' });
    expect(orderCalls()[1]?.body).toEqual(orderCalls()[0]?.body);
    expect(orderCalls()[1]?.body).toMatchObject({ fulfillment: { scheduledAt: wanted } });
  });

  it('an open page reads the menu again when the shop publishes another: a sold-out item stops being offered (M8-T08)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      store = { ...store, menuVersionId: 'v' };
      render(<App />);
      expect(
        (await screen.findByRole<HTMLButtonElement>('button', { name: /Combination/ })).disabled,
      ).toBe(false);
      const menuCalls = () => calls.filter((c) => c.path === '/v1/menu').length;
      expect(menuCalls()).toBe(1);
      // The shop marks the Combination sold out and publishes: a new menu version.
      menu = {
        ...MENU,
        items: MENU.items.map((i) => (i.id === 'combo' ? { ...i, available: false } : i)),
      };
      menuVersionNow = 'v2';
      store = { ...store, menuVersionId: 'v2' };
      // The page asks the shop how it is every 30 seconds.
      await vi.advanceTimersByTimeAsync(30_000);
      await waitFor(() => {
        expect(
          screen.getByRole<HTMLButtonElement>('button', { name: /Combination.*Sold out today/ })
            .disabled,
        ).toBe(true);
      });
      expect(menuCalls()).toBe(2);
      // No change, no reload.
      await vi.advanceTimersByTimeAsync(60_000);
      expect(menuCalls()).toBe(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tells the customer plainly when the shop refused or never answered', async () => {
    localStorage.setItem(
      'cassidys.order.placed',
      JSON.stringify({ orderId: ORDER, statusToken: 't' }),
    );
    status = {
      ...status,
      status: 'REFUSED',
      displayNumber: null,
      refusedReason: 'We are out of dough tonight',
    };
    const refused = render(<App />);
    expect(
      await screen.findByRole('heading', { name: 'The shop could not take this order' }),
    ).toBeTruthy();
    expect(screen.getByText('We are out of dough tonight')).toBeTruthy();
    refused.unmount();
    status = { ...status, status: 'EXPIRED', refusedReason: null };
    render(<App />);
    expect(
      await screen.findByRole('heading', { name: 'The shop did not pick up this order' }),
    ).toBeTruthy();
    expect(screen.getByText(/Nothing was ordered\. Please call 555-0100\./)).toBeTruthy();
  });

  it('while the shop waits to confirm, it says so and keeps checking', async () => {
    localStorage.setItem(
      'cassidys.order.placed',
      JSON.stringify({ orderId: ORDER, statusToken: 't' }),
    );
    status = { ...status, status: 'CLAIMED', displayNumber: null };
    render(<App />);
    expect(await screen.findByRole('heading', { name: 'The shop has your order' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start a new order' })).toBeNull();
  });

  it('a closed or paused shop shows the menu but takes no order', async () => {
    store = { ...store, accepting: false, reason: 'PAUSED' };
    render(<App />);
    expect(
      await screen.findByText(/not taking online orders right now\. Please call 555-0100\./),
    ).toBeTruthy();
    fireEvent.click(await screen.findByRole('button', { name: /Combination/ }));
    expect(
      within(sheet()).getByRole<HTMLButtonElement>('button', { name: 'Not taking orders now' })
        .disabled,
    ).toBe(true);
    expect(calls.some((c) => c.path === '/v1/quote')).toBe(false);
  });

  it('says what the shop said when an item cannot be priced, and adds nothing', async () => {
    quoteFails = 'Combination is sold out today';
    render(<App />);
    fireEvent.click(await screen.findByRole('button', { name: /Combination/ }));
    fireEvent.click(await within(sheet()).findByRole('radio', { name: /Personal/ }));
    const add = await within(sheet()).findByRole<HTMLButtonElement>('button', {
      name: 'Combination is sold out today',
    });
    expect(add.disabled).toBe(true);
  });

  it('a coupon code is sent in capitals and can be taken off again', async () => {
    render(<App />);
    await addCombo();
    fireEvent.click(await screen.findByRole('button', { name: /View order/ }));
    fireEvent.change(await screen.findByLabelText('Coupon code'), {
      target: { value: ' pizza10 ' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => {
      const last = calls.filter((c) => c.path === '/v1/quote').at(-1)?.body as {
        cart: { couponCodes: string[] };
      };
      expect(last.cart.couponCodes).toEqual(['PIZZA10']);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Remove PIZZA10' }));
    await waitFor(() => {
      const last = calls.filter((c) => c.path === '/v1/quote').at(-1)?.body as {
        cart: { couponCodes: string[] };
      };
      expect(last.cart.couponCodes).toEqual([]);
    });
  });

  describe('w87', () => {
    it('says when the menu could not be loaded, and Try again reads it again', async () => {
      menuFails = 1;
      render(<App />);
      expect(await screen.findByText('We could not load the menu.')).toBeTruthy();
      expect(screen.queryByText('Loading the menu…')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(await screen.findByRole('heading', { name: 'Pizza' })).toBeTruthy();
      expect(screen.queryByText('We could not load the menu.')).toBeNull();
    });

    it('a menu that could not be loaded is asked for again with the next store check', async () => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
      try {
        menuFails = 2;
        render(<App />);
        expect(await screen.findByText('We could not load the menu.')).toBeTruthy();
        // Still down at the next check: still said so, still asked.
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await screen.findByText('We could not load the menu.')).toBeTruthy();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await screen.findByRole('heading', { name: 'Pizza' })).toBeTruthy();
        expect(calls.filter((c) => c.path === '/v1/menu')).toHaveLength(3);
        // Once it is there, no more reads without a new version.
        await vi.advanceTimersByTimeAsync(60_000);
        expect(calls.filter((c) => c.path === '/v1/menu')).toHaveLength(3);
      } finally {
        vi.useRealTimers();
      }
    });

    it('focus goes back to the item that opened the sheet, on Close, on Escape and on Add', async () => {
      render(<App />);
      const combo = await screen.findByRole('button', { name: /Combination/ });
      fireEvent.click(combo);
      fireEvent.click(within(sheet()).getByRole('button', { name: 'Close' }));
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(combo);

      const soda = screen.getByRole('button', { name: /Bottled Soda/ });
      fireEvent.click(soda);
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(soda);

      await addCombo();
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(screen.getByRole('button', { name: /Combination/ }));
    });

    it('an order the shop took and never answered: not confirmed, and to call, nothing more', async () => {
      localStorage.setItem(
        'cassidys.order.placed',
        JSON.stringify({ orderId: ORDER, statusToken: 't' }),
      );
      status = {
        ...status,
        status: 'EXPIRED',
        displayNumber: null,
        refusedReason: 'The shop has not confirmed this order.',
      };
      render(<App />);
      expect(
        await screen.findByRole('heading', { name: 'The shop has not confirmed this order' }),
      ).toBeTruthy();
      expect(
        screen.getByText('We cannot tell whether it is being made. Please call 555-0100.'),
      ).toBeTruthy();
      // Neither "accepted" nor "not ordered" nor "cancelled".
      expect(screen.queryByText(/Nothing was ordered/)).toBeNull();
      expect(screen.queryByText(/accepted|cancel/i)).toBeNull();
      expect(screen.getByRole('button', { name: 'Start a new order' })).toBeTruthy();
    });

    it('a second order while one waits is refused in the shop`s words, and nothing is kept', async () => {
      const words = 'You already have an order waiting. Call the shop at 555-0100 to change it.';
      orderAnswers = [() => refusal(409, 'ORDER_ALREADY_WAITING', words)];
      render(<App />);
      await addCombo();
      await checkout();
      fireEvent.click(await screen.findByRole('button', { name: /Place order · \$31\.00/ }));
      expect(await screen.findByText(words)).toBeTruthy();
      expect(localStorage.getItem('cassidys.order.press')).toBeNull();
    });
  });
});
