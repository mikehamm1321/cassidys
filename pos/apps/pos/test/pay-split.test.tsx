import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { cents, splitDue, type SplitPlan } from '@cassidys/domain';
import { ToastProvider } from '@cassidys/ui';
import { PaySheet } from '../src/order/PaySheet';
import { DOWN, envelope, FakeHub, type FakeResponse, type RecordedCall } from './fake-hub';

const ORDER = '019a4b2c-0000-7000-8000-0000000000aa';
const TENDERS = '/v1/tenders';
const LIST = `/v1/orders/${ORDER}/tenders`;
const TOTAL = 2189;

interface Sent {
  orderId: string;
  expectedRevision: number;
  tender: 'CASH' | 'CREDIT';
  amountCents: number;
  dueCents?: number;
  tenderedCents?: number;
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
  sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

/**
 * A hub that keeps one order's balance by the real rules (TenderStore.record): a key it has
 * answered gets the saved answer again, whatever happened since; the revision must be the
 * current one; without `dueCents` only the whole balance is taken; with it the named balance
 * must be the hub's own and the part no more than it.
 */
function orderOnHub(total = TOTAL, revision = 3) {
  const state = { due: total, revision, payments: 0, records: 0 };
  const answers = new Map<string, FakeResponse>();
  const fresh = (call: RecordedCall): FakeResponse => {
    const body = call.body as Sent;
    if (body.expectedRevision !== state.revision)
      return envelope(409, 'TENDER_CONFLICT', 'The order changed; reload it');
    if (
      body.dueCents === undefined
        ? body.amountCents !== state.due
        : body.dueCents !== state.due || body.amountCents > state.due
    )
      return envelope(409, 'TENDER_AMOUNT_MISMATCH', 'That is not what is due');
    state.due -= body.amountCents;
    state.revision += 1;
    state.payments += 1;
    state.records += 1;
    return {
      status: 201,
      body: {
        paymentId: `019a4b2c-0000-7000-8000-0000000000c${String(state.payments)}`,
        orderId: ORDER,
        orderRevision: state.revision,
        tender: body.tender,
        amountCents: body.amountCents,
        changeCents: (body.tenderedCents ?? body.amountCents) - body.amountCents,
        remainingCents: state.due,
      },
    };
  };
  const record = (call: RecordedCall): FakeResponse => {
    const key = call.headers['idempotency-key'] ?? '';
    const prior = answers.get(key);
    if (prior !== undefined) return prior;
    const answer = fresh(call);
    if (answer.status === 201) answers.set(key, answer);
    return answer;
  };
  const list = (): FakeResponse => ({
    status: 200,
    body: {
      payments: Array.from({ length: state.payments }, (_, index) => ({
        paymentId: `019a4b2c-0000-7000-8000-0000000000c${String(index + 1)}`,
        tender: 'CREDIT',
        amountCents: 1,
        recordedAt: '2026-11-11T19:12:00.000Z',
        recordedBy: 'Sam',
        undone: false,
        canUndo: false,
      })),
      dueCents: state.due,
      orderRevision: state.revision,
    },
  });
  hub.on('POST', TENDERS, record);
  hub.on('GET', LIST, list);
  return {
    state,
    record,
    list,
    /** Another terminal records a part. */
    elsewhere(amount: number) {
      state.due -= amount;
      state.revision += 1;
      state.payments += 1;
    },
  };
}

function renderSheet(props: Partial<React.ComponentProps<typeof PaySheet>> = {}) {
  const onPaid = vi.fn();
  const onClose = vi.fn();
  render(
    <ToastProvider>
      <PaySheet
        orderId={ORDER}
        displayNumber={12}
        dueCents={TOTAL}
        delivery={false}
        onPaid={onPaid}
        onClose={onClose}
        {...props}
      />
    </ToastProvider>,
  );
  return { onPaid, onClose, sheet: screen.getByRole('dialog', { name: 'Payment · order #12' }) };
}
const settled = async (root: HTMLElement) => {
  await waitFor(() => {
    expect(within(root).queryByText(/Asking the hub what is still due/)).toBeNull();
  });
};
/** The sheet, once the hub has said what is due. */
async function opened(props: Partial<React.ComponentProps<typeof PaySheet>> = {}) {
  const view = renderSheet(props);
  await settled(view.sheet);
  return view;
}
const tap = (root: HTMLElement, name: string | RegExp) => {
  fireEvent.click(within(root).getByRole('button', { name }));
};
const has = (root: HTMLElement, name: string | RegExp) =>
  within(root).queryByRole('button', { name }) !== null;
const disabled = (root: HTMLElement, name: string | RegExp) =>
  within(root).getByRole<HTMLButtonElement>('button', { name }).disabled;
const sent = () => hub.callsTo('POST', TENDERS).map((c) => c.body as Sent);
const keys = () => hub.callsTo('POST', TENDERS).map((c) => c.headers['idempotency-key']);
const usd = (amount: number) => `$${(amount / 100).toFixed(2)}`;
/** What the domain proposes for the whole order: the sheet must record exactly these. */
const shares = (plan: SplitPlan): number[] => splitDue(cents(TOTAL), plan);
const type = (root: HTMLElement, digits: string) => {
  for (const digit of digits) tap(root, digit);
};

describe('the pay sheet asks the hub what is due (M6-T07b)', () => {
  it('nothing can be pressed until the hub has answered, and the order screen`s total is never offered', async () => {
    const order = orderOnHub();
    // A part was recorded at another terminal; the order screen still shows the whole total.
    order.elsewhere(1000);
    hub.install();
    const { sheet } = renderSheet();
    for (const name of [/^Exact/, 'Credit', 'Split']) expect(has(sheet, name)).toBe(false);
    await waitFor(() => {
      expect(has(sheet, 'Exact $11.89')).toBe(true);
    });
    expect(has(sheet, `Exact ${usd(TOTAL)}`)).toBe(false);
    expect(within(sheet).getByText(/Part of this order is already paid/)).toBeTruthy();
    tap(sheet, 'Credit');
    await within(sheet).findByText('Paid by credit card. Recorded.');
    expect(within(sheet).getByText('The order is paid in full.')).toBeTruthy();
    expect(sent()).toEqual([
      { orderId: ORDER, expectedRevision: 4, tender: 'CREDIT', amountCents: 1189, dueCents: 1189 },
    ]);
  });

  it('with the hub away at opening nothing is offered; Ask again reads the balance', async () => {
    const order = orderOnHub();
    hub.on('GET', LIST, DOWN).install();
    const { sheet } = await opened();
    expect(within(sheet).getByText(/cannot show what is still due/)).toBeTruthy();
    for (const name of [/^Exact/, 'Credit', 'Split', 'Other amount'])
      expect(has(sheet, name)).toBe(false);
    hub.on('GET', LIST, order.list);
    tap(sheet, 'Ask again');
    await waitFor(() => {
      expect(has(sheet, `Exact ${usd(TOTAL)}`)).toBe(true);
    });
    expect(sent()).toHaveLength(0);
  });

  it('nothing due by the hub: nothing can be recorded', async () => {
    const order = orderOnHub();
    order.elsewhere(TOTAL);
    hub.install();
    const { sheet } = await opened();
    expect(within(sheet).getByText(/Nothing is due on this order now/)).toBeTruthy();
    for (const name of [/^Exact/, 'Credit', 'Split']) expect(has(sheet, name)).toBe(false);
    expect(sent()).toHaveLength(0);
  });

  it('a hub that does not say which revision its balance belongs to is treated as no answer', async () => {
    hub.on('GET', LIST, { status: 200, body: { payments: [], dueCents: 1189 } }).install();
    const { sheet } = await opened();
    expect(within(sheet).getByText(/cannot show what is still due/)).toBeTruthy();
    expect(has(sheet, 'Credit')).toBe(false);
  });

  it('refused and the hub then away: nothing is offered until the balance is known again', async () => {
    const order = orderOnHub();
    hub.install();
    const { sheet } = await opened();
    order.elsewhere(500);
    hub.on('GET', LIST, DOWN);
    tap(sheet, `Exact ${usd(TOTAL)}`);
    expect(await within(sheet).findByText(/cannot show what is still due/)).toBeTruthy();
    for (const name of [/^Exact/, 'Credit', 'Split', 'Other amount'])
      expect(has(sheet, name)).toBe(false);
    hub.on('GET', LIST, order.list);
    tap(sheet, 'Ask again');
    await waitFor(() => {
      expect(has(sheet, 'Exact $16.89')).toBe(true);
    });
    expect(order.state.records).toBe(0);
  });

  it('a press the hub cannot match to the one before is not called "nothing recorded": the balance is read again', async () => {
    const order = orderOnHub();
    hub.on('POST', TENDERS, envelope(409, 'TENDER_KEY_REUSED', 'Key used for another record'));
    hub.install();
    const { sheet } = await opened();
    order.elsewhere(189);
    tap(sheet, 'Credit');
    expect(await within(sheet).findByText(/could not match this press/)).toBeTruthy();
    await waitFor(() => {
      expect(has(sheet, 'Exact $20.00')).toBe(true);
    });
    expect(hub.callsTo('GET', LIST)).toHaveLength(2);
  });
});

describe('a split check on the pay sheet (M6-T07b)', () => {
  it('three ways: each part is its own record, naming the balance and revision the hub gave last', async () => {
    orderOnHub();
    hub.install();
    const [a = 0, b = 0, c = 0] = shares({ kind: 'EVEN', ways: 3 });
    const { onPaid, onClose, sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, '3 ways');
    expect(within(sheet).getByText('Part 1 of 3')).toBeTruthy();
    expect(within(sheet).getByText(`Balance ${usd(TOTAL)}`)).toBeTruthy();
    // Only this part can be recorded: the whole balance is not on a button any more.
    expect(has(sheet, `Exact ${usd(TOTAL)}`)).toBe(false);
    tap(sheet, 'Credit');
    await within(sheet).findByText('Part paid by credit card. Recorded.');
    expect(within(sheet).getByText(`Still due ${usd(b + c)}`)).toBeTruthy();
    expect(onPaid).toHaveBeenCalledTimes(1);
    tap(sheet, 'Next payment');
    expect(within(sheet).getByText('Part 2 of 3')).toBeTruthy();
    tap(sheet, `Exact ${usd(b)}`);
    await within(sheet).findByText('Part paid in cash. Recorded.');
    tap(sheet, 'Next payment');
    expect(within(sheet).getByText('Part 3 of 3')).toBeTruthy();
    tap(sheet, 'Credit');
    await within(sheet).findByText('Paid by credit card. Recorded.');
    expect(within(sheet).getByText('The order is paid in full.')).toBeTruthy();
    expect(sent()).toEqual([
      { orderId: ORDER, expectedRevision: 3, tender: 'CREDIT', amountCents: a, dueCents: TOTAL },
      {
        orderId: ORDER,
        expectedRevision: 4,
        tender: 'CASH',
        amountCents: b,
        tenderedCents: b,
        dueCents: b + c,
      },
      { orderId: ORDER, expectedRevision: 5, tender: 'CREDIT', amountCents: c, dueCents: c },
    ]);
    expect(a + b + c).toBe(TOTAL);
    expect(new Set(keys()).size).toBe(3);
    expect(onPaid).toHaveBeenCalledTimes(3);
    // The balance was asked for once, at opening: first answers carry the next balance.
    expect(hub.callsTo('GET', LIST)).toHaveLength(1);
    tap(sheet, 'Done');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('by amount: the typed part is recorded, cash change is for the part and stays on screen for the next', async () => {
    orderOnHub();
    hub.install();
    const { sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, 'An amount');
    // Nothing, the whole balance or more is not a part.
    tap(sheet, 'Use this amount');
    type(sheet, '2189');
    tap(sheet, 'Use this amount');
    expect(within(sheet).queryByText(/Part 1 of/)).toBeNull();
    tap(sheet, 'Clear');
    type(sheet, '1000');
    expect(within(sheet).getByText('Leaves $11.89 for the next payment.')).toBeTruthy();
    tap(sheet, 'Use this amount');
    expect(within(sheet).getByText('Part 1 of 2')).toBeTruthy();
    tap(sheet, '$20.00');
    await within(sheet).findByText('Part paid in cash. Recorded.');
    expect(within(sheet).getByText('$10.00', { selector: 'strong' })).toBeTruthy();
    expect(within(sheet).getByText('Still due $11.89')).toBeTruthy();
    expect(sent()).toEqual([
      {
        orderId: ORDER,
        expectedRevision: 3,
        tender: 'CASH',
        amountCents: 1000,
        tenderedCents: 2000,
        dueCents: TOTAL,
      },
    ]);
    // A fast Enter must not lose the change the cashier still has to hand back.
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(within(sheet).getByText('Part 2 of 2')).toBeTruthy();
    expect(within(sheet).getByText('Last payment: cash, change due $10.00.')).toBeTruthy();
    expect(has(sheet, 'Exact $11.89')).toBe(true);
  });

  it('cash typed for a part has to cover the part, not the whole balance', async () => {
    orderOnHub();
    hub.install();
    const { sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, 'An amount');
    type(sheet, '1000');
    tap(sheet, 'Use this amount');
    tap(sheet, 'Other amount');
    type(sheet, '999');
    expect(within(sheet).getByText(/at least \$10\.00/)).toBeTruthy();
    tap(sheet, 'Record cash');
    expect(sent()).toHaveLength(0);
    tap(sheet, 'Clear');
    type(sheet, '1500');
    expect(within(sheet).getByText('Change due $5.00')).toBeTruthy();
    tap(sheet, 'Record cash');
    await within(sheet).findByText('Part paid in cash. Recorded.');
    expect(sent()[0]).toMatchObject({ amountCents: 1000, tenderedCents: 1500, dueCents: TOTAL });
  });

  it('after a lost reply on a part only the same record can be sent again', async () => {
    const order = orderOnHub();
    hub.on('POST', TENDERS, DOWN).install();
    const { onPaid, sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, '2 ways');
    tap(sheet, 'Credit');
    expect(await within(sheet).findByText(/this payment may not be recorded yet/)).toBeTruthy();
    // Not another kind of payment, not another split, not the next part.
    for (const name of [/^Exact/, 'Other amount', 'Credit', 'Change split'])
      expect(disabled(sheet, name)).toBe(true);
    expect(has(sheet, 'Next payment')).toBe(false);
    hub.on('POST', TENDERS, order.record);
    tap(sheet, 'Try again');
    await within(sheet).findByText('Part paid by credit card. Recorded.');
    const calls = hub.callsTo('POST', TENDERS);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.headers['idempotency-key']).toBe(calls[0]?.headers['idempotency-key']);
    expect(calls[1]?.body).toEqual(calls[0]?.body);
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(order.state.records).toBe(1);
  });

  it('the reply was lost but the part was recorded, and the order moved on: Try again shows the hub`s balance of now, not the saved answer`s', async () => {
    const order = orderOnHub();
    // The hub records the part; its answer never arrives.
    hub.on('POST', TENDERS, (call) => {
      order.record(call);
      return DOWN;
    });
    hub.install();
    const [first = 0, second = 0] = shares({ kind: 'EVEN', ways: 2 });
    const { sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, '2 ways');
    tap(sheet, 'Credit');
    expect(await within(sheet).findByText(/this payment may not be recorded yet/)).toBeTruthy();
    // Meanwhile another terminal takes $5.00 of what was left.
    order.elsewhere(500);
    hub.on('POST', TENDERS, order.record);
    tap(sheet, 'Try again');
    // The saved answer says the second share is left; the hub now says $5.00 less.
    await within(sheet).findByText(`Still due ${usd(second - 500)}`);
    expect(within(sheet).queryByText(`Still due ${usd(second)}`)).toBeNull();
    expect(order.state.records).toBe(1);
    expect(hub.callsTo('GET', LIST)).toHaveLength(2);
    tap(sheet, 'Next payment');
    // The plan no longer adds up to the balance: it is not used.
    expect(within(sheet).queryByText(/Part 2 of/)).toBeNull();
    tap(sheet, 'Credit');
    await within(sheet).findByText('Paid by credit card. Recorded.');
    expect(sent().at(-1)).toEqual({
      orderId: ORDER,
      expectedRevision: order.state.revision - 1,
      tender: 'CREDIT',
      amountCents: second - 500,
      dueCents: second - 500,
    });
    expect(first + second).toBe(TOTAL);
  });

  it('after a press sent again nothing is offered until the hub has said what is due', async () => {
    const order = orderOnHub();
    hub.on('POST', TENDERS, DOWN).install();
    const { onClose, sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, '2 ways');
    tap(sheet, 'Credit');
    expect(await within(sheet).findByText(/this payment may not be recorded yet/)).toBeTruthy();
    hub.on('POST', TENDERS, order.record);
    hub.on('GET', LIST, DOWN);
    tap(sheet, 'Try again');
    await within(sheet).findByText('Credit card payment recorded.');
    expect(await within(sheet).findByText(/cannot show what is still due/)).toBeTruthy();
    expect(has(sheet, 'Next payment')).toBe(false);
    expect(has(sheet, 'Done')).toBe(false);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();
    expect(within(sheet).getByText('Credit card payment recorded.')).toBeTruthy();
    hub.on('GET', LIST, order.list);
    tap(sheet, 'Ask again');
    await within(sheet).findByText('Part paid by credit card. Recorded.');
    expect(has(sheet, 'Next payment')).toBe(true);
  });

  it('a part another terminal got in first: nothing recorded, the plan is not used, the hub`s balance and revision are read again', async () => {
    const order = orderOnHub();
    hub.install();
    const { onPaid, sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, '2 ways');
    order.elsewhere(1189);
    tap(sheet, 'Credit');
    expect(
      await within(sheet).findByText(/Not recorded\. The order changed since this screen opened/),
    ).toBeTruthy();
    await waitFor(() => {
      expect(has(sheet, 'Exact $10.00')).toBe(true);
    });
    expect(onPaid).not.toHaveBeenCalled();
    expect(within(sheet).queryByText(/Part 1 of/)).toBeNull();
    expect(hub.callsTo('GET', LIST)).toHaveLength(2);
    tap(sheet, 'Credit');
    await within(sheet).findByText('Paid by credit card. Recorded.');
    expect(sent()[1]).toEqual({
      orderId: ORDER,
      expectedRevision: 4,
      tender: 'CREDIT',
      amountCents: 1000,
      dueCents: 1000,
    });
    expect(keys()[1]).not.toBe(keys()[0]);
  });

  it('refused only because the order`s revision moved (same balance): the split stands, with the new revision', async () => {
    const order = orderOnHub();
    hub.install();
    const [first = 0] = shares({ kind: 'EVEN', ways: 2 });
    const { sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, '2 ways');
    // The kitchen moved the order on: a new revision, the same money.
    order.state.revision += 1;
    tap(sheet, 'Credit');
    expect(await within(sheet).findByText(/Not recorded\./)).toBeTruthy();
    await settled(sheet);
    expect(within(sheet).getByText('Part 1 of 2')).toBeTruthy();
    tap(sheet, 'Credit');
    await within(sheet).findByText('Part paid by credit card. Recorded.');
    expect(sent()[1]).toEqual({
      orderId: ORDER,
      expectedRevision: 4,
      tender: 'CREDIT',
      amountCents: first,
      dueCents: TOTAL,
    });
    expect(order.state.records).toBe(1);
  });

  it('the hub`s remaining balance wins over the plan', async () => {
    const order = orderOnHub();
    hub.install();
    const { sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, '2 ways');
    // The answer to this part says less is left than the plan expected.
    hub.on('POST', TENDERS, (call) => {
      const res = order.record(call);
      order.elsewhere(600);
      return { ...res, body: { ...(res.body as object), remainingCents: order.state.due } };
    });
    tap(sheet, 'Credit');
    await within(sheet).findByText('Part paid by credit card. Recorded.');
    expect(within(sheet).getByText(`Still due ${usd(order.state.due)}`)).toBeTruthy();
    tap(sheet, 'Next payment');
    expect(within(sheet).queryByText(/Part 2 of/)).toBeNull();
    expect(has(sheet, `Exact ${usd(order.state.due)}`)).toBe(true);
  });

  it('Enter after a part goes to the next payment and records nothing; after the last it closes', async () => {
    orderOnHub();
    hub.install();
    const { onClose, sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, '2 ways');
    tap(sheet, 'Credit');
    await within(sheet).findByText('Part paid by credit card. Recorded.');
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onClose).not.toHaveBeenCalled();
    expect(within(sheet).getByText('Part 2 of 2')).toBeTruthy();
    expect(sent()).toHaveLength(1);
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(sent()).toHaveLength(1);
    tap(sheet, 'Credit');
    await within(sheet).findByText('Paid by credit card. Recorded.');
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('leaving in the middle says what is still due', async () => {
    orderOnHub();
    hub.install();
    const { onClose, sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, '2 ways');
    tap(sheet, 'Credit');
    await within(sheet).findByText('Part paid by credit card. Recorded.');
    const [, rest = 0] = shares({ kind: 'EVEN', ways: 2 });
    tap(sheet, `Close, ${usd(rest)} still due`);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('one tap on a part sends one request, and the split cannot change while it is on its way', async () => {
    orderOnHub();
    hub.install();
    const { sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, '2 ways');
    const credit = within(sheet).getByRole('button', { name: 'Credit' });
    fireEvent.click(credit);
    fireEvent.click(credit);
    expect(disabled(sheet, 'Change split')).toBe(true);
    await within(sheet).findByText('Part paid by credit card. Recorded.');
    expect(sent()).toHaveLength(1);
  });

  it('a split can be changed or dropped before a part is recorded', async () => {
    orderOnHub();
    hub.install();
    const { sheet } = await opened();
    tap(sheet, 'Split');
    tap(sheet, '4 ways');
    expect(within(sheet).getByText('Part 1 of 4')).toBeTruthy();
    tap(sheet, 'Change split');
    tap(sheet, 'No split');
    expect(within(sheet).queryByText(/Part 1 of/)).toBeNull();
    expect(has(sheet, `Exact ${usd(TOTAL)}`)).toBe(true);
    expect(sent()).toHaveLength(0);
  });

  it('by item: each guest pays their lines` part of the hub`s balance', async () => {
    orderOnHub();
    hub.install();
    const lines = [
      { lineId: 'l1', label: 'Large Pepperoni', cents: 1500 },
      { lineId: 'l2', label: '2 × Soda', cents: 400 },
      { lineId: 'l3', label: 'Wings', cents: 100 },
    ];
    const { sheet } = await opened({ lines });
    tap(sheet, 'Split');
    tap(sheet, 'By item');
    // Everything starts with guest 1, so guest 2 has nothing yet.
    expect(disabled(sheet, 'Use this split')).toBe(true);
    expect(within(sheet).getByText(/Every guest needs at least one item/)).toBeTruthy();
    tap(sheet, 'Guest 2 pays 2 × Soda');
    tap(sheet, 'Guest 2 pays Wings');
    const [first = 0, second = 0] = shares({ kind: 'ITEMS', groups: [cents(1500), cents(500)] });
    tap(sheet, 'Use this split');
    expect(within(sheet).getByText('Part 1 of 2')).toBeTruthy();
    tap(sheet, 'Credit');
    await within(sheet).findByText('Part paid by credit card. Recorded.');
    expect(sent()[0]).toMatchObject({ amountCents: first, dueCents: TOTAL });
    tap(sheet, 'Next payment');
    expect(has(sheet, `Exact ${usd(second)}`)).toBe(true);
    expect(first + second).toBe(TOTAL);
  });

  it('by item is offered only while the lines add up to the balance: not once part is paid, not when the hub`s balance is another total', async () => {
    const lines = [
      { lineId: 'l1', label: 'Large Pepperoni', cents: 1500 },
      { lineId: 'l2', label: 'Wings', cents: 500 },
    ];
    const order = orderOnHub();
    order.elsewhere(1000);
    hub.install();
    const paid = await opened({ lines });
    tap(paid.sheet, 'Split');
    expect(has(paid.sheet, '2 ways')).toBe(true);
    expect(has(paid.sheet, 'By item')).toBe(false);
    cleanup();
    // Nothing paid, but the order was changed elsewhere: the hub's balance is not this total.
    orderOnHub(TOTAL + 300);
    const changed = await opened({ lines });
    tap(changed.sheet, 'Split');
    expect(has(changed.sheet, '2 ways')).toBe(true);
    expect(has(changed.sheet, 'By item')).toBe(false);
  });

  it('a delivery takes a credit part at the counter; the driver collects the rest', async () => {
    orderOnHub();
    hub.install();
    const { sheet } = await opened({ delivery: true });
    tap(sheet, 'Split');
    tap(sheet, 'An amount');
    type(sheet, '1000');
    tap(sheet, 'Use this amount');
    expect(has(sheet, /^Exact/)).toBe(false);
    tap(sheet, 'Credit');
    await within(sheet).findByText('Part paid by credit card. Recorded.');
    expect(sent()[0]).toMatchObject({ tender: 'CREDIT', amountCents: 1000, dueCents: TOTAL });
  });

  it('no split while the order has changes the hub has not seen, or when one cent is due', async () => {
    orderOnHub();
    hub.install();
    const { sheet } = await opened({
      blocked: 'This order has changes still waiting for the hub.',
    });
    expect(disabled(sheet, 'Split')).toBe(true);
    cleanup();
    orderOnHub(1);
    const one = await opened({ dueCents: 1 });
    expect(disabled(one.sheet, 'Split')).toBe(true);
    expect(disabled(one.sheet, 'Exact $0.01')).toBe(false);
  });
});
