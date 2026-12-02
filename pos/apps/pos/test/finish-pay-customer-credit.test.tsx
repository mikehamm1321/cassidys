import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { OrderSnapshot } from '@cassidys/contracts';
import { QuoteOkSchema } from '@cassidys/contracts';
import { cassidysMenu } from '@cassidys/testing';
import { ToastProvider } from '@cassidys/ui';
import { OrderEntryScreen } from '../src/order/OrderEntryScreen';
import { memoryOutbox } from '../src/outbox';
import type { LocalOrder } from '../src/outbox/types';
import { createOrderClient, localFromSnapshot } from '../src/sync';
import {
  DOWN,
  draftSnapshot,
  envelope,
  FakeHub,
  ORDER_ID,
  pricedLine,
  type FakeResponse,
  type RecordedCall,
} from './fake-hub';

/**
 * ADR-0019 in Finish & pay: "Customer credit" is one more choice beside Cash and Credit when
 * the order's customer has credit. The quick finish still records exactly ONE payment after
 * the send: the credit (after a manager's PIN); what is left is paid with Pay, as a Credit
 * part is today. Also: the ticket's "Credit on file" is read again after a payment by credit
 * and after its undo, so it never shows what was just spent.
 */
const menu = cassidysMenu('loc_hub');
const CUSTOMER = '019a4b2c-0000-7000-8000-000000000101';
const PHONE = '019a4b2c-0000-7000-8000-000000000102';
const PAYMENT_ID = '019a4b2c-0000-7000-8000-0000000000cc';
const OVERRIDE_ID = '019a4b2c-0000-7000-8000-00000000f001';
const CHALLENGE = 'c'.repeat(64);
const SUBMIT = `/v1/orders/${ORDER_ID}/submit`;
const FIRE = `/v1/orders/${ORDER_ID}/fulfillment`;
const TENDERS = `/v1/orders/${ORDER_ID}/tenders`;
const CREDITS = `/v1/customers/${CUSTOMER}/credits`;
const PAY_CREDIT = '/v1/tenders/customer-credit';
const RECORD = '/v1/tenders';
const UNDO = '/v1/tenders/undo';
const OVERRIDE = '/v1/auth/override';
const sticks = {
  lineId: 'l1',
  itemId: 'breadsticks',
  variantId: 'regular',
  quantity: 1,
  modifiers: [],
};

let hub: FakeHub;
let snapshot: OrderSnapshot;
/** What the customer's file holds, by the fake hub. */
let file: number;
/** Payments by credit the hub wrote (one per recorded payment, never per request). */
let written: number;
let keys: Map<string, { body: string; answer: FakeResponse }>;
/** The next answer to a payment by credit, once (after its key is checked). */
let next: FakeResponse | undefined;
/** Record the approved request but lose its answer, once. */
let loseAnswer: boolean;

/** A priced pickup draft for Dana R. (with a phone): bread sticks $8.49, tax $0.83, total $9.32. */
function startingOrder(over: Partial<OrderSnapshot> = {}): OrderSnapshot {
  const base = draftSnapshot({ type: 'PICKUP' }, 2) as unknown as OrderSnapshot;
  const quote = QuoteOkSchema.parse(base.quote);
  return {
    ...base,
    cart: { ...base.cart, lines: [sticks] },
    customer: {
      customerId: CUSTOMER,
      customerVersion: 1,
      name: 'Dana R.',
      phone: { id: PHONE, label: '', number: '+15555550123', primary: true },
      flags: [],
    },
    quote: {
      ...quote,
      lines: [pricedLine(menu, sticks, 849)],
      subtotalCents: 849,
      taxCents: 83,
      totalCents: 932,
    },
    ...over,
  };
}

const total = () => (snapshot.quote.ok ? snapshot.quote.totalCents : 0);
let paid = 0;

function payByCredit(call: RecordedCall): FakeResponse {
  const key = call.headers['idempotency-key'] ?? '';
  const body = JSON.stringify(call.body);
  const before = keys.get(key);
  if (before !== undefined)
    return before.body === body
      ? before.answer
      : envelope(409, 'TENDER_KEY_REUSED', 'This key was used for another request');
  const answer = ((): FakeResponse => {
    if (next !== undefined) {
      const once = next;
      next = undefined;
      return once;
    }
    const sent = call.body as {
      expectedRevision: number;
      amountCents: number;
      dueCents: number;
      overrideId?: string;
    };
    if (sent.expectedRevision !== snapshot.revision || sent.dueCents !== total() - paid)
      return envelope(409, 'TENDER_CONFLICT', 'The order changed');
    if (sent.amountCents > file)
      return envelope(409, 'CUSTOMER_CREDIT_SHORT', 'Not enough', {
        details: { balanceCents: file },
      });
    if (sent.overrideId === undefined)
      return envelope(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
        details: { permission: 'CUSTOMER_CREDIT', overridable: true, challenge: CHALLENGE },
      });
    written += 1;
    file -= sent.amountCents;
    paid += sent.amountCents;
    snapshot = {
      ...snapshot,
      revision: snapshot.revision + 1,
      paymentStatus: paid >= total() ? 'PAID' : 'PARTIALLY_PAID',
    };
    return {
      status: 201,
      body: {
        paymentId: PAYMENT_ID,
        orderId: ORDER_ID,
        orderRevision: snapshot.revision,
        amountCents: sent.amountCents,
        remainingCents: total() - paid,
        balanceCents: file,
      },
    };
  })();
  keys.set(key, { body, answer });
  if (loseAnswer && answer.status === 201) {
    loseAnswer = false;
    return DOWN;
  }
  return answer;
}

function install() {
  hub
    .on('POST', SUBMIT, () => {
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        fulfillmentStatus: 'ACCEPTED',
        displayNumber: 7,
      };
      return { status: 200, body: snapshot };
    })
    .on('POST', FIRE, () => {
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        fulfillmentStatus: 'IN_PRODUCTION',
      };
      return { status: 200, body: snapshot };
    })
    .on('GET', `/v1/orders/${ORDER_ID}`, () => ({ status: 200, body: snapshot }))
    .on('GET', TENDERS, () => ({
      status: 200,
      body: {
        payments:
          paid > 0
            ? [
                {
                  paymentId: PAYMENT_ID,
                  tender: 'CUSTOMER_CREDIT',
                  amountCents: paid,
                  recordedAt: '2026-11-24T19:00:00.000Z',
                  recordedBy: 'Sam',
                  undone: false,
                  canUndo: true,
                },
              ]
            : [],
        dueCents: total() - paid,
        orderRevision: snapshot.revision,
      },
    }))
    .on('GET', CREDITS, () => ({
      status: 200,
      body: { customerId: CUSTOMER, balanceCents: file, entries: [], maxGrantCents: 10_000 },
    }))
    .on('POST', PAY_CREDIT, payByCredit)
    .on('POST', OVERRIDE, (call) =>
      (call.body as { pin: string }).pin === '2468'
        ? {
            status: 201,
            body: {
              overrideId: OVERRIDE_ID,
              approvedBy: { id: 'e-mgr', displayName: 'Riley', roleId: 'MANAGER' },
              permission: 'CUSTOMER_CREDIT',
              expiresAt: '2026-11-24T19:01:30.000Z',
            },
          }
        : envelope(401, 'PIN_INVALID', 'Wrong PIN'),
    )
    .on('POST', UNDO, (call) => {
      const amount = paid;
      file += amount;
      paid = 0;
      snapshot = { ...snapshot, revision: snapshot.revision + 1, paymentStatus: 'UNPAID' };
      return {
        status: 201,
        body: {
          reversalId: '019a4b2c-0000-7000-8000-0000000000d1',
          paymentId: (call.body as { paymentId: string }).paymentId,
          orderId: ORDER_ID,
          orderRevision: snapshot.revision,
          tender: 'CUSTOMER_CREDIT',
          amountCents: amount,
        },
      };
    })
    .install();
}

beforeEach(() => {
  hub = new FakeHub();
  snapshot = startingOrder();
  file = 1200;
  written = 0;
  paid = 0;
  keys = new Map();
  next = undefined;
  loseAnswer = false;
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  sessionStorage.clear();
});

function renderEntry(extra: Partial<React.ComponentProps<typeof OrderEntryScreen>> = {}) {
  const client = createOrderClient(memoryOutbox());
  const onSent = vi.fn();
  const onPaymentTaken = vi.fn();
  const onOrderChanged = vi.fn((changed: LocalOrder) => {
    result.rerender(ui(changed));
  });
  const ui = (order: LocalOrder) => (
    <ToastProvider>
      <OrderEntryScreen
        order={order}
        menu={menu}
        client={client}
        canRecordPayment
        canRefundPayment
        customerAccess={{ employeeId: 'e-owner', deviceId: 'd-test', canEdit: true }}
        onOrderChanged={onOrderChanged}
        onSent={onSent}
        onDone={vi.fn()}
        onDiscarded={vi.fn()}
        onPaymentTaken={onPaymentTaken}
        {...extra}
      />
    </ToastProvider>
  );
  const result = render(ui(localFromSnapshot(snapshot)));
  return { ...result, onSent, onPaymentTaken };
}

const finishButton = () => screen.getByRole('button', { name: /^Finish & pay/ });
const sheet = () => screen.findByRole('dialog', { name: 'Finish & pay' });
const methods = () => within(screen.getByRole('group', { name: 'How it is paid' }));
const creditMethod = () =>
  methods().findByRole<HTMLButtonElement>('button', { name: /^Customer credit/ });
const doneButton = () =>
  within(screen.getByRole('dialog', { name: 'Finish & pay' })).getByRole<HTMLButtonElement>(
    'button',
    { name: /^Done/ },
  );
const creditCalls = () => hub.callsTo('POST', PAY_CREDIT);
const ticket = () => within(screen.getByRole('complementary', { name: 'Ticket' }));
async function approve() {
  const approval = await screen.findByRole('dialog', { name: 'Manager approval needed' });
  const keysPad = await within(approval).findByRole('group', { name: 'Manager PIN' });
  for (const d of '2468') fireEvent.click(within(keysPad).getByRole('button', { name: d }));
  fireEvent.click(within(approval).getByRole('button', { name: 'Approve' }));
  return approval;
}

describe('Finish & pay: "Customer credit" (ADR-0019)', () => {
  it('offered beside Cash and Credit, on the next free key, saying what is on the file', async () => {
    install();
    renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    const choice = await creditMethod();
    expect(choice.getAttribute('aria-keyshortcuts') ?? choice.textContent).toMatch(/F5/);
    expect(screen.getByText('Customer credit: $12.00 on file')).toBeTruthy();
    // The existing choices keep their keys and their order; the new one comes after Credit.
    const labels = methods()
      .getAllByRole('button')
      .map((b) => b.textContent);
    expect(labels.map((l) => l.replace(/F\d$/, ''))).toEqual([
      'Cash',
      'Credit',
      'Customer credit',
      'On hold',
    ]);
    fireEvent.keyDown(window, { key: 'F5' });
    expect(choice.getAttribute('aria-pressed')).toBe('true');
    // $12.00 on file, $9.32 due: the smaller.
    expect(screen.getByRole('status', { name: 'Customer credit to use' }).textContent).toBe(
      '$9.32',
    );
  });

  it('not offered with no credit on the file, with the hub away, or with no customer', async () => {
    file = 0;
    install();
    const first = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    await waitFor(() => {
      expect(hub.callsTo('GET', CREDITS).length).toBeGreaterThanOrEqual(2);
    });
    expect(methods().queryByRole('button', { name: /^Customer credit/ })).toBeNull();
    first.unmount();

    file = 1200;
    const away = renderEntry({ hubAway: true });
    fireEvent.click(finishButton());
    await sheet();
    expect(methods().queryByRole('button', { name: /^Customer credit/ })).toBeNull();
    away.unmount();

    const { customer: _gone, ...rest } = startingOrder();
    snapshot = rest;
    renderEntry();
    fireEvent.click(finishButton());
    await screen.findByRole('dialog');
    expect(screen.queryByRole('button', { name: /^Customer credit/ })).toBeNull();
  });

  it('a part: sent, the PIN, ONE payment by credit, and Pay for the rest', async () => {
    file = 500;
    install();
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(await creditMethod());
    // The default: the smaller of the file and the total.
    expect(screen.getByRole('status', { name: 'Customer credit to use' }).textContent).toBe(
      '$5.00',
    );
    fireEvent.click(doneButton());
    const approval = await screen.findByRole('dialog', { name: 'Manager approval needed' });
    expect(within(approval).getByText("$5.00 of Dana R.'s credit on order #7")).toBeTruthy();
    // Sent first, and nothing written before the PIN.
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(1);
    expect(written).toBe(0);
    await approve();
    const open = await sheet();
    expect(await within(open).findByText('Part paid with customer credit. Recorded.')).toBeTruthy();
    expect(
      within(open).getByText(/Still due \$4\.32: go back to the order and press Pay/),
    ).toBeTruthy();
    const [first, approved] = creditCalls();
    expect(creditCalls()).toHaveLength(2);
    expect(first?.body).toEqual({
      orderId: ORDER_ID,
      expectedRevision: 4,
      amountCents: 500,
      dueCents: 932,
    });
    expect(approved?.body).toEqual({ ...(first?.body as object), overrideId: OVERRIDE_ID });
    expect(approved?.headers['idempotency-key']).not.toBe(first?.headers['idempotency-key']);
    expect(written).toBe(1);
    expect(hub.callsTo('POST', RECORD)).toHaveLength(0);
    expect(hub.callsTo('POST', OVERRIDE)[0]?.body).toMatchObject({
      reason: '$5.00 customer credit on order #7',
    });
    fireEvent.click(within(open).getByRole('button', { name: 'Back to the order' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Finish & pay' })).toBeNull();
    });
    expect(view.onSent).not.toHaveBeenCalled();
    expect(await screen.findByRole('button', { name: 'Pay' })).toBeTruthy();
  });

  it('the whole: paid by credit, on to the next order like any payment in full', async () => {
    file = 5000;
    install();
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(await creditMethod());
    expect(screen.getByRole('status', { name: 'Customer credit to use' }).textContent).toBe(
      '$9.32',
    );
    fireEvent.click(doneButton());
    await approve();
    await waitFor(() => {
      expect(view.onSent).toHaveBeenCalledTimes(1);
    });
    expect(written).toBe(1);
    expect(creditCalls()[1]?.body).toMatchObject({ amountCents: 932, dueCents: 932 });
    expect(hub.callsTo('POST', RECORD)).toHaveLength(0);
  });

  it('never above the file (below the total): Done stays off', async () => {
    file = 500;
    install();
    renderEntry();
    fireEvent.click(finishButton());
    const open = await sheet();
    fireEvent.click(await creditMethod());
    const keysPad = within(open).getByRole('group', { name: 'Customer credit to use' });
    for (const d of '700') fireEvent.click(within(keysPad).getByRole('button', { name: d }));
    expect(doneButton().disabled).toBe(true);
    expect(
      within(open).getByText('Dana R. has $5.00 credit on file: no more than that can be used.'),
    ).toBeTruthy();
    fireEvent.click(doneButton());
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(0);
    fireEvent.click(within(keysPad).getByRole('button', { name: 'Clear' }));
    expect(doneButton().disabled).toBe(false);
  });

  it('never above the total (below the file): Done stays off', async () => {
    file = 5000;
    install();
    renderEntry();
    fireEvent.click(finishButton());
    const open = await sheet();
    fireEvent.click(await creditMethod());
    const keysPad = within(open).getByRole('group', { name: 'Customer credit to use' });
    for (const d of '1000') fireEvent.click(within(keysPad).getByRole('button', { name: d }));
    expect(doneButton().disabled).toBe(true);
    expect(within(open).getByText('Cannot be more than the total, $9.32.')).toBeTruthy();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(hub.callsTo('POST', SUBMIT)).toHaveLength(0);
    fireEvent.click(within(keysPad).getByRole('button', { name: 'Clear' }));
    expect(doneButton().disabled).toBe(false);
  });

  it('a lost reply to the approved request: Record payment sends THAT request with THAT key', async () => {
    file = 500;
    install();
    loseAnswer = true;
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(await creditMethod());
    fireEvent.click(doneButton());
    await approve();
    const open = await sheet();
    await within(open).findByText(/payment is not recorded yet/i);
    fireEvent.click(within(open).getByRole('button', { name: 'Record payment' }));
    expect(await within(open).findByText('Part paid with customer credit. Recorded.')).toBeTruthy();
    const [, approved, again] = creditCalls();
    expect(creditCalls()).toHaveLength(3);
    expect(again?.headers['idempotency-key']).toBe(approved?.headers['idempotency-key']);
    expect(again?.body).toEqual(approved?.body);
    expect(written).toBe(1);
    expect(view.onSent).not.toHaveBeenCalled();
  });

  it('the PIN sheet closed: nothing written, and Record payment opens the pay sheet', async () => {
    install();
    renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(await creditMethod());
    fireEvent.click(doneButton());
    const approval = await screen.findByRole('dialog', { name: 'Manager approval needed' });
    fireEvent.click(within(approval).getByRole('button', { name: /Close/ }));
    const open = await sheet();
    expect(
      await within(open).findByText(
        'Sent to the kitchen. The customer credit is not used: no manager approved it. Press Record payment to pay the order.',
      ),
    ).toBeTruthy();
    expect(written).toBe(0);
    fireEvent.click(within(open).getByRole('button', { name: 'Record payment' }));
    const pay = await screen.findByRole('dialog', { name: 'Payment · order #7' });
    // The pay sheet offers the credit again (the hub is here, the file holds it).
    expect(await within(pay).findByRole('button', { name: 'Customer credit' })).toBeTruthy();
  });

  it('a refusal before the PIN is said plainly, and no PIN is asked for', async () => {
    install();
    next = envelope(409, 'CUSTOMER_CREDIT_IN_USE', 'Another customer');
    renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(await creditMethod());
    fireEvent.click(doneButton());
    const open = await sheet();
    expect(
      await within(open).findByText(
        /This order used another customer's credit before\. Pay the rest by Cash or Credit\./,
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('dialog', { name: 'Manager approval needed' })).toBeNull();
  });

  it('the send only queues (hub away at Done): no credit request and no "taken" reminder', async () => {
    install();
    hub.on('POST', SUBMIT, DOWN);
    const view = renderEntry();
    fireEvent.click(finishButton());
    await sheet();
    fireEvent.click(await creditMethod());
    fireEvent.click(doneButton());
    expect(await screen.findByText('Customer credit not used')).toBeTruthy();
    expect(creditCalls()).toHaveLength(0);
    expect(view.onPaymentTaken).not.toHaveBeenCalled();
  });
});

describe('"Credit on file" on the ticket after a payment by credit and its undo', () => {
  function sentOrder() {
    snapshot = startingOrder({
      revision: 4,
      fulfillmentStatus: 'IN_PRODUCTION',
      displayNumber: 7,
    });
  }

  it('read again after the pay sheet used it, and again after its undo', async () => {
    sentOrder();
    install();
    renderEntry();
    expect(await ticket().findByText('Credit on file: $12.00')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Pay' }));
    const pay = await screen.findByRole('dialog', { name: 'Payment · order #7' });
    fireEvent.click(await within(pay).findByRole('button', { name: 'Customer credit' }));
    const keysPad = within(pay).getByRole('group', { name: 'Credit amount keys' });
    fireEvent.click(within(keysPad).getByRole('button', { name: 'Clear' }));
    for (const d of '500') fireEvent.click(within(keysPad).getByRole('button', { name: d }));
    fireEvent.click(within(pay).getByRole('button', { name: 'Use $5.00' }));
    await approve();
    expect(await within(pay).findByText('Part paid with customer credit. Recorded.')).toBeTruthy();
    expect(await ticket().findByText('Credit on file: $7.00')).toBeTruthy();
    fireEvent.click(within(pay).getByRole('button', { name: /Close, \$4\.32 still due/ }));
    // The undo on the order's Payment sheet puts it back on the file.
    fireEvent.click(await screen.findByRole('button', { name: 'Payment' }));
    const record = await screen.findByRole('dialog', { name: 'Payment record · order #7' });
    fireEvent.click(await within(record).findByRole('button', { name: 'Undo this payment' }));
    fireEvent.click(within(record).getByRole('button', { name: 'Not paid yet' }));
    fireEvent.click(within(record).getByRole('button', { name: 'Yes, undo it' }));
    expect(
      await within(record).findByText(/The credit is back on the customer's file\./),
    ).toBeTruthy();
    expect(await ticket().findByText('Credit on file: $12.00')).toBeTruthy();
  });
});
