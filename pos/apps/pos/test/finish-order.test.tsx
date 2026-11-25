import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { OrderEditEvent, OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrderEntryScreen } from '../src/order/OrderEntryScreen';
import { nextFinishStep } from '../src/order/finish/finishStep';
import { memoryOutbox } from '../src/outbox';
import type { LocalOrder } from '../src/outbox/types';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import { draftSnapshot, envelope, FakeHub, ORDER_ID, pricedLine } from './fake-hub';

/**
 * Q-67 (the owner's home test): the order type is asked when the order is finished, then
 * what that type needs (a customer with a phone, or one with an address), and the send the
 * cashier pressed goes on without a second press.
 */
const menu = cassidysMenu('loc_hub');
const REVISE = `/v1/orders/${ORDER_ID}/revise`;
const SUBMIT = `/v1/orders/${ORDER_ID}/submit`;
const customerId = '019a4b2c-0000-7000-8000-000000000107';
const phone = {
  id: '019a4b2c-0000-7000-8000-000000000201',
  label: '',
  number: '+18315550100',
  primary: true,
};
const address = {
  id: '019a4b2c-0000-7000-8000-000000000301',
  label: 'Home',
  line1: '1 Synthetic Street',
  line2: '',
  city: 'Testville',
  region: 'CA',
  postalCode: '95000',
  country: 'US',
  instructions: '',
  primary: true,
};
const access = { employeeId: 'cashier', deviceId: 'terminal', canEdit: true };
const sticks = {
  lineId: 'l1',
  itemId: 'breadsticks',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};

let hub: FakeHub;
let snapshot: OrderSnapshot;

function startingOrder(over: Partial<OrderSnapshot> = {}): OrderSnapshot {
  const base = draftSnapshot({ type: 'PICKUP' }) as unknown as OrderSnapshot;
  const quote = QuoteOkSchema.parse(base.quote);
  return {
    ...base,
    cart: { ...base.cart, lines: [sticks] },
    quote: {
      ...quote,
      lines: [pricedLine(menu, sticks, 849)],
      subtotalCents: 849,
      totalCents: 849,
    },
    ...over,
  };
}

/** A hub that keeps the one order: type changes, the customer, the send. */
function install(options: { refuseSubmit?: string } = {}) {
  hub
    .on('POST', REVISE, (call) => {
      const body = call.body as { events: OrderEditEvent[] };
      for (const event of body.events) {
        if (event.type === 'FulfillmentSet')
          snapshot = { ...snapshot, fulfillment: event.fulfillment };
        if (event.type === 'CustomerSelected')
          snapshot = {
            ...snapshot,
            customer:
              event.selection === null
                ? null
                : {
                    customerId,
                    customerVersion: 1,
                    name: 'Synthetic Guest',
                    flags: [],
                    phone,
                    address,
                  },
          };
      }
      snapshot = { ...snapshot, revision: snapshot.revision + 1 };
      return { status: 200, body: snapshot };
    })
    .on('POST', SUBMIT, () => {
      if (options.refuseSubmit !== undefined)
        return envelope(422, options.refuseSubmit, 'Add a phone number to the customer');
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        fulfillmentStatus: 'ACCEPTED',
        displayNumber: 7,
      };
      return { status: 200, body: snapshot };
    })
    .on('POST', `/v1/orders/${ORDER_ID}/fulfillment`, () => {
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        fulfillmentStatus: 'IN_PRODUCTION',
      };
      return { status: 200, body: snapshot };
    })
    .on('GET', `/v1/orders/${ORDER_ID}/tenders`, () => ({
      status: 200,
      body: { payments: [], dueCents: 849, orderRevision: snapshot.revision },
    }))
    .on('GET', '/v1/customers/search', {
      status: 200,
      body: {
        customers: [
          { id: customerId, name: 'Synthetic Guest', version: 1, phones: [phone], flags: [] },
        ],
        truncated: false,
      },
    })
    .on('GET', `/v1/customers/${customerId}`, {
      status: 200,
      body: {
        id: customerId,
        locationId: customerId,
        version: 1,
        createdAt: '2026-11-08T08:00:00Z',
        updatedAt: '2026-11-08T08:00:00Z',
        details: {
          name: 'Synthetic Guest',
          phones: [phone],
          addresses: [address],
          flags: [],
          notes: '',
        },
      },
    })
    .install();
}

beforeEach(() => {
  hub = new FakeHub();
  snapshot = startingOrder();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
});

function renderEntry(extra: Partial<React.ComponentProps<typeof OrderEntryScreen>> = {}) {
  const client = createOrderClient(memoryOutbox());
  const onSent = vi.fn();
  const onOrderTypeChosen = vi.fn();
  const ui = (order: LocalOrder) => (
    <ToastProvider>
      <OrderEntryScreen
        order={order}
        menu={menu}
        client={client}
        customerAccess={access}
        askOrderType
        onOrderTypeChosen={onOrderTypeChosen}
        onOrderChanged={(next) => {
          result.rerender(ui(next));
        }}
        onSent={onSent}
        onDone={vi.fn()}
        onDiscarded={vi.fn()}
        {...extra}
      />
    </ToastProvider>
  );
  const result = render(ui(localFromSnapshot(snapshot)));
  return { onSent, onOrderTypeChosen };
}

const finishSheet = () => screen.findByRole('dialog', { name: 'Finish order' });
async function useTheCustomer() {
  const input = await screen.findByLabelText('Phone lookup');
  fireEvent.change(input, { target: { value: '831' } });
  fireEvent.click(await screen.findByRole('button', { name: 'Use Synthetic Guest' }));
}
const revises = () =>
  hub.callsTo('POST', REVISE).map((c) => (c.body as { events: OrderEditEvent[] }).events);
/** Wave 17: the button that replaced Send to kitchen and Send & pay. */
const finishAndPay = () => screen.getByRole('button', { name: /^Finish & pay/ });
const paySheet = () => screen.findByRole('dialog', { name: 'Finish & pay' });
/**
 * On the Finish & pay sheet: send it unpaid, then Done. Nothing is sent before. The unpaid
 * choice is "On hold" on a pickup or dine-in and "Cash (driver collects)" on a delivery
 * (owner, 2026-11-23; note 3 of 2026-11-25).
 */
async function holdAndDone() {
  const sheet = within(await paySheet());
  expect(hub.callsTo('POST', SUBMIT)).toHaveLength(0);
  fireEvent.click(sheet.getByRole('button', { name: /^(On hold|Cash \(driver collects\))/ }));
  fireEvent.click(sheet.getByRole('button', { name: /^Done/ }));
}

describe('Finish order: the type is asked at the end (Q-67)', () => {
  it('pickup: asks the type, then the customer, then Finish & pay, and Done sends', async () => {
    install();
    const { onSent, onOrderTypeChosen } = renderEntry();
    fireEvent.click(finishAndPay());
    const sheet = await finishSheet();
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(0);
    fireEvent.click(within(sheet).getByRole('button', { name: 'Pickup' }));
    // Already pickup in its data: nothing to change, straight to who it is for.
    await useTheCustomer();
    await holdAndDone();
    await waitFor(() => {
      expect(onSent).toHaveBeenCalled();
    });
    expect(onOrderTypeChosen).toHaveBeenCalled();
    expect(revises()).toEqual([
      [
        {
          type: 'CustomerSelected',
          selection: { customerId, customerVersion: 1, phoneId: phone.id, addressId: address.id },
        },
      ],
    ]);
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(1);
  });

  it('dine-in by its key: the table number is optional, then the customer', async () => {
    install();
    const { onSent } = renderEntry();
    fireEvent.click(finishAndPay());
    await finishSheet();
    await act(() => Promise.resolve());
    fireEvent.keyDown(window, { key: 'F7' });
    const table = await screen.findByRole('dialog', { name: 'Table number' });
    fireEvent.click(within(table).getByRole('button', { name: 'No table number' }));
    await useTheCustomer();
    await holdAndDone();
    await waitFor(() => {
      expect(onSent).toHaveBeenCalled();
    });
    expect(revises()[0]).toEqual([{ type: 'FulfillmentSet', fulfillment: { type: 'DINE_IN' } }]);
  });

  it('delivery: shows the delivery details, needs an address, then Continue to Finish & pay', async () => {
    install();
    const { onSent } = renderEntry();
    fireEvent.click(finishAndPay());
    fireEvent.click(within(await finishSheet()).getByRole('button', { name: 'Delivery' }));
    const details = await screen.findByRole('dialog', { name: 'Delivery details' });
    expect(revises()[0]).toEqual([{ type: 'FulfillmentSet', fulfillment: { type: 'DELIVERY' } }]);
    const go = within(details).getByRole('button', { name: 'Continue' });
    expect(go.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(details).getByRole('button', { name: 'Select customer / address' }));
    await useTheCustomer();
    const back = await screen.findByRole('dialog', { name: 'Delivery details' });
    await waitFor(() => {
      expect(within(back).getByRole('button', { name: 'Continue' }).hasAttribute('disabled')).toBe(
        false,
      );
    });
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(0);
    fireEvent.click(within(back).getByRole('button', { name: 'Continue' }));
    await holdAndDone();
    await waitFor(() => {
      expect(onSent).toHaveBeenCalled();
    });
  });

  it('future: asks the time, then the customer, then Finish & pay sends', async () => {
    install();
    const { onSent } = renderEntry();
    fireEvent.click(finishAndPay());
    fireEvent.click(within(await finishSheet()).getByRole('button', { name: 'Future' }));
    const when = await screen.findByRole('dialog', { name: 'When is it for?' });
    fireEvent.change(within(when).getByLabelText('Date and time'), {
      target: { value: '2099-11-07T17:30' },
    });
    fireEvent.click(within(when).getByRole('button', { name: 'Continue' }));
    await useTheCustomer();
    await holdAndDone();
    await waitFor(() => {
      expect(onSent).toHaveBeenCalled();
    });
    const set = revises()[0]?.[0] as { fulfillment: { type: string; scheduledAt: string } };
    expect(set.fulfillment.type).toBe('PICKUP');
    expect(set.fulfillment.scheduledAt).toMatch(/^2099-11-07T17:30:00[+-]\d{2}:\d{2}$/);
  });

  it('Finish & pay goes on to the payment once the step is done, and Done records it after the send', async () => {
    install();
    hub.on('POST', '/v1/tenders', (call) => ({
      status: 201,
      body: {
        paymentId: '019a4b2c-0000-7000-8000-0000000000cc',
        orderId: ORDER_ID,
        orderRevision: snapshot.revision + 1,
        tender: 'CREDIT',
        amountCents: (call.body as { amountCents: number }).amountCents,
        changeCents: 0,
        remainingCents: 0,
      },
    }));
    const { onSent } = renderEntry({ canRecordPayment: true });
    fireEvent.click(finishAndPay());
    expect(within(await finishSheet()).getByText(/then finish & pay/i)).toBeTruthy();
    fireEvent.click(within(await finishSheet()).getByRole('button', { name: 'Pickup' }));
    await useTheCustomer();
    const pay = within(await paySheet());
    // Nothing is sent before Done.
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(0);
    expect(onSent).not.toHaveBeenCalled();
    fireEvent.click(pay.getByRole('button', { name: /^Credit/ }));
    fireEvent.click(pay.getByRole('button', { name: /^Done/ }));
    await waitFor(() => {
      expect(onSent).toHaveBeenCalledTimes(1);
    });
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(1);
    expect(hub.callsTo('POST', '/v1/tenders')).toHaveLength(1);
    expect(hub.callsTo('POST', '/v1/tenders')[0]?.body).toMatchObject({
      tender: 'CREDIT',
      amountCents: 849,
      dueCents: 849,
    });
  });

  it('Back to the order sends nothing, and the next Finish & pay asks again', async () => {
    install();
    const { onSent } = renderEntry();
    fireEvent.click(finishAndPay());
    fireEvent.click(within(await finishSheet()).getByRole('button', { name: 'Back to the order' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Finish order' })).toBeNull();
    });
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(0);
    expect(onSent).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 's', ctrlKey: true });
    expect(await finishSheet()).toBeTruthy();
  });

  it('a type chosen earlier and a customer with a phone: straight to Finish & pay', async () => {
    snapshot = startingOrder({
      customer: { customerId, customerVersion: 1, name: 'Synthetic Guest', flags: [], phone },
    });
    install();
    const { onSent } = renderEntry({ askOrderType: false });
    fireEvent.click(finishAndPay());
    await paySheet();
    expect(screen.queryByRole('dialog', { name: 'Finish order' })).toBeNull();
    expect(screen.queryByLabelText('Phone lookup')).toBeNull();
    await holdAndDone();
    await waitFor(() => {
      expect(onSent).toHaveBeenCalled();
    });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('website and phone-assistant orders came with their type and contact: no question', async () => {
    for (const channel of ['WEB', 'AI_PHONE'] as const) {
      snapshot = startingOrder({ channel });
      hub = new FakeHub();
      install();
      const { onSent } = renderEntry();
      fireEvent.click(finishAndPay());
      expect(screen.queryByRole('dialog', { name: 'Finish order' })).toBeNull();
      await holdAndDone();
      await waitFor(() => {
        expect(onSent).toHaveBeenCalled();
      });
      expect(screen.queryByRole('dialog', { name: 'Finish order' })).toBeNull();
      document.body.innerHTML = '';
    }
  });

  it('the hub asking for the customer opens the customer step, then Finish & pay again', async () => {
    snapshot = startingOrder({
      customer: { customerId, customerVersion: 1, name: 'Synthetic Guest', flags: [], phone },
    });
    install({ refuseSubmit: 'ORDER_CUSTOMER_PHONE_REQUIRED' });
    const { onSent } = renderEntry({ askOrderType: false });
    fireEvent.click(finishAndPay());
    await holdAndDone();
    expect(await screen.findByLabelText('Phone lookup')).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Finish & pay' })).toBeNull();
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(1);
    expect(hub.callsTo('POST', '/v1/tenders')).toHaveLength(0);
    expect(onSent).not.toHaveBeenCalled();
  });
});

describe('nextFinishStep', () => {
  const local = (over: Partial<OrderSnapshot> = {}, queued = 0): LocalOrder => ({
    ...localFromSnapshot(startingOrder(over)),
    queued,
  });
  const progress = { typeChosen: true, deliveryReviewed: false, customerAsked: false };
  it('asks the type first, then what the type needs', () => {
    expect(nextFinishStep(local(), { ...progress, typeChosen: false })).toBe('type');
    expect(nextFinishStep(local(), progress)).toBe('customer');
    expect(
      nextFinishStep(
        local({ customer: { customerId, customerVersion: 1, name: 'G', flags: [], phone } }),
        progress,
      ),
    ).toBe('go');
    expect(nextFinishStep(local({ fulfillment: { type: 'DELIVERY' } }), progress)).toBe('delivery');
    expect(
      nextFinishStep(local({ fulfillment: { type: 'DELIVERY' } }), {
        ...progress,
        deliveryReviewed: true,
      }),
    ).toBe('go');
  });
  it('goes on with a customer typed while the hub was away, without asking again (Q-94)', () => {
    const typed: LocalOrder = {
      ...local({}, 1),
      customerSelectionPending: true,
      typedCustomer: { name: 'Riley Example', phone: '8315550177' },
    };
    expect(nextFinishStep(typed, progress)).toBe('go');
    // A delivery still needs its address looked at: typing a name is not enough for one.
    expect(nextFinishStep({ ...typed, fulfillment: { type: 'DELIVERY' } }, progress)).toBe(
      'delivery',
    );
  });
  it('does not ask again for a customer still waiting for the hub', () => {
    expect(nextFinishStep(local({}, 1), { ...progress, customerAsked: true })).toBe('go');
    expect(nextFinishStep(local({}, 1), progress)).toBe('customer');
  });
});
