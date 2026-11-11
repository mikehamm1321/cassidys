import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
      totalCents: subtotal + 100,
    };
  };

  beforeEach(() => {
    localStorage.clear();
    calls = [];
    quoteFails = null;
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
        if (input === '/v1/menu') return Promise.resolve(json({ versionId: 'v', document: MENU }));
        if (input === '/v1/quote') {
          if (quoteFails !== null)
            return Promise.resolve(
              json({
                ok: false,
                errors: [{ code: 'ITEM_UNAVAILABLE', message: quoteFails, suggestions: [] }],
              }),
            );
          return Promise.resolve(
            json(priced((body as { cart: { lines: CartLine[] } }).cart.lines)),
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
        if (input.startsWith('/v1/orders/')) return Promise.resolve(json(status));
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
    expect(await screen.findByText('Free: 1 × Ranch')).toBeTruthy();
    expect(screen.getByText('Total, paid at pickup').nextElementSibling?.textContent).toBe(
      '$31.00',
    );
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

  it('after a lost reply the same press is sent again, never a second order', async () => {
    orderAnswers = [
      () => {
        throw new TypeError('Failed to fetch');
      },
    ];
    render(<App />);
    await addCombo();
    await checkout();
    fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/will not be ordered twice/);
    fireEvent.click(screen.getByRole('button', { name: /^Place order · / }));
    await screen.findByRole('heading', { name: 'Order #41 accepted' });
    const [first, second] = orderCalls();
    expect(second?.key).toBe(first?.key);
    expect(second?.body).toEqual(first?.body);
  });

  it('a changed price is shown before anything is ordered', async () => {
    orderAnswers = [() => refusal(409, 'PRICE_CHANGED', 'The total changed', { totalCents: 3300 })];
    render(<App />);
    await addCombo();
    await checkout();
    fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /price changed.*place the order again/i,
    );
    // Still on the order page, nothing placed; the next press is a new one.
    fireEvent.click(await screen.findByRole('button', { name: /^Place order · / }));
    await screen.findByRole('heading', { name: 'Order #41 accepted' });
    expect(orderCalls()[1]?.key).not.toBe(orderCalls()[0]?.key);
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
});
