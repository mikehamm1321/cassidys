import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ToastProvider } from '@cassidys/ui';
import { recordCustomerCredit } from '../src/api';
import type { TakenPayment } from '../src/outbox/types';
import { PaySheet, type PaySheetProps } from '../src/order/PaySheet';
import { DOWN, envelope, FakeHub, type FakeResponse, type RecordedCall } from './fake-hub';

/**
 * ADR-0019 (owner, 2026-11-24): "Full payment": the credit on a customer's file pays for an
 * order, a third way beside Cash and Credit, with a manager's PIN every time. On the pay
 * sheet: shown only when it can be used; the amount (the smaller of the file and what is
 * due, or less); the PIN for exactly that; then the rest by Cash or Credit as after a split.
 */
const ORDER = '019a4b2c-0000-7000-8000-0000000000aa';
const CUSTOMER = '019a4b2c-0000-7000-8000-000000000101';
const PAYMENT = '019a4b2c-0000-7000-8000-0000000000cc';
const OVERRIDE_ID = '019a4b2c-0000-7000-8000-00000000f001';
const CHALLENGE = 'c'.repeat(64);
const LIST = `/v1/orders/${ORDER}/tenders`;
const CREDITS = `/v1/customers/${CUSTOMER}/credits`;
const PAY_CREDIT = '/v1/tenders/customer-credit';
const TENDERS = '/v1/tenders';
const OVERRIDE = '/v1/auth/override';
const DANA = { customerId: CUSTOMER, name: 'Dana R.' };

/**
 * A hub that keeps what it should: the order's balance and revision, the file's credit, and
 * the answer to every idempotency key (a key that comes back with another body is refused,
 * THE KEY RULE). A payment by credit without an approval is answered with the PIN request.
 */
class CreditHub {
  due = 2189;
  revision = 3;
  file = 1200;
  /** Answers by key, and the body each key was first sent with. */
  readonly keys = new Map<string, { body: string; answer: FakeResponse }>();
  /** Set to answer the next payment by credit with this instead (once). */
  next: FakeResponse | undefined;
  /** The approved request is recorded but its answer is lost, once. */
  loseNextAnswer = false;
  readonly fake = new FakeHub();

  constructor() {
    this.fake
      .on('GET', LIST, () => ({
        status: 200,
        body: { payments: [], dueCents: this.due, orderRevision: this.revision },
      }))
      .on('GET', CREDITS, () => ({
        status: 200,
        body: { customerId: CUSTOMER, balanceCents: this.file, entries: [], maxGrantCents: 10_000 },
      }))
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
      .on('POST', PAY_CREDIT, (call) => this.payByCredit(call))
      .on('POST', TENDERS, (call) => this.payOther(call));
  }

  private remember(call: RecordedCall, answer: () => FakeResponse): FakeResponse {
    const key = call.headers['idempotency-key'] ?? '';
    const body = JSON.stringify(call.body);
    const before = this.keys.get(key);
    if (before !== undefined)
      return before.body === body
        ? before.answer
        : envelope(409, 'TENDER_KEY_REUSED', 'This key was used for another request');
    const result = answer();
    this.keys.set(key, { body, answer: result });
    return result;
  }

  private payByCredit(call: RecordedCall): FakeResponse {
    return this.remember(call, () => {
      if (this.next !== undefined) {
        const once = this.next;
        this.next = undefined;
        return once;
      }
      const body = call.body as {
        expectedRevision: number;
        amountCents: number;
        dueCents: number;
        overrideId?: string;
      };
      if (body.expectedRevision !== this.revision || body.dueCents !== this.due)
        return envelope(409, 'TENDER_CONFLICT', 'The order changed');
      if (body.amountCents > this.file)
        return envelope(409, 'CUSTOMER_CREDIT_SHORT', 'Not enough credit', {
          details: { balanceCents: this.file },
        });
      if (body.overrideId === undefined)
        return envelope(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
          details: { permission: 'CUSTOMER_CREDIT', overridable: true, challenge: CHALLENGE },
        });
      if (body.overrideId !== OVERRIDE_ID)
        return envelope(403, 'TENDER_APPROVAL_SPENT', 'The approval was used or expired');
      this.due -= body.amountCents;
      this.file -= body.amountCents;
      this.revision += 1;
      return {
        status: 201,
        body: {
          paymentId: PAYMENT,
          orderId: ORDER,
          orderRevision: this.revision,
          amountCents: body.amountCents,
          remainingCents: this.due,
          balanceCents: this.file,
        },
      };
    });
  }

  private payOther(call: RecordedCall): FakeResponse {
    return this.remember(call, () => {
      const body = call.body as {
        tender: 'CASH' | 'CREDIT';
        expectedRevision: number;
        amountCents: number;
        dueCents: number;
        tenderedCents?: number;
      };
      if (body.expectedRevision !== this.revision || body.dueCents !== this.due)
        return envelope(409, 'TENDER_CONFLICT', 'The order changed');
      this.due -= body.amountCents;
      this.revision += 1;
      return {
        status: 201,
        body: {
          paymentId: '019a4b2c-0000-7000-8000-0000000000cd',
          orderId: ORDER,
          orderRevision: this.revision,
          tender: body.tender,
          amountCents: body.amountCents,
          changeCents: body.tender === 'CASH' ? (body.tenderedCents ?? 0) - body.amountCents : 0,
          remainingCents: this.due,
        },
      };
    });
  }

  install(): this {
    this.fake.install();
    // The approved request's answer can be lost after it was recorded (a Wi-Fi drop).
    const hubFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const answer = await hubFetch(input, init);
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (this.loseNextAnswer && url.endsWith(PAY_CREDIT) && answer.status === 201) {
          this.loseNextAnswer = false;
          throw new TypeError('Failed to fetch');
        }
        return answer;
      }),
    );
    return this;
  }

  creditCalls(): RecordedCall[] {
    return this.fake.callsTo('POST', PAY_CREDIT);
  }
}

let hub: CreditHub;
beforeEach(() => {
  hub = new CreditHub();
  localStorage.setItem('cassidys.pos.deviceToken', 'dev-device');
  sessionStorage.setItem('cassidys.pos.staffToken', 'dev-staff');
});
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

async function renderSheet(props: Partial<PaySheetProps> = {}) {
  const onPaid = vi.fn();
  const onClose = vi.fn();
  render(
    <ToastProvider>
      <PaySheet
        orderId={ORDER}
        displayNumber={12}
        dueCents={2189}
        delivery={false}
        customer={DANA}
        onPaid={onPaid}
        onClose={onClose}
        {...props}
      />
    </ToastProvider>,
  );
  const sheet = screen.getByRole('dialog', { name: 'Payment · order #12' });
  await waitFor(() => {
    expect(within(sheet).queryByText(/Asking the hub what is still due/)).toBeNull();
  });
  return { onPaid, onClose, sheet };
}
const names = (root: HTMLElement) =>
  within(root)
    .getAllByRole('button')
    .map((b) => b.textContent);
const creditChoice = (sheet: HTMLElement) =>
  within(sheet).findByRole<HTMLButtonElement>('button', { name: 'Customer credit' });
const pad = (sheet: HTMLElement) =>
  within(sheet).getByRole('group', { name: 'Credit amount keys' });
function typeCredit(sheet: HTMLElement, digits: string) {
  const keys = pad(sheet);
  fireEvent.click(within(keys).getByRole('button', { name: 'Clear' }));
  for (const d of digits) fireEvent.click(within(keys).getByRole('button', { name: d }));
}
const useButton = (sheet: HTMLElement) =>
  within(sheet).getByRole<HTMLButtonElement>('button', { name: /^Use / });
async function approve(pin = '2468') {
  const approval = await screen.findByRole('dialog', { name: 'Manager approval needed' });
  const keys = await within(approval).findByRole('group', { name: 'Manager PIN' });
  for (const d of pin) fireEvent.click(within(keys).getByRole('button', { name: d }));
  fireEvent.click(within(approval).getByRole('button', { name: 'Approve' }));
  return approval;
}

describe('the API client for a payment by credit', () => {
  it('sends the body and the key it is given, and reads the answer against the contract', async () => {
    hub.install();
    hub.next = {
      status: 201,
      body: {
        paymentId: PAYMENT,
        orderId: ORDER,
        orderRevision: 4,
        amountCents: 1200,
        remainingCents: 989,
        balanceCents: 0,
      },
    };
    const saved = await recordCustomerCredit(
      { orderId: ORDER, expectedRevision: 3, amountCents: 1200, dueCents: 2189 },
      'key-1',
    );
    expect(saved).toEqual({
      paymentId: PAYMENT,
      orderId: ORDER,
      orderRevision: 4,
      amountCents: 1200,
      remainingCents: 989,
      balanceCents: 0,
    });
    const [call] = hub.creditCalls();
    expect(call?.headers['idempotency-key']).toBe('key-1');
    expect(call?.body).toEqual({
      orderId: ORDER,
      expectedRevision: 3,
      amountCents: 1200,
      dueCents: 2189,
    });
  });

  it('never sends a float, an amount above the balance due, or a request without dueCents', async () => {
    hub.install();
    const bad = [
      { orderId: ORDER, expectedRevision: 3, amountCents: 12.5, dueCents: 2189 },
      { orderId: ORDER, expectedRevision: 3, amountCents: 2190, dueCents: 2189 },
      { orderId: ORDER, expectedRevision: 3, amountCents: 1200 },
    ];
    for (const body of bad)
      await expect(
        recordCustomerCredit(body as Parameters<typeof recordCustomerCredit>[0], 'k'),
      ).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(hub.creditCalls()).toHaveLength(0);
  });
});

describe('"Customer credit" on the pay sheet: when it is offered', () => {
  const EXISTING = [
    '✕Close',
    'Exact $21.89',
    '$22.00',
    '$25.00',
    '$30.00',
    '$40.00',
    'Other amount',
    'Credit',
    'Split',
    'Close',
  ];

  it('with credit on the file: one more choice beside Cash and Credit, saying what is there', async () => {
    hub.install();
    const { sheet } = await renderSheet();
    const choice = await creditChoice(sheet);
    expect(within(sheet).getByRole('group', { name: 'Customer credit' })).toBeTruthy();
    expect(within(sheet).getByText('$12.00 on file')).toBeTruthy();
    expect(choice.getAttribute('aria-describedby')).toBeTruthy();
    expect(
      document.getElementById(choice.getAttribute('aria-describedby') ?? '')?.textContent,
    ).toBe('$12.00 on file');
    // Nothing existing moved: the new choice sits after Credit, before Split.
    expect(names(sheet)).toEqual([
      ...EXISTING.slice(0, 8),
      'Customer credit',
      ...EXISTING.slice(8),
    ]);
  });

  it('no customer from the file: not offered and nothing read', async () => {
    hub.install();
    const { sheet } = await renderSheet({ customer: undefined });
    expect(names(sheet)).toEqual(EXISTING);
    expect(hub.fake.callsTo('GET', CREDITS)).toHaveLength(0);
  });

  it('no credit on the file: not offered', async () => {
    hub.file = 0;
    hub.install();
    const { sheet } = await renderSheet();
    await waitFor(() => {
      expect(hub.fake.callsTo('GET', CREDITS)).toHaveLength(1);
    });
    expect(names(sheet)).toEqual(EXISTING);
  });

  it('the read of the file fails: not offered, Cash and Credit as always', async () => {
    hub.install();
    hub.fake.on('GET', CREDITS, DOWN);
    const { sheet } = await renderSheet();
    await waitFor(() => {
      expect(hub.fake.callsTo('GET', CREDITS)).toHaveLength(1);
    });
    expect(names(sheet)).toEqual(EXISTING);
  });

  it('the hub away (it did not say what is due): not offered', async () => {
    hub.install();
    hub.fake.on('GET', LIST, DOWN);
    const { sheet } = await renderSheet();
    expect(await within(sheet).findByText(/cannot show what is still due/)).toBeTruthy();
    expect(within(sheet).queryByRole('button', { name: 'Customer credit' })).toBeNull();
  });

  it('changes still queued: not offered, not read, and no "taken" reminder for it', async () => {
    hub.install();
    const { sheet } = await renderSheet({
      blocked: 'This order has changes still waiting for the hub.',
      onTaken: vi.fn(),
    });
    expect(hub.fake.callsTo('GET', CREDITS)).toHaveLength(0);
    expect(within(sheet).queryByRole('button', { name: 'Customer credit' })).toBeNull();
    const taken = within(sheet).getByRole('group', { name: 'Payment taken now' });
    expect(names(taken)).toEqual(['Cash taken', 'Credit taken']);
    // The reminders a terminal keeps are Cash and Credit only: credit is never noted for later.
    expectTypeOf<TakenPayment['method']>().toEqualTypeOf<'CASH' | 'CREDIT'>();
    expectTypeOf<Parameters<NonNullable<PaySheetProps['onTaken']>>[0]>().toEqualTypeOf<
      'CASH' | 'CREDIT'
    >();
  });
});

describe('the amount of credit to use', () => {
  it.each([
    ['smaller than what is due', 1200, 2189, '$12.00'],
    ['equal to what is due', 2189, 2189, '$21.89'],
    ['larger than what is due', 5000, 2189, '$21.89'],
  ])('defaults to the smaller of the file and what is due: %s', async (_case, file, due, shown) => {
    hub.file = file;
    hub.due = due;
    hub.install();
    const { sheet } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    expect(within(sheet).getByRole('status', { name: 'Customer credit to use' }).textContent).toBe(
      shown,
    );
    expect(useButton(sheet).textContent).toBe(`Use ${shown}`);
    expect(useButton(sheet).disabled).toBe(false);
  });

  it('can be lowered on the pad, in whole cents', async () => {
    hub.install();
    const { sheet } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    typeCredit(sheet, '500');
    expect(useButton(sheet).textContent).toBe('Use $5.00');
    fireEvent.click(useButton(sheet));
    await screen.findByRole('dialog', { name: 'Manager approval needed' });
    expect(hub.creditCalls()[0]?.body).toEqual({
      orderId: ORDER,
      expectedRevision: 3,
      amountCents: 500,
      dueCents: 2189,
    });
  });

  it('never above the file: said plainly, and nothing can be sent', async () => {
    hub.install();
    const { sheet } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    typeCredit(sheet, '1500');
    expect(useButton(sheet).disabled).toBe(true);
    const hint = within(sheet).getByRole('alert');
    expect(hint.textContent).toBe(
      'Dana R. has $12.00 credit on file: no more than that can be used.',
    );
    expect(useButton(sheet).getAttribute('aria-describedby')).toBe(hint.id);
    fireEvent.click(useButton(sheet));
    expect(hub.creditCalls()).toHaveLength(0);
  });

  it('never above what is due', async () => {
    hub.file = 5000;
    hub.install();
    const { sheet } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    typeCredit(sheet, '2500');
    expect(useButton(sheet).disabled).toBe(true);
    expect(within(sheet).getByRole('alert').textContent).toBe('No more than what is due, $21.89.');
    fireEvent.click(useButton(sheet));
    expect(hub.creditCalls()).toHaveLength(0);
  });

  it('Back closes the pad, sends nothing, and gives the focus back to the choice', async () => {
    hub.install();
    const { sheet } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Back' }));
    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe('Customer credit');
    });
    expect(hub.creditCalls()).toHaveLength(0);
  });
});

describe('the manager’s PIN, and THE KEY RULE', () => {
  it('asks the hub, shows the manager the amount and the order, then sends a NEW request with a NEW key', async () => {
    hub.install();
    const { sheet, onPaid } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    fireEvent.click(useButton(sheet));
    const approval = await screen.findByRole('dialog', { name: 'Manager approval needed' });
    expect(
      within(approval).getByText(/A manager's PIN is needed to approve customer credit/),
    ).toBeTruthy();
    expect(within(approval).getByText("$12.00 of Dana R.'s credit on order #12")).toBeTruthy();
    // Until the hub answers, nothing else on the sheet can be pressed.
    expect(useButton(sheet).disabled).toBe(true);
    await approve();
    expect(
      await within(sheet).findByText('Part paid with customer credit. Recorded.'),
    ).toBeTruthy();
    const [first, approved] = hub.creditCalls();
    expect(hub.creditCalls()).toHaveLength(2);
    expect(first?.body).toEqual({
      orderId: ORDER,
      expectedRevision: 3,
      amountCents: 1200,
      dueCents: 2189,
    });
    expect(approved?.body).toEqual({ ...(first?.body as object), overrideId: OVERRIDE_ID });
    expect(approved?.headers['idempotency-key']).toBeTruthy();
    expect(approved?.headers['idempotency-key']).not.toBe(first?.headers['idempotency-key']);
    // The approval's recorded reason: the amount and the order, never the customer's name.
    const [override] = hub.fake.callsTo('POST', OVERRIDE);
    expect(override?.body).toEqual({
      pin: '2468',
      permission: 'CUSTOMER_CREDIT',
      reason: '$12.00 customer credit on order #12',
      challenge: CHALLENGE,
    });
    expect(JSON.stringify(override?.body)).not.toContain('Dana');
    expect(onPaid).toHaveBeenCalledTimes(1);
    expect(onPaid.mock.calls[0]?.[0]).toMatchObject({ tender: 'CUSTOMER_CREDIT', balanceCents: 0 });
  });

  it('closing the PIN sheet writes nothing and keeps the amount to change', async () => {
    hub.install();
    const { sheet } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    typeCredit(sheet, '700');
    fireEvent.click(useButton(sheet));
    const approval = await screen.findByRole('dialog', { name: 'Manager approval needed' });
    fireEvent.click(within(approval).getByRole('button', { name: /Close/ }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Manager approval needed' })).toBeNull();
    });
    expect(useButton(sheet).textContent).toBe('Use $7.00');
    expect(useButton(sheet).disabled).toBe(false);
    expect(hub.creditCalls()).toHaveLength(1);
    expect(hub.file).toBe(1200);
  });

  it('a lost reply: Try again sends THAT request with THAT key, and it is recorded once', async () => {
    hub.install();
    hub.loseNextAnswer = true;
    const { sheet, onPaid } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    fireEvent.click(useButton(sheet));
    await approve();
    expect(await within(sheet).findByText(/The hub did not answer/)).toBeTruthy();
    // Nothing else can be pressed: only the same request again, or close and check. ("Use" is
    // in the sheet's bar, which now holds only those two.)
    expect(within(sheet).queryByRole('button', { name: /^Use / })).toBeNull();
    expect(within(sheet).queryByRole('button', { name: 'Credit' })).toBeNull();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Try again' }));
    expect(
      await within(sheet).findByText('Part paid with customer credit. Recorded.'),
    ).toBeTruthy();
    const [, approved, again] = hub.creditCalls();
    expect(hub.creditCalls()).toHaveLength(3);
    expect(again?.headers['idempotency-key']).toBe(approved?.headers['idempotency-key']);
    expect(again?.body).toEqual(approved?.body);
    expect(hub.file).toBe(0);
    expect(hub.due).toBe(989);
    expect(onPaid).toHaveBeenCalledTimes(1);
    // A replayed answer may be older than the order: the sheet asks the hub again.
    await waitFor(() => {
      expect(hub.fake.callsTo('GET', LIST).length).toBeGreaterThanOrEqual(2);
    });
  });

  it('an approval that ran out: the PIN again, then once more a NEW key', async () => {
    hub.install();
    const { sheet } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    fireEvent.click(useButton(sheet));
    await screen.findByRole('dialog', { name: 'Manager approval needed' });
    // The first approved request finds the approval spent (90 seconds passed, say).
    hub.next = envelope(403, 'TENDER_APPROVAL_SPENT', 'The approval was used or expired');
    await approve();
    const again = await screen.findByRole('dialog', { name: 'Manager approval needed' });
    expect(
      within(again).getByText(
        "Not recorded: the manager's approval ran out before it was used. A manager's PIN is needed again.",
      ),
    ).toBeTruthy();
    expect(hub.file).toBe(1200);
    await approve();
    expect(
      await within(sheet).findByText('Part paid with customer credit. Recorded.'),
    ).toBeTruthy();
    const calls = hub.creditCalls();
    expect(calls).toHaveLength(3);
    const keys = calls.map((c) => c.headers['idempotency-key']);
    expect(new Set(keys).size).toBe(3);
    expect(calls[2]?.body).toEqual(calls[1]?.body);
  });
});

describe('after a payment by credit', () => {
  it('the rest by Credit: the hub’s new balance and revision, and the credit choice gone with the file empty', async () => {
    hub.install();
    const { sheet, onPaid } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    fireEvent.click(useButton(sheet));
    await approve();
    expect(await within(sheet).findByText('Still due $9.89')).toBeTruthy();
    expect(within(sheet).getByText("Credit left on Dana R.'s file: $0.00.")).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: /Next payment/ }));
    expect(within(sheet).queryByRole('button', { name: 'Customer credit' })).toBeNull();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Credit' }));
    expect(await within(sheet).findByText('Paid by credit card. Recorded.')).toBeTruthy();
    expect(hub.fake.callsTo('POST', TENDERS)[0]?.body).toEqual({
      orderId: ORDER,
      expectedRevision: 4,
      tender: 'CREDIT',
      amountCents: 989,
      dueCents: 989,
    });
    expect(onPaid).toHaveBeenCalledTimes(2);
  });

  it('the rest by Cash, with what is left on the file still offered', async () => {
    hub.file = 3000;
    hub.install();
    const { sheet } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    typeCredit(sheet, '1000');
    fireEvent.click(useButton(sheet));
    await approve();
    expect(await within(sheet).findByText('Still due $11.89')).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: /Next payment/ }));
    // The file still holds $20.00, by the hub's own answer.
    expect(within(sheet).getByText('$20.00 on file')).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Exact $11.89' }));
    expect(await within(sheet).findByText('Paid in cash. Recorded.')).toBeTruthy();
    expect(hub.fake.callsTo('POST', TENDERS)[0]?.body).toEqual({
      orderId: ORDER,
      expectedRevision: 4,
      tender: 'CASH',
      amountCents: 1189,
      tenderedCents: 1189,
      dueCents: 1189,
    });
  });

  it('credit covering everything: paid in full, Done closes it', async () => {
    hub.file = 5000;
    hub.install();
    const { sheet, onClose } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    fireEvent.click(useButton(sheet));
    await approve();
    expect(await within(sheet).findByText('Paid with customer credit. Recorded.')).toBeTruthy();
    expect(within(sheet).getByText('The order is paid in full.')).toBeTruthy();
    expect(within(sheet).queryByRole('button', { name: 'Customer credit' })).toBeNull();
    fireEvent.click(within(sheet).getByRole('button', { name: /^Done/ }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(hub.creditCalls()[1]?.body).toMatchObject({ amountCents: 2189, dueCents: 2189 });
  });
});

describe('the hub’s refusals, in plain words', () => {
  async function refusedWith(answer: FakeResponse) {
    hub.install();
    hub.next = answer;
    const { sheet } = await renderSheet();
    fireEvent.click(await creditChoice(sheet));
    fireEvent.click(useButton(sheet));
    return sheet;
  }

  it('not enough credit: what is left, and the file read again', async () => {
    const sheet = await refusedWith(
      envelope(409, 'CUSTOMER_CREDIT_SHORT', 'Not enough credit', {
        details: { balanceCents: 500 },
      }),
    );
    expect(
      await within(sheet).findByText('Not recorded. Dana R. has $5.00 credit left.'),
    ).toBeTruthy();
    await waitFor(() => {
      expect(hub.fake.callsTo('GET', CREDITS)).toHaveLength(2);
    });
    expect(screen.queryByRole('dialog', { name: 'Manager approval needed' })).toBeNull();
  });

  it('another customer’s credit on this order', async () => {
    const sheet = await refusedWith(envelope(409, 'CUSTOMER_CREDIT_IN_USE', 'Another customer'));
    expect(
      await within(sheet).findByText(
        "This order used another customer's credit before. Pay the rest by Cash or Credit.",
      ),
    ).toBeTruthy();
  });

  it('no customer from the file on the order', async () => {
    const sheet = await refusedWith(envelope(422, 'CUSTOMER_CREDIT_NEEDS_CUSTOMER', 'No customer'));
    expect(
      await within(sheet).findByText(
        'Not recorded: customer credit needs a customer from the file on the order. Pay by Cash or Credit.',
      ),
    ).toBeTruthy();
  });

  it.each([
    ['TENDER_CONFLICT', /The order changed since this screen opened/],
    ['TENDER_AMOUNT_MISMATCH', /The order changed since this screen opened/],
    ['TENDER_ORDER_UNAVAILABLE', /This order is already paid or closed/],
    ['TENDER_CARD_PAYMENT_OPEN', /A card payment is open/],
  ])('%s, as the pay sheet already words it', async (code, words) => {
    const sheet = await refusedWith(envelope(409, code, 'A card payment is open on this order'));
    expect(await within(sheet).findByText(words)).toBeTruthy();
    // A refusal is "nothing recorded": a new choice from the hub's balance, no Try again.
    expect(within(sheet).queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});
