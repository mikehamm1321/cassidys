import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { CartLine, OrderEditEvent, OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider, Sheet } from '@cassidys/ui';
import { OrderEntryScreen } from '../src/order/OrderEntryScreen';
import { memoryOutbox } from '../src/outbox';
import type { LocalOrder, OutboxStore } from '../src/outbox/types';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import { DOWN, draftSnapshot, envelope, FakeHub, ORDER_ID, pricedLine } from './fake-hub';

const menu = cassidysMenu('loc_hub');
const REVISE = `/v1/orders/${ORDER_ID}/revise`;

/** The scripted hub keeps one order and applies the events the screen sends. */
class OrderHub {
  snapshot: OrderSnapshot;
  constructor(readonly hub: FakeHub) {
    this.snapshot = draftSnapshot({ type: 'PICKUP' }) as unknown as OrderSnapshot;
  }
  install(
    options: {
      conflictOnce?: boolean;
      /** Refuse this many revise calls with a revision conflict, whatever they carry. */
      conflicts?: number;
      /** Refuse a revise whose `expectedRevision` is not the hub's revision, as the real hub does. */
      checkRevision?: boolean;
      managerFor?: 'LineVoided' | 'cancel';
    } = {},
  ): void {
    let conflicts = options.conflicts ?? (options.conflictOnce === true ? 1 : 0);
    const needsManager = (call: { body: unknown }, what: 'LineVoided' | 'cancel') => {
      const body = call.body as { overrideId?: string; events?: OrderEditEvent[] };
      if (options.managerFor !== what || body.overrideId === 'ov-1') return false;
      return what === 'cancel' || (body.events ?? []).some((e) => e.type === 'LineVoided');
    };
    const CHALLENGE: Record<string, string> = {
      ORDER_VOID_SENT: 'a'.repeat(64),
      ORDER_CANCEL: 'b'.repeat(64),
    };
    const managerRefusal = (permission: string) =>
      envelope(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
        // The change the manager approves (M6-T10d): the POS sends it back with the PIN.
        details: { permission, overridable: true, challenge: CHALLENGE[permission] },
      });
    this.hub
      .on('POST', '/v1/auth/override', (call) => {
        const body = call.body as { pin: string; permission: string; reason: string };
        return body.pin === '9999'
          ? {
              status: 201,
              body: {
                overrideId: 'ov-1',
                approvedBy: { id: 'e-mgr', displayName: 'Manager (dev)', roleId: 'MANAGER' },
                permission: body.permission,
                expiresAt: '2026-11-07T19:05:00.000Z',
              },
            }
          : envelope(401, 'PIN_INVALID', 'Wrong PIN');
      })
      .on('POST', REVISE, (call) => {
        if (needsManager(call, 'LineVoided')) return managerRefusal('ORDER_VOID_SENT');
        const body = call.body as { expectedRevision: number; events: OrderEditEvent[] };
        const stale =
          options.checkRevision === true && body.expectedRevision !== this.snapshot.revision;
        if (conflicts > 0 || stale) {
          if (!stale) conflicts -= 1;
          return envelope(409, 'ORDER_REVISION_CONFLICT', 'changed on another terminal', {
            details: {
              expectedRevision: body.expectedRevision,
              actualRevision: this.snapshot.revision,
            },
          });
        }
        this.apply(body.events);
        return { status: 200, body: this.snapshot };
      })
      .on('GET', `/v1/orders/${ORDER_ID}`, () => ({ status: 200, body: this.snapshot }))
      .on('POST', `/v1/orders/${ORDER_ID}/submit`, () => {
        this.snapshot = {
          ...this.snapshot,
          revision: this.snapshot.revision + 1,
          fulfillmentStatus: 'ACCEPTED',
          displayNumber: 7,
        };
        return { status: 200, body: this.snapshot };
      })
      .on('POST', `/v1/orders/${ORDER_ID}/fulfillment`, () => {
        this.snapshot = {
          ...this.snapshot,
          revision: this.snapshot.revision + 1,
          fulfillmentStatus: 'IN_PRODUCTION',
        };
        return { status: 200, body: this.snapshot };
      })
      .on('POST', `/v1/orders/${ORDER_ID}/cancel`, (call) =>
        needsManager(call, 'cancel')
          ? managerRefusal('ORDER_CANCEL')
          : { status: 200, body: { ...this.snapshot, fulfillmentStatus: 'CANCELLED' } },
      )
      .install();
  }
  /** Another terminal changes the order on the hub: this screen is not told. */
  changedElsewhere(events: OrderEditEvent[]): void {
    this.apply(events);
  }
  private apply(events: OrderEditEvent[]): void {
    for (const e of events) {
      if (e.type === 'FulfillmentSet')
        this.snapshot = { ...this.snapshot, fulfillment: e.fulfillment };
    }
    let lines = [...this.snapshot.cart.lines];
    let declined = [...this.snapshot.cart.declinedComplimentary];
    for (const e of events) {
      if (e.type === 'LineAdded') lines.push(e.line);
      if (e.type === 'LineChanged') lines = lines.map((l) => (l.lineId === e.lineId ? e.line : l));
      if (e.type === 'LineVoided') lines = lines.filter((l) => l.lineId !== e.lineId);
      if (e.type === 'ComplimentaryChanged')
        declined = e.declined ? [...declined, e.ruleId] : declined.filter((r) => r !== e.ruleId);
    }
    const pricedLines = lines.map((l) =>
      pricedLine(menu, l, l.itemId === 'breadsticks' ? 849 : l.itemId === 'wings_10' ? 1699 : 2189),
    );
    const subtotal = pricedLines.reduce((s, l) => s + l.extendedCents, 0);
    const tax = Math.floor((subtotal * 975) / 10_000 + 0.5);
    this.snapshot = {
      ...this.snapshot,
      revision: this.snapshot.revision + 1,
      cart: { ...this.snapshot.cart, lines, declinedComplimentary: declined },
      quote: {
        ...QuoteOkSchema.parse(this.snapshot.quote),
        lines: pricedLines,
        subtotalCents: subtotal,
        taxCents: tax,
        totalCents: subtotal + tax,
        complimentary: lines.some((l) => l.itemId === 'pizza_cheese')
          ? [
              {
                ruleId: 'ranch',
                label: 'Ranch',
                quantity: declined.includes('ranch') ? 0 : 1,
                declined: declined.includes('ranch'),
                reasons: ['1 with the pizza'],
              },
            ]
          : [],
      },
    };
  }
}

let hub: FakeHub;
let orders: OrderHub;
let outbox: OutboxStore;
beforeEach(() => {
  hub = new FakeHub();
  orders = new OrderHub(hub);
  outbox = memoryOutbox();
  // M6-T07b: the pay sheet asks the hub what is due and at which revision. This hub has
  // taken no payment, so that is the order as it stands when the sheet asks.
  hub.on('GET', `/v1/orders/${ORDER_ID}/tenders`, () => ({
    status: 200,
    body: {
      payments: [],
      dueCents: orders.snapshot.quote.ok ? orders.snapshot.quote.totalCents : 0,
      orderRevision: orders.snapshot.revision,
    },
  }));
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

/**
 * Wave 17: on the Finish & pay sheet, choose how it is paid and press Done. Nothing has
 * been sent before Done.
 */
async function payAndDone(how: 'On hold' | 'Credit' | 'Cash' | 'Pay by card' = 'On hold') {
  const sheet = within(await screen.findByRole('dialog', { name: 'Finish & pay' }));
  expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)).toHaveLength(0);
  fireEvent.click(sheet.getByRole('button', { name: new RegExp(`^${how}`) }));
  fireEvent.click(sheet.getByRole('button', { name: /^Done/ }));
}

function renderEntry(extra: Partial<React.ComponentProps<typeof OrderEntryScreen>> = {}) {
  const client = createOrderClient(outbox);
  const onOrderChanged = vi.fn((next: LocalOrder) => {
    rerender(next);
  });
  const onSent = vi.fn();
  const onDone = vi.fn();
  const onDiscarded = vi.fn();
  const ui = (order: LocalOrder) => (
    <ToastProvider>
      <OrderEntryScreen
        order={order}
        menu={menu}
        client={client}
        onOrderChanged={onOrderChanged}
        onSent={onSent}
        onDone={onDone}
        onDiscarded={onDiscarded}
        {...extra}
      />
    </ToastProvider>
  );
  const result = render(ui(localFromSnapshot(orders.snapshot)));
  const rerender = (order: LocalOrder) => {
    result.rerender(ui(order));
  };
  return { ...result, onOrderChanged, onSent, onDone, onDiscarded };
}

describe('customer attachment on the order screen', () => {
  it('preserves a newly opened note when an older pickup response finishes', async () => {
    orders.snapshot = { ...orders.snapshot, fulfillment: { type: 'DELIVERY' } };
    orders.install();
    const client = createOrderClient(outbox);
    let resolve!: (result: Awaited<ReturnType<typeof client.apply>>) => void;
    client.apply = () =>
      new Promise((complete) => {
        resolve = complete;
      });
    const view = renderEntry({
      client,
      customerAccess: { employeeId: 'owner', deviceId: 'terminal', canEdit: true },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Delivery details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Change to pickup' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Order note' }));
    fireEvent.change(screen.getByLabelText('Note for the kitchen or the counter'), {
      target: { value: 'Unsaved note' },
    });
    resolve({
      kind: 'confirmed',
      order: localFromSnapshot({
        ...orders.snapshot,
        revision: 2,
        fulfillment: { type: 'PICKUP' },
      }),
    });
    await waitFor(() => {
      expect(view.onOrderChanged).toHaveBeenCalled();
    });
    expect(screen.getByRole('dialog', { name: 'Order note' })).toBeTruthy();
    expect(screen.getByDisplayValue('Unsaved note')).toBeTruthy();
  });

  it('turns a pickup order into delivery in one tap on the ticket (POS_LAYOUT)', async () => {
    orders.snapshot = { ...orders.snapshot, fulfillment: { type: 'PICKUP', note: 'Ring twice' } };
    orders.install();
    renderEntry({ customerAccess: { employeeId: 'owner', deviceId: 'terminal', canEdit: true } });
    fireEvent.click(screen.getByRole('button', { name: 'Change to delivery' }));
    await waitFor(() => {
      expect(hub.callsTo('POST', REVISE)).toHaveLength(1);
    });
    expect(hub.callsTo('POST', REVISE)[0]?.body).toMatchObject({
      events: [{ type: 'FulfillmentSet', fulfillment: { type: 'DELIVERY', note: 'Ring twice' } }],
    });
    // The delivery details open for the customer and address.
    expect(await screen.findByRole('dialog', { name: /Delivery/ })).toBeTruthy();
  });

  it('a delivery order with no address can still be finished as pickup or dine-in (owner, 2026-11-14)', async () => {
    orders.snapshot = {
      ...orders.snapshot,
      fulfillment: { type: 'DELIVERY' },
      cart: {
        lines: [
          { lineId: 'a', itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
      quote: {
        ok: false,
        errors: [
          {
            code: 'DELIVERY_UNRESOLVED',
            message: 'Select a saved delivery address',
            suggestions: [],
          },
        ],
      },
    };
    orders.install();
    renderEntry({ customerAccess: { employeeId: 'owner', deviceId: 'terminal', canEdit: true } });
    // The way out is never greyed: Finish & pay opens the delivery details, which offer it.
    const finish = screen.getByRole<HTMLButtonElement>('button', { name: /Finish & pay/ });
    expect(finish.disabled).toBe(false);
    fireEvent.click(finish);
    const dialog = within(await screen.findByRole('dialog', { name: 'Delivery details' }));
    expect(dialog.getByRole<HTMLButtonElement>('button', { name: 'Continue' }).disabled).toBe(true);
    fireEvent.click(dialog.getByRole('button', { name: 'Change to dine-in' }));
    // Dine-in asks for the table as it always does; skipping it sets the type.
    const table = within(await screen.findByRole('dialog', { name: /table/i }));
    fireEvent.click(table.getByRole('button', { name: /skip|no table/i }));
    await waitFor(() => {
      expect(hub.callsTo('POST', REVISE)).toHaveLength(1);
    });
    expect(hub.callsTo('POST', REVISE)[0]?.body).toMatchObject({
      events: [{ type: 'FulfillmentSet', fulfillment: { type: 'DINE_IN' } }],
    });
    // Nothing was sent to the kitchen by any of this.
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)).toHaveLength(0);
  });

  it('offers no delivery switch without customer access', () => {
    orders.snapshot = { ...orders.snapshot, fulfillment: { type: 'PICKUP' } };
    orders.install();
    renderEntry();
    expect(screen.queryByRole('button', { name: 'Change to delivery' })).toBeNull();
  });

  it('rechecks delivery and changes to pickup through revisioned events, preserving time and notes', async () => {
    orders.snapshot = {
      ...orders.snapshot,
      fulfillment: {
        type: 'DELIVERY',
        deliveryZoneId: 'zone_a',
        scheduledAt: '2026-11-10T20:00:00Z',
        note: 'Call first',
      },
    };
    orders.install();
    renderEntry({ customerAccess: { employeeId: 'owner', deviceId: 'terminal', canEdit: true } });
    fireEvent.click(screen.getByRole('button', { name: 'Delivery details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Check address again' }));
    await waitFor(() => {
      expect(hub.callsTo('POST', REVISE)).toHaveLength(1);
    });
    expect(hub.callsTo('POST', REVISE)[0]?.body).toMatchObject({
      expectedRevision: 1,
      events: [
        {
          type: 'FulfillmentSet',
          fulfillment: {
            type: 'DELIVERY',
            scheduledAt: '2026-11-10T20:00:00Z',
            note: 'Call first',
          },
        },
      ],
    });
    expect(JSON.stringify(hub.callsTo('POST', REVISE)[0]?.body)).not.toContain('zone_a');
    await waitFor(() => {
      expect(
        screen.getByRole<HTMLButtonElement>('button', { name: 'Change to pickup' }).disabled,
      ).toBe(false);
    });
    fireEvent.click(screen.getByRole('button', { name: 'Change to pickup' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });
    expect(hub.callsTo('POST', REVISE)[1]?.body).toMatchObject({
      expectedRevision: 2,
      events: [
        {
          type: 'FulfillmentSet',
          fulfillment: { type: 'PICKUP', scheduledAt: '2026-11-10T20:00:00Z', note: 'Call first' },
        },
      ],
    });
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)).toHaveLength(0);
  });
  it('shows a hub pricing problem without totals or a working submit shortcut', async () => {
    orders.snapshot = {
      ...orders.snapshot,
      fulfillment: { type: 'DELIVERY' },
      cart: {
        lines: [
          {
            lineId: 'pending',
            itemId: 'breadsticks',
            variantId: 'regular',
            quantity: 1,
            modifiers: [],
          },
        ],
        couponCodes: [],
        declinedComplimentary: [],
      },
      quote: {
        ok: false,
        errors: [{ code: 'OUT_OF_ZONE', message: 'Select a delivery address', suggestions: [] }],
      },
    };
    orders.install();
    const view = renderEntry();
    expect(screen.getByText('Select a delivery address')).toBeTruthy();
    expect(screen.queryByText('Total', { exact: true })).toBeNull();
    expect(screen.getByRole('button', { name: /Finish & pay/ }).hasAttribute('disabled')).toBe(
      true,
    );
    fireEvent.keyDown(document, { key: 's', ctrlKey: true });
    await Promise.resolve();
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)).toHaveLength(0);
    expect(view.onSent).not.toHaveBeenCalled();
  });
  const customerId = '019a4b2c-0000-7000-8000-000000000107';
  const access = { employeeId: 'cashier', deviceId: 'terminal', canEdit: true };
  const customer = { customerId, customerVersion: 1, name: 'Synthetic Guest', flags: [] };
  const routes = () => {
    orders.install();
    hub.on('GET', '/v1/customers/search', {
      status: 200,
      body: {
        customers: [{ id: customerId, name: 'Synthetic Guest', version: 1, phones: [], flags: [] }],
        truncated: false,
      },
    });
    hub.on('GET', `/v1/customers/${customerId}`, {
      status: 200,
      body: {
        id: customerId,
        locationId: customerId,
        version: 1,
        createdAt: '2026-11-08T08:00:00Z',
        updatedAt: '2026-11-08T08:00:00Z',
        details: { name: 'Synthetic Guest', phones: [], addresses: [], flags: [], notes: '' },
      },
    });
  };
  const selectCustomer = async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Add customer' }));
    const input = screen.getByLabelText('Phone lookup');
    fireEvent.keyDown(input, { key: '3' });
    fireEvent.keyDown(input, { key: 's', ctrlKey: true });
    fireEvent.change(input, { target: { value: '831' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Use Synthetic Guest' }));
  };
  it('blocks order shortcuts while a shell-owned caller dialog is open', async () => {
    routes();
    const view = renderEntry({ customerAccess: access });
    fireEvent.click(screen.getByRole('button', { name: /^Appetizers/ }));
    fireEvent.click(screen.getByRole('button', { name: /Bread Sticks/ }));
    await waitFor(() => {
      expect(hub.callsTo('POST', REVISE)).toHaveLength(1);
    });
    render(
      <Sheet open title="Incoming calls" onClose={vi.fn()}>
        <button>Review caller</button>
      </Sheet>,
    );
    const button = screen.getByRole('button', { name: 'Review caller' });
    fireEvent.keyDown(button, { key: '3' });
    fireEvent.keyDown(button, { key: 's', ctrlKey: true });
    expect(screen.getByLabelText('Next item quantity').textContent).toBe('1');
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)).toHaveLength(0);
    expect(view.onSent).not.toHaveBeenCalled();
  });
  it('reviews an explicitly chosen caller before sending a normal idempotent customer event', async () => {
    routes();
    hub.on('POST', REVISE, { status: 200, body: { ...orders.snapshot, revision: 2, customer } });
    renderEntry({
      customerAccess: access,
      callerReview: { orderId: ORDER_ID, nonce: 'review-1', customerId },
    });
    const confirm = await screen.findByRole('button', { name: 'Use this customer' });
    expect(hub.callsTo('POST', REVISE)).toHaveLength(0);
    fireEvent.click(confirm);
    await screen.findByRole('button', { name: 'Customer: Synthetic Guest' });
    expect(hub.callsTo('POST', REVISE)[0]?.body).toMatchObject({
      expectedRevision: 1,
      events: [{ type: 'CustomerSelected', selection: { customerId, customerVersion: 1 } }],
    });
    expect(hub.callsTo('POST', REVISE)[0]?.headers['idempotency-key']).toBeTruthy();
  });
  it('attaches in two taps with hub confirmation, and customer-sheet keys never send or change quantity', async () => {
    routes();
    hub.on('POST', REVISE, { status: 200, body: { ...orders.snapshot, revision: 2, customer } });
    const { onSent } = renderEntry({ customerAccess: access });
    await selectCustomer();
    await screen.findByRole('button', { name: 'Customer: Synthetic Guest' });
    expect(hub.callsTo('POST', REVISE)[0]?.body).toMatchObject({
      expectedRevision: 1,
      events: [{ type: 'CustomerSelected', selection: { customerId, customerVersion: 1 } }],
    });
    expect(onSent).not.toHaveBeenCalled();
    expect(screen.getByLabelText('Next item quantity').textContent).toBe('1');
  });
  it('shows pending customer changes without claiming the selected name is confirmed', async () => {
    routes();
    hub.on('POST', REVISE, DOWN);
    renderEntry({ customerAccess: access });
    await selectCustomer();
    await screen.findByText('Customer change waiting for the hub');
    expect(screen.queryByRole('button', { name: 'Customer: Synthetic Guest' })).toBeNull();
    expect(await outbox.count()).toBe(1);
  });
  // Q-94 (owner, 2026-11-23): with the hub away the cashier types the customer and goes on.
  it('with the hub away, Add customer asks for a name and a phone and puts them on the order to wait', async () => {
    routes();
    hub.on('POST', REVISE, DOWN);
    renderEntry({ customerAccess: access, hubAway: true });
    fireEvent.click(screen.getByRole('button', { name: 'Add customer' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Customer' }));
    // The lookup is not offered: it could only fail.
    expect(sheet.queryByLabelText('Phone lookup')).toBeNull();
    expect(sheet.getByRole('status').textContent).toMatch(/The hub is not answering/);
    fireEvent.change(sheet.getByLabelText('Name for the order'), {
      target: { value: 'Riley Example' },
    });
    fireEvent.change(sheet.getByLabelText('Phone'), { target: { value: '(831) 555-0177' } });
    fireEvent.click(sheet.getByRole('button', { name: 'Use for this order' }));
    // On the ticket as typed, and said to be waiting; no file, address or history is shown.
    expect(await screen.findByRole('button', { name: 'Customer: Riley Example' })).toBeTruthy();
    expect(screen.getByText('Customer change waiting for the hub')).toBeTruthy();
    expect(screen.getByText(/\(831\) 555-0177 · typed/)).toBeTruthy();
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Customer' })).toBeNull();
    });
    const queued = await outbox.list();
    expect(queued).toHaveLength(1);
    expect(queued[0]?.body).toMatchObject({
      events: [{ type: 'CustomerTyped', name: 'Riley Example', phone: '(831) 555-0177' }],
    });
    // Tapped again, it opens on what was typed, to change it.
    fireEvent.click(screen.getByRole('button', { name: 'Customer: Riley Example' }));
    const again = within(await screen.findByRole('dialog', { name: 'Customer' }));
    expect(again.getByLabelText<HTMLInputElement>('Name for the order').value).toBe(
      'Riley Example',
    );
  });
  it('with the hub answering, the customer sheet is the lookup as before', async () => {
    routes();
    renderEntry({ customerAccess: access });
    fireEvent.click(screen.getByRole('button', { name: 'Add customer' }));
    expect(await screen.findByLabelText('Phone lookup')).toBeTruthy();
    expect(screen.queryByLabelText('Name for the order')).toBeNull();
  });
  it('keeps locally cached customer details off the screen for staff without CRM access', () => {
    orders.snapshot = { ...orders.snapshot, customer };
    orders.install();
    renderEntry();
    expect(screen.queryByText('Synthetic Guest')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Add customer' })).toBeNull();
  });
});

/** Puts a priced line on the stub's order and marks it sent to the kitchen. */
function sentOrder(): void {
  const line: CartLine = {
    lineId: 'l-sent',
    itemId: 'breadsticks',
    variantId: 'regular',
    quantity: 1,
    modifiers: [],
  };
  orders.snapshot = {
    ...orders.snapshot,
    revision: 4,
    fulfillmentStatus: 'IN_PRODUCTION',
    displayNumber: 5,
    cart: { ...orders.snapshot.cart, lines: [line] },
    quote: {
      ...QuoteOkSchema.parse(orders.snapshot.quote),
      lines: [pricedLine(menu, line, 849)],
      subtotalCents: 849,
      taxCents: 83,
      totalCents: 932,
    },
  };
}

const pressPin = (dialog: HTMLElement, digits: string) => {
  for (const d of digits) fireEvent.click(within(dialog).getByRole('button', { name: d }));
  fireEvent.click(within(dialog).getByRole('button', { name: 'Approve' }));
};

const tile = (name: string | RegExp) => screen.getByRole('button', { name });
const lastRevise = () =>
  hub.callsTo('POST', REVISE).at(-1)?.body as
    { expectedRevision: number; events: OrderEditEvent[] } | undefined;

describe('order entry (M3-T07)', () => {
  it('digits set next-item quantity; Enter adds the focused tile once and resets quantity', async () => {
    orders.install();
    renderEntry();
    fireEvent.keyDown(window, { key: 'F3' });
    const bread = tile(/Bread Sticks/);
    bread.focus();
    fireEvent.keyDown(bread, { key: '1' });
    fireEvent.keyDown(bread, { key: '2' });
    expect(screen.getByLabelText('Next item quantity').textContent).toBe('12');
    fireEvent.keyDown(bread, { key: 'Enter', repeat: true });
    expect(hub.callsTo('POST', REVISE)).toHaveLength(0);
    fireEvent.keyDown(bread, { key: 'Enter' });
    await screen.findByRole('button', { name: /12 ×.*Bread Sticks/ });
    expect(lastRevise()?.events[0]).toMatchObject({ type: 'LineAdded', line: { quantity: 12 } });
    expect(hub.callsTo('POST', REVISE)).toHaveLength(1);
    expect(hub.callsTo('POST', REVISE)[0]?.headers['idempotency-key']).toBeTruthy();
    expect(screen.getByLabelText('Next item quantity').textContent).toBe('1');
  });

  it('ignores modified/repeated digits, clamps at 99, and Esc clears quantity before discard', () => {
    orders.install();
    const { onDiscarded } = renderEntry();
    for (const extra of [
      { ctrlKey: true },
      { altKey: true },
      { metaKey: true },
      { repeat: true },
    ]) {
      fireEvent.keyDown(window, { key: '8', ...extra });
    }
    fireEvent.keyDown(window, { key: '0' });
    expect(screen.getByLabelText('Next item quantity').textContent).toBe('1');
    for (const key of ['9', '9', '9']) fireEvent.keyDown(window, { key });
    expect(screen.getByLabelText('Next item quantity').textContent).toBe('99');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByLabelText('Next item quantity').textContent).toBe('1');
    expect(onDiscarded).not.toHaveBeenCalled();
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/cancel`)).toHaveLength(0);
  });

  it('passes quantity to options; keys in a sheet do not change the order underneath', async () => {
    orders.install();
    renderEntry();
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.keyDown(window, { key: '3' });
    fireEvent.click(tile(/Buffalo Wings, 10 pc/));
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByText('Quantity: 3')).toBeTruthy();
    fireEvent.keyDown(sheet, { key: '9' });
    fireEvent.keyDown(sheet, { key: 's', ctrlKey: true });
    fireEvent.click(within(sheet).getByRole('button', { name: /^Add/ }));
    await screen.findByRole('button', { name: /3 ×.*Buffalo Wings/ });
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)).toHaveLength(0);
  });

  it('hands quantity to the builder and blocks background keys until it closes', async () => {
    orders.install();
    let close!: (line: CartLine | undefined) => void;
    const buildPizza = vi.fn(
      () =>
        new Promise<CartLine | undefined>((resolve) => {
          close = resolve;
        }),
    );
    const { onDiscarded } = renderEntry({ buildPizza });
    fireEvent.keyDown(window, { key: '4' });
    fireEvent.click(tile(/Cheese Pizza/));
    expect(buildPizza).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'pizza_cheese' }),
      undefined,
      4,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(fireEvent.keyDown(window, { key: 'F3', cancelable: true })).toBe(false);
    expect(fireEvent.keyDown(window, { key: 's', ctrlKey: true, cancelable: true })).toBe(false);
    expect(screen.queryByRole('button', { name: /Bread Sticks/ })).toBeNull();
    expect(onDiscarded).not.toHaveBeenCalled();
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/cancel`)).toHaveLength(0);
    close(undefined);
    await waitFor(() => {
      expect(screen.getByLabelText('Next item quantity').textContent).toBe('1');
    });
  });

  it('suppresses browser Save and Reload while a revision is pending', () => {
    orders.install();
    const client = createOrderClient(outbox);
    const apply = vi.fn<typeof client.apply>(
      () =>
        new Promise<never>(() => {
          // Keep the request pending while testing keyboard behavior.
        }),
    );
    client.apply = apply;
    renderEntry({ client });
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    expect(fireEvent.keyDown(window, { key: 's', ctrlKey: true, cancelable: true })).toBe(false);
    expect(fireEvent.keyDown(window, { key: 'F5', cancelable: true })).toBe(false);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)).toHaveLength(0);
  });

  it.each(
    menu.categories
      .filter((c) => c.active)
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .slice(0, 8)
      .map((c, i) => [c.name, `F${i + 1}`]),
  )('selects %s with %s', (name, key) => {
    orders.install();
    renderEntry();
    fireEvent.keyDown(window, { key });
    const nav = within(screen.getByRole('navigation', { name: 'Categories' }));
    expect(nav.getByRole('button', { name: new RegExp(name) }).getAttribute('aria-pressed')).toBe(
      'true',
    );
  });

  it('shows categories with F-keys and the first category items; a plain item goes straight on the ticket', async () => {
    orders.install();
    renderEntry();
    const nav = screen.getByRole('navigation', { name: 'Categories' });
    expect(within(nav).getByRole('button', { name: /Build Your Own Pizza/ })).toBeTruthy();
    expect(within(nav).getByText('F1')).toBeTruthy();
    fireEvent.click(within(nav).getByRole('button', { name: /Appetizers/ }));
    fireEvent.click(tile(/Bread Sticks/));
    await screen.findByText('Bread Sticks');
    const body = lastRevise();
    expect(body?.expectedRevision).toBe(1);
    expect(body?.events).toHaveLength(1);
    expect(body?.events[0]).toMatchObject({
      type: 'LineAdded',
      line: { itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] },
    });
    expect(hub.callsTo('POST', REVISE)[0]?.headers['idempotency-key']).toBeTruthy();
    const ticket = screen.getByRole('complementary', { name: 'Ticket' });
    expect(within(ticket).getAllByText('$8.49').length).toBeGreaterThan(0);
    expect(within(ticket).getByText('$9.32')).toBeTruthy(); // 849 + 83 tax
  });

  it('asks for options when the item has a group, and sends the chosen modifier', async () => {
    orders.install();
    renderEntry();
    fireEvent.keyDown(window, { key: 'F3' }); // Appetizers
    fireEvent.click(tile(/Buffalo Wings, 10 pc/));
    const sheet = await screen.findByRole('dialog');
    expect(within(sheet).getByRole('button', { name: /Regular \(sauced\)/ })).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: /No sauce/ }));
    fireEvent.click(within(sheet).getByRole('button', { name: /^Add/ }));
    await waitFor(() => {
      expect(lastRevise()).toBeDefined();
    });
    expect(lastRevise()?.events[0]).toMatchObject({
      type: 'LineAdded',
      line: {
        itemId: 'wings_10',
        modifiers: [{ modifierId: 'wings_no_sauce', action: 'ADD', portion: 'WHOLE', quantity: 1 }],
      },
    });
  });

  it('changes quantity and removes a line from the line sheet', async () => {
    orders.install();
    renderEntry();
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    const line = await screen.findByRole('button', { name: /1 ×.*Bread Sticks/ });
    fireEvent.click(line);
    fireEvent.click(await screen.findByRole('button', { name: 'One more' }));
    await waitFor(() => {
      expect(lastRevise()?.events[0]).toMatchObject({ type: 'LineChanged', line: { quantity: 2 } });
    });
    expect(await screen.findByRole('button', { name: /2 ×.*Bread Sticks/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /2 ×.*Bread Sticks/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => {
      expect(lastRevise()?.events[0]).toMatchObject({
        type: 'LineVoided',
        reason: 'removed before sending',
      });
    });
    expect(await screen.findByText('Nothing on the ticket yet.')).toBeTruthy();
  });

  // Owner note 7 (2026-11-25): an item added while another terminal changed the order is
  // added again to the reloaded order by itself, not dropped with "Tap again".
  it('reloads the order when another terminal changed it first and adds the item again by itself', async () => {
    orders.install({ checkRevision: true });
    const wings: CartLine & { lineId: string } = {
      lineId: 'l-wings',
      itemId: 'wings_10',
      variantId: 'regular',
      quantity: 1,
      modifiers: [],
    };
    renderEntry();
    orders.changedElsewhere([{ type: 'LineAdded', line: wings }]);
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    await screen.findByRole('button', { name: /1 ×.*Bread Sticks/ });
    await screen.findByRole('button', { name: /1 ×.*Buffalo Wings/ });
    expect(hub.callsTo('GET', `/v1/orders/${ORDER_ID}`)).toHaveLength(1);
    const calls = hub.callsTo('POST', REVISE);
    expect(calls.map((c) => (c.body as { expectedRevision: number }).expectedRevision)).toEqual([
      1, 2,
    ]);
    expect((calls[1]?.body as { events: OrderEditEvent[] }).events).toEqual(
      (calls[0]?.body as { events: OrderEditEvent[] }).events,
    );
    // A new request: the refused one's key belongs to the refused change.
    expect(calls[1]?.headers['idempotency-key']).not.toBe(calls[0]?.headers['idempotency-key']);
    expect(screen.queryByText('This order changed on another terminal')).toBeNull();
  });

  it('a pizza finished after the caller was attached goes on the ticket at the new revision (owner note 7)', async () => {
    orders.install({ checkRevision: true });
    let close!: (line: CartLine | undefined) => void;
    const buildPizza = vi.fn(
      () =>
        new Promise<CartLine | undefined>((resolve) => {
          close = resolve;
        }),
    );
    const view = renderEntry({ buildPizza });
    fireEvent.click(tile(/Cheese Pizza/));
    expect(buildPizza).toHaveBeenCalledTimes(1);
    // While the builder is open the caller's customer lands on this terminal's order.
    orders.snapshot = {
      ...orders.snapshot,
      revision: orders.snapshot.revision + 1,
      customer: {
        customerId: '019a4b2c-0000-7000-8000-000000000195',
        customerVersion: 1,
        name: 'Dev Caller',
        flags: [],
      },
    };
    act(() => {
      view.onOrderChanged(localFromSnapshot(orders.snapshot));
    });
    await act(async () => {
      close({
        lineId: 'l-combo',
        itemId: 'pizza_cheese',
        variantId: 'large',
        quantity: 1,
        modifiers: [],
      });
      await Promise.resolve();
    });
    await screen.findByText('Large Cheese Pizza');
    const calls = hub.callsTo('POST', REVISE);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toMatchObject({
      expectedRevision: 2,
      events: [{ type: 'LineAdded', line: { lineId: 'l-combo' } }],
    });
    expect(screen.queryByText('This order changed on another terminal')).toBeNull();
  });

  it('a change to a line another terminal removed is not sent again: the ticket reloads and says so', async () => {
    orders.install({ checkRevision: true });
    renderEntry();
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    const line = await screen.findByRole('button', { name: /1 ×.*Bread Sticks/ });
    const lineId = orders.snapshot.cart.lines[0]?.lineId ?? '';
    orders.changedElsewhere([{ type: 'LineVoided', lineId, reason: 'removed before sending' }]);
    fireEvent.click(line);
    fireEvent.click(await screen.findByRole('button', { name: 'One more' }));
    expect(await screen.findByText('This order changed on another terminal')).toBeTruthy();
    expect(
      screen.getByText('The ticket was reloaded. Tap again to apply your change.'),
    ).toBeTruthy();
    const types = hub
      .callsTo('POST', REVISE)
      .map((c) => (c.body as { events: OrderEditEvent[] }).events[0]?.type);
    expect(types).toEqual(['LineAdded', 'LineChanged']);
    expect(await screen.findByText('Nothing on the ticket yet.')).toBeTruthy();
  });

  it('a second conflict on the retry: the toast, and no third try', async () => {
    orders.install({ conflicts: 2 });
    const { onOrderChanged } = renderEntry();
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    expect(await screen.findByText('This order changed on another terminal')).toBeTruthy();
    expect(hub.callsTo('POST', REVISE)).toHaveLength(2);
    expect(hub.callsTo('GET', `/v1/orders/${ORDER_ID}`)).toHaveLength(2);
    expect(onOrderChanged).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: /1 ×.*Bread Sticks/ })).toBeNull();
  });

  it('a conflict on a change that is not a cart line keeps the reload and the toast, nothing re-sent', async () => {
    orders.install({ conflictOnce: true });
    const { onOrderChanged } = renderEntry({
      customerAccess: { employeeId: 'owner', deviceId: 'terminal', canEdit: true },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Change to delivery' }));
    expect(await screen.findByText('This order changed on another terminal')).toBeTruthy();
    expect(hub.callsTo('POST', REVISE)).toHaveLength(1);
    expect(hub.callsTo('GET', `/v1/orders/${ORDER_ID}`)).toHaveLength(1);
    expect(onOrderChanged).toHaveBeenCalledTimes(1);
  });

  it('sends: submit, then fire to the kitchen, then hands the numbered order back', async () => {
    orders.install();
    const { onSent } = renderEntry();
    expect(screen.getByRole('button', { name: /Finish & pay/ }).hasAttribute('disabled')).toBe(
      true,
    );
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    await screen.findByText('Bread Sticks');
    fireEvent.keyDown(window, { key: 's', ctrlKey: true });
    await payAndDone();
    await waitFor(() => {
      expect(onSent).toHaveBeenCalledTimes(1);
    });
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)[0]?.body).toEqual({
      expectedRevision: 2,
    });
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/fulfillment`)[0]?.body).toEqual({
      expectedRevision: 3,
      action: 'FIRE',
    });
    expect((onSent.mock.calls[0]?.[0] as LocalOrder).snapshot?.displayNumber).toBe(7);
    expect(screen.getByText('Order #7 sent to the kitchen')).toBeTruthy();
  });

  it('asks before discarding a ticket with lines, and discards an empty one at once', async () => {
    orders.install();
    const { onDiscarded } = renderEntry();
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    await screen.findByText('Bread Sticks');
    fireEvent.keyDown(window, { key: 'Escape' });
    const confirm = await screen.findByRole('dialog');
    expect(within(confirm).getByText(/1 line will be thrown away/)).toBeTruthy();
    fireEvent.click(within(confirm).getByRole('button', { name: 'Discard' }));
    await waitFor(() => {
      expect(onDiscarded).toHaveBeenCalledTimes(1);
    });
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/cancel`)[0]?.body).toMatchObject({
      reason: 'discarded',
    });
  });

  it('hands pizzas to the builder and adds what it returns; without a builder it says so', async () => {
    orders.install();
    const built: CartLine = {
      lineId: 'l-built',
      itemId: 'pizza_cheese',
      variantId: 'large',
      quantity: 1,
      modifiers: [],
    };
    const buildPizza = vi.fn(() => Promise.resolve(built));
    renderEntry({ buildPizza });
    fireEvent.click(tile(/Cheese Pizza/));
    await waitFor(() => {
      expect(buildPizza).toHaveBeenCalledTimes(1);
    });
    await screen.findByText('Large Cheese Pizza');
    expect(lastRevise()?.events[0]).toMatchObject({
      type: 'LineAdded',
      line: { lineId: 'l-built', itemId: 'pizza_cheese' },
    });
    // Free ranch arrives with the pizza in the hub's quote, but the ticket no longer lists it
    // or offers "No ranch" (owner, 2026-11-23): the totals are in, with no free-item row.
    const ticket = within(screen.getByRole('complementary', { name: 'Ticket' }));
    await ticket.findByText('Subtotal');
    expect(ticket.queryByText(/Free:/)).toBeNull();
    expect(ticket.queryByRole('button', { name: 'No ranch' })).toBeNull();
    expect(ticket.queryByRole('button', { name: 'Add back' })).toBeNull();
    expect(ticket.getByText('Total').parentElement?.textContent).toBe('Total$24.02');
    // Nothing on the screen declines it: the only change sent is the pizza.
    expect(
      hub
        .callsTo('POST', REVISE)
        .flatMap((call) => (call.body as { events: OrderEditEvent[] }).events.map((e) => e.type)),
    ).toEqual(['LineAdded']);
  });

  it('keeps taking the order when the hub stops answering: the change is queued, shown unpriced, and Send queues too', async () => {
    orders.install();
    const { onSent } = renderEntry();
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    await screen.findByText('Bread Sticks');
    const ticket = () => within(screen.getByRole('complementary', { name: 'Ticket' }));
    expect(ticket().getByText('$9.32')).toBeTruthy();

    hub.on('POST', REVISE, DOWN).install();
    fireEvent.click(tile(/Buffalo Wings, 10 pc/));
    const sheet = await screen.findByRole('dialog');
    fireEvent.click(within(sheet).getByRole('button', { name: /^Add/ }));
    await screen.findByText(/1 change waiting for the hub/);
    expect(await screen.findByText('Hub not answering')).toBeTruthy();
    // The new line is on the ticket without a price; the earlier one keeps its hub price; totals step aside.
    expect(ticket().getByText(/Buffalo Wings/)).toBeTruthy();
    expect(ticket().getByLabelText('price pending')).toBeTruthy();
    expect(ticket().getAllByText('$8.49').length).toBeGreaterThan(0);
    expect(ticket().queryByText('$9.32')).toBeNull();
    expect(ticket().getByText(/Totals come from the hub/)).toBeTruthy();
    expect(await outbox.count()).toBe(1);

    fireEvent.click(ticket().getByRole('button', { name: /Finish & pay/ }));
    // Changes still wait for the hub: Cash and Credit cannot be recorded, On hold sends it.
    const pay = within(await screen.findByRole('dialog', { name: 'Finish & pay' }));
    expect(pay.queryByRole('button', { name: /^Cash/ })).toBeNull();
    await payAndDone();
    expect(
      await screen.findByText('Saved on this terminal, not yet sent to the kitchen'),
    ).toBeTruthy();
    await waitFor(() => {
      expect(onSent).toHaveBeenCalledTimes(1);
    });
    expect(onSent.mock.calls[0]?.[1]).toBe(true);
    const kinds = (await outbox.list()).map((e) => e.kind);
    expect(kinds).toEqual(['revise', 'submit', 'fire']);
    // Nothing but the first revise attempt went to the hub while it was away.
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/submit`)).toHaveLength(0);
  });

  it('shows the hub-confirmed estimate on the ticket without calculating one locally', () => {
    sentOrder();
    orders.snapshot.promise = {
      promisedAt: '2030-03-10T10:35:00.000Z',
      calculatedAt: '2030-03-10T09:50:00.000Z',
      timeZone: 'America/Los_Angeles',
      basis: 'BASE_PLUS_LOAD',
      baseMinutes: 15,
      loadMinutes: 30,
      openOrders: 15,
    };
    orders.install();
    renderEntry();
    expect(
      within(screen.getByRole('complementary', { name: 'Ticket' })).getByText(
        /Estimated by:.*3:35 AM/,
      ),
    ).toBeTruthy();
  });
  it('edits a sent order: Done instead of Send, and removing a line the kitchen has needs a manager PIN (M3-T11)', async () => {
    sentOrder();
    orders.install({ managerFor: 'LineVoided' });
    const { onDone } = renderEntry();
    expect(screen.getByRole('button', { name: /Done/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Cancel order' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Finish & pay/ })).toBeNull();
    expect(screen.getByText(/in the kitchen/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /1 ×.*Bread Sticks/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    const approval = await screen.findByRole('dialog', { name: /Manager approval needed/ });
    expect(within(approval).getByText(/remove Bread Sticks/)).toBeTruthy();
    pressPin(approval, '1111');
    await within(approval).findByText('Wrong PIN. Try again.');
    pressPin(approval, '9999');
    await screen.findByText('Nothing on the ticket yet.');

    const override = hub.callsTo('POST', '/v1/auth/override').at(-1);
    expect(override?.body).toEqual({
      pin: '9999',
      permission: 'ORDER_VOID_SENT',
      reason: 'remove Bread Sticks',
      challenge: 'a'.repeat(64),
    });
    const revises = hub.callsTo('POST', REVISE);
    expect(revises).toHaveLength(2);
    expect(revises[0]?.body).not.toHaveProperty('overrideId');
    expect(revises[1]?.body).toMatchObject({
      expectedRevision: 4,
      overrideId: 'ov-1',
      events: [{ type: 'LineVoided', lineId: 'l-sent', reason: 'removed after sending' }],
    });

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it('cancels a sent order with a reason; past DRAFT the hub wants a manager, whose approval rides on the retry', async () => {
    sentOrder();
    orders.install({ managerFor: 'cancel' });
    const { onDiscarded } = renderEntry();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel order' }));
    const reasons = await screen.findByRole('dialog', { name: /Cancel order #5/ });
    fireEvent.click(within(reasons).getByRole('button', { name: 'Duplicate order' }));
    fireEvent.click(within(reasons).getByRole('button', { name: 'Cancel order' }));
    const approval = await screen.findByRole('dialog', { name: /Manager approval needed/ });
    pressPin(approval, '9999');
    await waitFor(() => {
      expect(onDiscarded).toHaveBeenCalledTimes(1);
    });
    const cancels = hub.callsTo('POST', `/v1/orders/${ORDER_ID}/cancel`);
    expect(cancels).toHaveLength(2);
    expect(cancels[1]?.body).toEqual({
      expectedRevision: 4,
      reason: 'Duplicate order',
      overrideId: 'ov-1',
    });
    expect(hub.callsTo('POST', '/v1/auth/override')[0]?.body).toMatchObject({
      permission: 'ORDER_CANCEL',
      reason: 'cancel order #5: Duplicate order',
      challenge: 'b'.repeat(64),
    });
  });

  it('saves an order note as a FulfillmentSet revision and shows it on the ticket (M3-T10)', async () => {
    orders.install();
    renderEntry();
    fireEvent.click(screen.getByRole('button', { name: 'Order note' }));
    const sheet = await screen.findByRole('dialog', { name: 'Order note' });
    fireEvent.change(within(sheet).getByRole('textbox'), { target: { value: 'Call on arrival' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Save note' }));
    await screen.findByText('“Call on arrival”');
    expect(lastRevise()?.events[0]).toEqual({
      type: 'FulfillmentSet',
      fulfillment: { type: 'PICKUP', note: 'Call on arrival' },
    });
  });

  it('without a builder, tapping a pizza only explains', async () => {
    orders.install();
    renderEntry();
    fireEvent.click(tile(/Cheese Pizza/));
    expect(await screen.findByText('The pizza builder arrives next')).toBeTruthy();
    expect(hub.callsTo('POST', REVISE)).toHaveLength(0);
  });
});

describe('pay by card from the ticket (M6-T05b)', () => {
  const ATTEMPT = '019a4b2c-0000-7000-8000-0000000000bb';
  const captured = {
    attemptId: ATTEMPT,
    orderId: ORDER_ID,
    state: 'CAPTURED',
    phase: 'CAPTURED',
    presentations: 1,
    generation: 1,
    baseCents: 932,
    tipCents: 0,
    cancelRequested: false,
    readerHeld: false,
    canRetry: false,
    canCancel: false,
    exception: null,
    lastObservedAt: '2026-11-11T19:00:00.000Z',
  };

  it('takes a card payment for a sent unpaid order at the revision on screen, then shows the paid order', async () => {
    sentOrder();
    orders.install();
    hub
      .on('GET', `/v1/orders/${ORDER_ID}/card-checkouts`, {
        status: 200,
        body: { checkouts: [] },
      })
      .on('POST', '/v1/card-checkouts', () => {
        orders.snapshot = { ...orders.snapshot, paymentStatus: 'PAID' };
        return { status: 201, body: captured };
      });
    const view = renderEntry({ canPayByCard: true });
    fireEvent.click(screen.getByRole('button', { name: 'Pay by card' }));
    const sheet = await screen.findByRole('dialog', { name: 'Card payment' });
    expect(await within(sheet).findByText('Paid.')).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/card-checkouts')[0]?.body).toMatchObject({
      orderId: ORDER_ID,
      expectedRevision: 4,
    });
    // The paid order comes back from the hub; nothing is left to pay by card.
    await waitFor(() => {
      expect(view.onOrderChanged).toHaveBeenCalled();
    });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Pay by card' })).toBeNull();
    });
  });

  it('is not offered on a draft, a completed or paid order, or without card permission or hub support', () => {
    orders.install();
    const draft = renderEntry({ canPayByCard: true });
    expect(screen.queryByRole('button', { name: 'Pay by card' })).toBeNull();
    draft.unmount();

    sentOrder();
    const notAllowed = renderEntry();
    expect(screen.queryByRole('button', { name: 'Pay by card' })).toBeNull();
    notAllowed.unmount();

    const allowed = renderEntry({ canPayByCard: true });
    expect(screen.getByRole('button', { name: 'Pay by card' })).toBeTruthy();
    for (const change of [
      { fulfillmentStatus: 'COMPLETED' },
      { fulfillmentStatus: 'CANCELLED' },
      { paymentStatus: 'PAID' },
    ] as const) {
      act(() => {
        allowed.onOrderChanged(localFromSnapshot({ ...orders.snapshot, ...change }));
      });
      expect(screen.queryByRole('button', { name: 'Pay by card' })).toBeNull();
    }
  });

  it('with changes still in the outbox, resumes an open card payment but never starts one', async () => {
    sentOrder();
    orders.install();
    hub.on('GET', `/v1/orders/${ORDER_ID}/card-checkouts`, {
      status: 200,
      body: { checkouts: [] },
    });
    const view = renderEntry({ canPayByCard: true });
    act(() => {
      view.onOrderChanged({ ...localFromSnapshot(orders.snapshot), queued: 1 });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Pay by card' }));
    expect(await screen.findByText(/changes still waiting for the hub/)).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/card-checkouts')).toHaveLength(0);
  });

  it('turns an edit refused because a card payment holds the price into "finish or cancel the card payment"', async () => {
    sentOrder();
    orders.install();
    hub
      .on(
        'POST',
        REVISE,
        envelope(409, 'ORDER_PAYMENT_ADJUSTMENT_REQUIRED', 'A payment holds the price'),
      )
      .on('GET', `/v1/orders/${ORDER_ID}/card-checkouts`, {
        status: 200,
        body: {
          checkouts: [{ ...captured, state: 'RESERVED', phase: 'WAITING', canCancel: true }],
        },
      })
      .on('GET', `/v1/card-checkouts/${ATTEMPT}`, {
        status: 200,
        body: { ...captured, state: 'RESERVED', phase: 'WAITING', canCancel: true },
      });
    renderEntry({ canPayByCard: true });
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/^Bread Sticks/));
    expect(await screen.findByText(/Finish or cancel an open card payment first/)).toBeTruthy();
    // No "changed on another terminal" reload loop, and the open payment is one tap away.
    expect(screen.queryByText(/changed on another terminal/)).toBeNull();
    const sheet = await screen.findByRole('dialog', { name: 'Card payment' });
    expect(await within(sheet).findByText(/Ask the customer to tap/)).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/card-checkouts')).toHaveLength(0);
  });

  it('never starts a card payment because an edit was refused on a partly paid order', async () => {
    sentOrder();
    orders.snapshot = { ...orders.snapshot, paymentStatus: 'PARTIALLY_PAID' };
    orders.install();
    hub
      .on(
        'POST',
        REVISE,
        envelope(409, 'ORDER_PAYMENT_ADJUSTMENT_REQUIRED', 'A payment holds the price'),
      )
      .on('GET', `/v1/orders/${ORDER_ID}/card-checkouts`, { status: 200, body: { checkouts: [] } })
      .on('POST', '/v1/card-checkouts', { status: 201, body: captured });
    renderEntry({ canPayByCard: true });
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/^Bread Sticks/));
    const sheet = await screen.findByRole('dialog', { name: 'Card payment' });
    expect(await within(sheet).findByText(/No card payment is open on this order/)).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/card-checkouts')).toHaveLength(0);
  });

  it('Done with Pay by card sends and takes the card at once, then leaves the paid order when the sheet closes', async () => {
    orders.install();
    let revisionAtStart = 0;
    hub
      .on('GET', `/v1/orders/${ORDER_ID}/card-checkouts`, { status: 200, body: { checkouts: [] } })
      .on('POST', '/v1/card-checkouts', () => {
        revisionAtStart = orders.snapshot.revision;
        orders.snapshot = { ...orders.snapshot, paymentStatus: 'PAID' };
        return { status: 201, body: captured };
      });
    const { onSent } = renderEntry({ canPayByCard: true });
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    await screen.findByText('Bread Sticks');
    fireEvent.click(screen.getByRole('button', { name: /Finish & pay/ }));
    await payAndDone('Pay by card');
    const sheet = await screen.findByRole('dialog', { name: 'Card payment' });
    expect(await within(sheet).findByText('Paid.')).toBeTruthy();
    // Sent and fired first; the card payment names the revision after firing.
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/fulfillment`)).toHaveLength(1);
    expect(hub.callsTo('POST', '/v1/card-checkouts')[0]?.body).toMatchObject({
      expectedRevision: revisionAtStart,
    });
    expect(onSent).not.toHaveBeenCalled();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(onSent).toHaveBeenCalledTimes(1);
    });
  });

  it('sends normally and says to take cash when the hub queues the order', async () => {
    orders.install();
    const { onSent } = renderEntry({ canPayByCard: true });
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    await screen.findByText('Bread Sticks');
    hub.on('POST', `/v1/orders/${ORDER_ID}/submit`, DOWN);
    fireEvent.click(screen.getByRole('button', { name: /Finish & pay/ }));
    await payAndDone('Pay by card');
    await waitFor(() => {
      expect(onSent).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText('Card payment not started')).toBeTruthy();
    expect(screen.getByText(/once its changes reach the hub/)).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/card-checkouts')).toHaveLength(0);
  });

  it('never takes the card when the kitchen did not get the order', async () => {
    orders.install();
    hub.on(
      'POST',
      `/v1/orders/${ORDER_ID}/fulfillment`,
      envelope(409, 'ORDER_TRANSITION_INVALID', 'Not now'),
    );
    const { onSent } = renderEntry({ canPayByCard: true });
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    await screen.findByText('Bread Sticks');
    fireEvent.click(screen.getByRole('button', { name: /Finish & pay/ }));
    await payAndDone('Pay by card');
    // Review fix: the order is not left behind silently; the sheet says the kitchen does not
    // have it and offers Send to kitchen again.
    const finish = await screen.findByRole('dialog', { name: 'Finish & pay' });
    expect(await within(finish).findByText(/kitchen does NOT have it yet/)).toBeTruthy();
    expect(within(finish).getByRole('button', { name: 'Send to kitchen again' })).toBeTruthy();
    expect(onSent).not.toHaveBeenCalled();
    expect(screen.getByText('Accepted, but not fired to the kitchen')).toBeTruthy();
    expect(
      screen.getByText('Open the order from Orders (F9) to take the card payment.'),
    ).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Card payment' })).toBeNull();
    expect(hub.callsTo('POST', '/v1/card-checkouts')).toHaveLength(0);
  });

  it('offers Pay by card at Finish & pay only with card payments, and shows paid or partly paid on a sent ticket', async () => {
    orders.install();
    orders.snapshot = {
      ...orders.snapshot,
      cart: {
        ...orders.snapshot.cart,
        lines: [
          { lineId: 'l1', itemId: 'breadsticks', variantId: 'regular', quantity: 1, modifiers: [] },
        ],
      },
    };
    const plain = renderEntry();
    fireEvent.click(screen.getByRole('button', { name: /Finish & pay/ }));
    const choices = within(await screen.findByRole('group', { name: 'How it is paid' }));
    expect(choices.queryByRole('button', { name: /Pay by card/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Send & pay/ })).toBeNull();
    plain.unmount();
    const withCards = renderEntry({ canPayByCard: true });
    fireEvent.click(screen.getByRole('button', { name: /Finish & pay/ }));
    expect(
      within(await screen.findByRole('group', { name: 'How it is paid' })).getByRole('button', {
        name: /^Pay by card/,
      }),
    ).toBeTruthy();
    withCards.unmount();

    sentOrder();
    const view = renderEntry();
    const badge = () => document.querySelector('.pos-ticket-paid')?.textContent.trim() ?? null;
    expect(badge()).toBeNull();
    for (const [paymentStatus, word] of [
      ['PARTIALLY_PAID', '· partly paid'],
      ['PAID', '· paid'],
      ['COMPED', '· comped'],
      ['REFUNDED', '· refunded'],
      ['UNPAID', null],
    ] as const) {
      act(() => {
        view.onOrderChanged(localFromSnapshot({ ...orders.snapshot, paymentStatus }));
      });
      expect(badge()).toBe(word);
    }
  });
});

describe('pay with Cash or Credit from the ticket (M6-T06)', () => {
  const recorded = (tender: 'CASH' | 'CREDIT', changeCents = 0) => ({
    status: 201,
    body: {
      paymentId: '019a4b2c-0000-7000-8000-0000000000cc',
      orderId: ORDER_ID,
      orderRevision: 5,
      tender,
      amountCents: 932,
      changeCents,
    },
  });

  it('a partly paid order is finished at the till: Pay asks the hub what is due and records the rest (M6-T07b)', async () => {
    sentOrder();
    orders.snapshot = { ...orders.snapshot, paymentStatus: 'PARTIALLY_PAID' };
    orders.install();
    hub
      .on('GET', `/v1/orders/${ORDER_ID}/tenders`, {
        status: 200,
        body: { payments: [], dueCents: 432, orderRevision: 4 },
      })
      .on('POST', '/v1/tenders', () => {
        orders.snapshot = { ...orders.snapshot, paymentStatus: 'PAID' };
        return {
          status: 201,
          body: { ...(recorded('CREDIT').body as object), amountCents: 432, remainingCents: 0 },
        };
      });
    renderEntry({ canRecordPayment: true });
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
    const sheet = await screen.findByRole('dialog', { name: 'Payment · order #5' });
    // Not sent to a manager any more, and never offered the order total again.
    expect(within(sheet).queryByText(/Ask a manager/)).toBeNull();
    expect(await within(sheet).findByRole('button', { name: 'Exact $4.32' })).toBeTruthy();
    expect(within(sheet).queryByRole('button', { name: 'Exact $9.32' })).toBeNull();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Credit' }));
    await within(sheet).findByText('Paid by credit card. Recorded.');
    expect(hub.callsTo('POST', '/v1/tenders')[0]?.body).toEqual({
      orderId: ORDER_ID,
      expectedRevision: 4,
      tender: 'CREDIT',
      amountCents: 432,
      dueCents: 432,
    });
  });

  it('opened from the board`s Pay button, the pay sheet is open at once (D-6)', async () => {
    sentOrder();
    orders.install();
    renderEntry({ canRecordPayment: true, payOnOpen: true });
    expect(await screen.findByRole('dialog', { name: 'Payment · order #5' })).toBeTruthy();
  });

  it('the Pay button opens nothing for a paid order, or for staff who may not take payments', async () => {
    sentOrder();
    orders.snapshot = { ...orders.snapshot, paymentStatus: 'PAID' };
    orders.install();
    const paid = renderEntry({ canRecordPayment: true, payOnOpen: true });
    await screen.findByText(/in the kitchen/);
    expect(screen.queryByRole('dialog')).toBeNull();
    paid.unmount();
    orders.snapshot = { ...orders.snapshot, paymentStatus: 'UNPAID' };
    renderEntry({ payOnOpen: true });
    await screen.findByText(/in the kitchen/);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('a sent order with money owed gets Pay; cash is recorded and the paid order comes back', async () => {
    sentOrder();
    orders.install();
    hub.on('POST', '/v1/tenders', () => {
      orders.snapshot = { ...orders.snapshot, paymentStatus: 'PAID' };
      return recorded('CASH', 68);
    });
    const view = renderEntry({ canRecordPayment: true });
    expect(screen.queryByRole('button', { name: 'Pay by card' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
    const sheet = await screen.findByRole('dialog', { name: 'Payment · order #5' });
    fireEvent.click(await within(sheet).findByRole('button', { name: '$10.00' }));
    expect(await within(sheet).findByText('$0.68')).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/tenders')[0]?.body).toEqual({
      orderId: ORDER_ID,
      expectedRevision: 4,
      tender: 'CASH',
      amountCents: 932,
      tenderedCents: 1000,
      dueCents: 932,
    });
    await waitFor(() => {
      expect(view.onOrderChanged).toHaveBeenCalled();
    });
    fireEvent.click(within(sheet).getByRole('button', { name: /Done/ }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Pay' })).toBeNull();
    });
  });

  it('is offered only with the permission, on a sent order that still owes money', () => {
    orders.install();
    const draft = renderEntry({ canRecordPayment: true });
    expect(screen.queryByRole('button', { name: 'Pay' })).toBeNull();
    expect(screen.getByRole('button', { name: /^Finish & pay/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Send & pay/ })).toBeNull();
    draft.unmount();

    sentOrder();
    const notAllowed = renderEntry();
    expect(screen.queryByRole('button', { name: 'Pay' })).toBeNull();
    notAllowed.unmount();

    const allowed = renderEntry({ canRecordPayment: true });
    expect(screen.getByRole('button', { name: 'Pay' })).toBeTruthy();
    for (const change of [
      { fulfillmentStatus: 'COMPLETED' },
      { fulfillmentStatus: 'CANCELLED' },
      { paymentStatus: 'PAID' },
    ] as const) {
      act(() => {
        allowed.onOrderChanged(localFromSnapshot({ ...orders.snapshot, ...change }));
      });
      expect(screen.queryByRole('button', { name: 'Pay' })).toBeNull();
    }
  });

  it('with the hub`s own card reader on, the card flow keeps its buttons', () => {
    sentOrder();
    orders.install();
    renderEntry({ canRecordPayment: true, canPayByCard: true });
    expect(screen.getByRole('button', { name: 'Pay by card' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pay' })).toBeNull();
  });

  it('Finish & pay with Credit sends to the kitchen first, then records Credit, then moves on', async () => {
    orders.install();
    let revisionAtPay = 0;
    hub.on('POST', '/v1/tenders', () => {
      revisionAtPay = orders.snapshot.revision;
      orders.snapshot = { ...orders.snapshot, paymentStatus: 'PAID' };
      return recorded('CREDIT');
    });
    const { onSent } = renderEntry({ canRecordPayment: true });
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    await screen.findByText('Bread Sticks');
    fireEvent.click(screen.getByRole('button', { name: /^Finish & pay/ }));
    await payAndDone('Credit');
    await waitFor(() => {
      expect(onSent).toHaveBeenCalledTimes(1);
    });
    expect(hub.callsTo('POST', `/v1/orders/${ORDER_ID}/fulfillment`)).toHaveLength(1);
    // Fired first: the payment names the revision after firing.
    const fired = hub.calls.findIndex((c) => c.url === `/v1/orders/${ORDER_ID}/fulfillment`);
    const paid = hub.calls.findIndex((c) => c.method === 'POST' && c.url === '/v1/tenders');
    expect(fired).toBeLessThan(paid);
    expect(hub.callsTo('POST', '/v1/tenders')).toHaveLength(1);
    expect(hub.callsTo('POST', '/v1/tenders')[0]?.body).toMatchObject({
      tender: 'CREDIT',
      expectedRevision: revisionAtPay,
      amountCents: 932,
    });
  });

  it('when the hub queues the order, nothing is recorded and the cashier is told to record it later', async () => {
    orders.install();
    const { onSent } = renderEntry({ canRecordPayment: true });
    fireEvent.keyDown(window, { key: 'F3' });
    fireEvent.click(tile(/Bread Sticks/));
    await screen.findByText('Bread Sticks');
    hub.on('POST', `/v1/orders/${ORDER_ID}/submit`, DOWN);
    fireEvent.click(screen.getByRole('button', { name: /^Finish & pay/ }));
    await payAndDone('Cash');
    await waitFor(() => {
      expect(onSent).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText('Payment not recorded yet')).toBeTruthy();
    expect(
      screen.getByText(/Record it from Orders \(F9\) once the order has reached the hub/),
    ).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: /^Payment/ })).toBeNull();
    expect(hub.callsTo('POST', '/v1/tenders')).toHaveLength(0);
  });

  it('a delivery order offers Credit only', async () => {
    sentOrder();
    orders.snapshot = { ...orders.snapshot, fulfillment: { type: 'DELIVERY' } };
    orders.install();
    renderEntry({ canRecordPayment: true });
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
    const sheet = await screen.findByRole('dialog', { name: 'Payment · order #5' });
    expect(await within(sheet).findByRole('button', { name: 'Credit' })).toBeTruthy();
    expect(within(sheet).queryByRole('button', { name: /Exact/ })).toBeNull();
  });
});

describe('the payment record from the ticket (M6-T06b)', () => {
  const recorded = {
    status: 200,
    body: {
      payments: [
        {
          paymentId: '019a4b2c-0000-7000-8000-0000000000cc',
          tender: 'CASH',
          amountCents: 932,
          recordedAt: '2026-11-11T19:12:00.000Z',
          recordedBy: 'Sam',
          undone: false,
          canUndo: true,
        },
      ],
    },
  };

  it('a paid order gets Payment instead of Pay; undoing brings Pay back', async () => {
    sentOrder();
    orders.snapshot = { ...orders.snapshot, paymentStatus: 'PAID' };
    orders.install();
    hub.on('GET', `/v1/orders/${ORDER_ID}/tenders`, recorded).on('POST', '/v1/tenders/undo', () => {
      orders.snapshot = {
        ...orders.snapshot,
        revision: orders.snapshot.revision + 1,
        paymentStatus: 'UNPAID',
      };
      return {
        status: 201,
        body: {
          reversalId: '019a4b2c-0000-7000-8000-0000000000dd',
          paymentId: '019a4b2c-0000-7000-8000-0000000000cc',
          orderId: ORDER_ID,
          orderRevision: orders.snapshot.revision,
          tender: 'CASH',
          amountCents: 932,
        },
      };
    });
    renderEntry({ canRecordPayment: true });
    expect(screen.queryByRole('button', { name: 'Pay' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Payment' }));
    const sheet = await screen.findByRole('dialog', { name: 'Payment record · order #5' });
    fireEvent.click(await within(sheet).findByRole('button', { name: 'Undo this payment' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Wrong button' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Yes, undo it' }));
    expect(await within(sheet).findByText(/^Undone: \$9\.32 cash\./)).toBeTruthy();
    expect(hub.callsTo('POST', '/v1/tenders/undo')[0]?.body).toMatchObject({
      orderId: ORDER_ID,
      expectedRevision: 4,
      reason: 'WRONG_BUTTON',
    });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }));
    // The order owes again: Pay is back, Payment is gone.
    expect(await screen.findByRole('button', { name: 'Pay' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Payment' })).toBeNull();
  });

  it('is offered only with the permission, on an order with money recorded on it', () => {
    sentOrder();
    orders.snapshot = { ...orders.snapshot, paymentStatus: 'PAID' };
    orders.install();
    const notAllowed = renderEntry();
    expect(screen.queryByRole('button', { name: 'Payment' })).toBeNull();
    notAllowed.unmount();
    const allowed = renderEntry({ canRecordPayment: true });
    expect(screen.getByRole('button', { name: 'Payment' })).toBeTruthy();
    for (const change of [{ paymentStatus: 'UNPAID' }, { paymentStatus: 'REFUNDED' }] as const) {
      act(() => {
        allowed.onOrderChanged(localFromSnapshot({ ...orders.snapshot, ...change }));
      });
      expect(screen.queryByRole('button', { name: 'Payment' })).toBeNull();
    }
    // A completed order keeps its payment record: that is where a manager records money
    // given back afterwards (M6-T06c2, a deliberate change), and where those refunds show.
    for (const paymentStatus of ['PAID', 'PARTIALLY_REFUNDED', 'REFUNDED'] as const) {
      act(() => {
        allowed.onOrderChanged(
          localFromSnapshot({ ...orders.snapshot, fulfillmentStatus: 'COMPLETED', paymentStatus }),
        );
      });
      expect(screen.getByRole('button', { name: 'Payment' })).toBeTruthy();
    }
    act(() => {
      allowed.onOrderChanged(
        localFromSnapshot({
          ...orders.snapshot,
          fulfillmentStatus: 'COMPLETED',
          paymentStatus: 'UNPAID',
        }),
      );
    });
    expect(screen.queryByRole('button', { name: 'Payment' })).toBeNull();
    // A cancelled order that was paid still shows it: that is where money is given back.
    act(() => {
      allowed.onOrderChanged(
        localFromSnapshot({ ...orders.snapshot, fulfillmentStatus: 'CANCELLED' }),
      );
    });
    expect(screen.getByRole('button', { name: 'Payment' })).toBeTruthy();
  });
});

describe('refund a card from the ticket (M6-T09)', () => {
  const refunds = {
    orderId: ORDER_ID,
    payments: [
      {
        paymentId: '019a4b2c-0000-7000-8000-0000000000cc',
        amountCents: 932,
        tipCents: 0,
        capturedAt: '2026-11-07T19:00:00.000Z',
        refundedCents: 0,
        heldCents: 0,
        refundableCents: 932,
        refundable: true,
      },
    ],
    refunds: [],
  };

  it('offers Refund card on a paid order only, with card payments on', () => {
    sentOrder();
    orders.install();
    const unpaid = renderEntry({ canPayByCard: true });
    expect(screen.queryByRole('button', { name: 'Refund card' })).toBeNull();
    unpaid.unmount();
    orders.snapshot = { ...orders.snapshot, paymentStatus: 'PAID' };
    const off = renderEntry();
    expect(screen.queryByRole('button', { name: 'Refund card' })).toBeNull();
    off.unmount();
    renderEntry({ canPayByCard: true });
    expect(screen.getByRole('button', { name: 'Refund card' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Pay by card' })).toBeNull();
  });

  it('opens the refund sheet from the ticket and reloads the order once refunded', async () => {
    sentOrder();
    orders.snapshot = { ...orders.snapshot, paymentStatus: 'PAID' };
    orders.install();
    hub
      .on('GET', `/v1/orders/${ORDER_ID}/card-refunds`, { status: 200, body: refunds })
      .on('POST', '/v1/card-refunds', (call) => {
        const body = call.body as { refundId: string; amountCents: number; reason: string };
        orders.snapshot = { ...orders.snapshot, paymentStatus: 'REFUNDED' };
        return {
          status: 201,
          body: {
            refundId: body.refundId,
            orderId: ORDER_ID,
            displayNumber: 5,
            paymentId: refunds.payments[0]?.paymentId,
            amountCents: body.amountCents,
            reason: body.reason,
            note: null,
            state: 'SUCCEEDED',
            failure: null,
            needsReview: false,
            moneyReturned: true,
            requestedBy: { employeeId: '019a4b2c-0000-7000-8000-0000000000d1', name: 'Owner' },
            approvedBy: { employeeId: '019a4b2c-0000-7000-8000-0000000000d1', name: 'Owner' },
            requestedAt: '2026-11-07T19:05:00.000Z',
            resolvedAt: '2026-11-07T19:05:01.000Z',
          },
        };
      });
    const view = renderEntry({ canPayByCard: true });
    fireEvent.click(screen.getByRole('button', { name: 'Refund card' }));
    const sheet = await screen.findByRole('dialog', { name: /Refund card · order #5/ });
    await within(sheet).findByText(/\$9\.32 left/);
    fireEvent.click(within(sheet).getByRole('radio', { name: 'Customer complaint' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Refund $9.32' }));
    expect(await within(sheet).findByText('Refunded $9.32 to the card.')).toBeTruthy();
    await waitFor(() => {
      expect(view.onOrderChanged).toHaveBeenCalled();
    });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Done' }));
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: 'Refund card' })).toBeNull();
    });
  });

  it('after cancelling a card-paid order, offers its refund; closing it leaves the order', async () => {
    sentOrder();
    orders.snapshot = { ...orders.snapshot, paymentStatus: 'PAID' };
    orders.install();
    hub.on('GET', `/v1/orders/${ORDER_ID}/card-refunds`, { status: 200, body: refunds });
    const { onDiscarded } = renderEntry({ canPayByCard: true });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel order' }));
    const reasons = await screen.findByRole('dialog', { name: /Cancel order #5/ });
    fireEvent.click(within(reasons).getByRole('button', { name: 'Duplicate order' }));
    fireEvent.click(within(reasons).getByRole('button', { name: 'Cancel order' }));
    const sheet = await screen.findByRole('dialog', { name: /Refund card · order #5/ });
    await within(sheet).findByText(/\$9\.32 left/);
    expect(
      within(sheet).getByRole('radio', { name: 'Order cancelled' }).getAttribute('aria-checked'),
    ).toBe('true');
    expect(onDiscarded).not.toHaveBeenCalled();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Not now' }));
    await waitFor(() => {
      expect(onDiscarded).toHaveBeenCalledTimes(1);
    });
  });
});

describe('AI phone order caller card (M7-T05)', () => {
  const AI_REQUEST = `/v1/orders/${ORDER_ID}/ai-request`;
  const access = { employeeId: 'owner', deviceId: 'terminal', canEdit: true };
  const caller = () => screen.queryByRole('region', { name: 'AI phone order caller' });
  beforeEach(() => {
    hub.on('GET', AI_REQUEST, {
      status: 200,
      body: {
        externalOrderId: 'call-1',
        callerName: 'Dana',
        callerPhone: '+1 831 555 0100',
        customerMatch: { status: 'NONE', names: [] },
      },
    });
  });

  it('shows the caller on an AI phone draft to staff with customer access', async () => {
    orders.snapshot = { ...orders.snapshot, channel: 'AI_PHONE' };
    orders.install();
    renderEntry({ customerAccess: access });
    const card = await screen.findByRole('region', { name: 'AI phone order caller' });
    expect(card.textContent).toMatch(/Dana · \+1 831 555 0100/);
    expect(card.textContent).toMatch(/then send it to the kitchen/);
  });

  it('shows the customer on a web order, in its own words (M8-T02b)', async () => {
    orders.snapshot = { ...orders.snapshot, channel: 'WEB' };
    orders.install();
    renderEntry({ customerAccess: access });
    const card = await screen.findByRole('region', { name: 'Web order customer' });
    expect(card.textContent).toMatch(/Web order · NOT PAID/);
    expect(card.textContent).toMatch(/Send it to the kitchen to accept it/);
    expect(screen.queryByRole('region', { name: 'AI phone order caller' })).toBeNull();
  });

  it('says it was sent once the AI phone order left the draft', async () => {
    orders.snapshot = { ...orders.snapshot, channel: 'AI_PHONE', fulfillmentStatus: 'ACCEPTED' };
    orders.install();
    renderEntry({ customerAccess: access });
    const card = await screen.findByRole('region', { name: 'AI phone order caller' });
    expect(card.textContent).toMatch(/Sent to the kitchen after a staff check/);
  });

  it('asks nothing without customer access or for a counter order', async () => {
    orders.snapshot = { ...orders.snapshot, channel: 'AI_PHONE' };
    orders.install();
    const first = renderEntry();
    await act(() => Promise.resolve());
    expect(caller()).toBeNull();
    expect(hub.callsTo('GET', AI_REQUEST)).toHaveLength(0);
    first.unmount();

    orders.snapshot = { ...orders.snapshot, channel: 'COUNTER' };
    renderEntry({ customerAccess: access });
    await act(() => Promise.resolve());
    expect(caller()).toBeNull();
    expect(hub.callsTo('GET', AI_REQUEST)).toHaveLength(0);
  });

  // Risk R-07 (playbook CH-13): an allergy said on the call is flagged for anyone checking
  // the order, with or without customer access.
  it('flags an allergy mentioned on an AI phone order for everyone checking it', async () => {
    orders.snapshot = {
      ...orders.snapshot,
      channel: 'AI_PHONE',
      fulfillment: {
        ...orders.snapshot.fulfillment,
        note: 'Severe peanut allergy, please be careful',
      },
    };
    orders.install();
    renderEntry();
    const alert = await screen.findByRole('alert', { name: 'Allergy mentioned' });
    expect(alert.textContent).toMatch(/“Severe peanut allergy, please be careful”/);
    expect(alert.textContent).toMatch(/tell the kitchen before sending/);
  });
});
