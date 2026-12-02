import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { Customer, CustomerCreditEntry, CustomerCredits } from '@cassidys/contracts';
import { ApiError } from '../src/api';
import {
  getCustomerCredits,
  grantCustomerCredit,
  removeCustomerCredit,
} from '../src/api/customer-credits';
import { describeCreditError, describeError } from '../src/api/errors';
import {
  CustomerCredits as CreditSection,
  creditEntryWords,
} from '../src/customers/CustomerCredits';
import { CustomerSheet } from '../src/customers/CustomerSheet';
import { getCustomer } from '../src/api/customers';
import { DOWN, envelope, FakeHub, type RecordedCall } from './fake-hub';

/**
 * ADR-0019 (owner, 2026-11-24): "Manager password approves credit, selects dollar amount".
 * The customer's file shows the credit and its history; Add credit and Remove credit take the
 * amount and the reason first, then a manager's PIN for exactly that, every time.
 */
vi.mock('../src/api/customers', () => ({
  getCustomer: vi.fn(),
  saveCustomer: vi.fn(),
  searchCustomers: vi.fn(),
  suggestAddresses: vi.fn().mockResolvedValue({ status: 'NOT_CONFIGURED' }),
}));

const CUSTOMER = '019a4b2c-0000-7000-8000-000000000101';
const ORDER = '019a4b2c-0000-7000-8000-00000000a001';
const STAFF = { id: '019a4b2c-0000-7000-8000-00000000e001', displayName: 'Cashier (dev)' };
const RILEY = { id: '019a4b2c-0000-7000-8000-00000000e002', displayName: 'Riley' };
const OVERRIDE_ID = '019a4b2c-0000-7000-8000-00000000f001';
const CHALLENGE = 'c'.repeat(64);
const CREDITS = `/v1/customers/${CUSTOMER}/credits`;
const REMOVE = `${CREDITS}/remove`;
const OVERRIDE = '/v1/auth/override';

let n = 0;
function entry(over: Partial<CustomerCreditEntry> = {}): CustomerCreditEntry {
  n += 1;
  return {
    id: `019a4b2c-0000-7000-8000-${String(n).padStart(12, '0')}`,
    kind: 'GRANT',
    cents: 1200,
    orderId: null,
    orderNumber: null,
    reason: 'Burnt pizza',
    enteredBy: STAFF,
    approvedBy: RILEY,
    createdAt: '2026-11-24T19:00:00.000Z',
    ...over,
  };
}
function read(balanceCents: number, entries: CustomerCreditEntry[] = [], maxGrantCents = 10_000) {
  return { customerId: CUSTOMER, balanceCents, entries, maxGrantCents } satisfies CustomerCredits;
}

/** The hub's 403 asking for the PIN; a grant says whether it is above the usual limit. */
const needsManager = (limit?: { overLimit: boolean; maxGrantCents: number }) =>
  envelope(403, 'PERMISSION_DENIED', 'A manager needs to approve this', {
    details: {
      permission: 'CUSTOMER_CREDIT',
      overridable: true,
      challenge: CHALLENGE,
      ...(limit ?? {}),
    },
  });
const approved = (call: RecordedCall) =>
  (call.body as { pin: string }).pin === '2468'
    ? {
        status: 201,
        body: {
          overrideId: OVERRIDE_ID,
          approvedBy: { ...RILEY, roleId: 'MANAGER' },
          permission: 'CUSTOMER_CREDIT',
          expiresAt: '2026-11-24T19:01:30.000Z',
        },
      }
    : envelope(401, 'PIN_INVALID', 'Wrong PIN');

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  vi.mocked(getCustomer).mockReset();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('the credits API client', () => {
  it('reads the balance, the entries and the limit, checked against the contract', async () => {
    hub.on('GET', CREDITS, { status: 200, body: read(1200, [entry()]) }).install();
    const credits = await getCustomerCredits(CUSTOMER);
    expect(credits.balanceCents).toBe(1200);
    expect(credits.entries).toHaveLength(1);
    hub.on('GET', CREDITS, { status: 200, body: { ...read(1200), balanceCents: 12.5 } });
    await expect(getCustomerCredits(CUSTOMER)).rejects.toThrow();
  });

  it('sends a grant and a removal with the key it is given, and refuses a float before sending', async () => {
    hub
      .on('POST', CREDITS, { status: 201, body: { entryId: OVERRIDE_ID, balanceCents: 2400 } })
      .on('POST', REMOVE, { status: 201, body: { entryId: OVERRIDE_ID, balanceCents: 700 } })
      .install();
    expect(
      await grantCustomerCredit(CUSTOMER, { cents: 1200, reason: 'Late order' }, 'key-1'),
    ).toEqual({ entryId: OVERRIDE_ID, balanceCents: 2400 });
    await removeCustomerCredit(
      CUSTOMER,
      { cents: 500, reason: 'Given twice', overrideId: OVERRIDE_ID },
      'key-2',
    );
    const [grant] = hub.callsTo('POST', CREDITS);
    const [removal] = hub.callsTo('POST', REMOVE);
    expect(grant?.body).toEqual({ cents: 1200, reason: 'Late order' });
    expect(grant?.headers['idempotency-key']).toBe('key-1');
    expect(removal?.body).toEqual({ cents: 500, reason: 'Given twice', overrideId: OVERRIDE_ID });
    expect(removal?.headers['idempotency-key']).toBe('key-2');
    await expect(
      grantCustomerCredit(CUSTOMER, { cents: 1.1 * 100, reason: 'Late order' }, 'key-3'),
    ).rejects.toThrow();
    expect(hub.callsTo('POST', CREDITS)).toHaveLength(1);
  });

  it('words the hub’s credit refusals plainly', () => {
    const over = new ApiError(422, 'CUSTOMER_CREDIT_OVER_LIMIT', 'x', { maxGrantCents: 10_000 });
    const short = new ApiError(409, 'CUSTOMER_CREDIT_SHORT', 'x', { balanceCents: 500 });
    expect(describeError(over)).toBe('One credit can be at most $100.00. Enter a smaller amount.');
    expect(describeCreditError(short, 'Dana R.')).toBe('Dana R. has $5.00 credit left.');
    expect(describeError(short)).toBe('The customer has $5.00 credit left.');
    expect(describeCreditError(new ApiError(409, 'ORDER_REVISION_CONFLICT', 'x'))).toBeUndefined();
  });
});

describe('the history in words', () => {
  it('says what happened to each entry', () => {
    expect(creditEntryWords(entry())).toBe('Credit given');
    expect(creditEntryWords(entry({ kind: 'GRANT', orderId: ORDER, orderNumber: 1042 }))).toBe(
      'Credit given for order #1042',
    );
    expect(creditEntryWords(entry({ kind: 'USE', orderId: ORDER, orderNumber: 1042 }))).toBe(
      'Used on order #1042',
    );
    expect(creditEntryWords(entry({ kind: 'RETURN', orderId: ORDER, orderNumber: 1042 }))).toBe(
      'Returned from order #1042',
    );
    expect(creditEntryWords(entry({ kind: 'REMOVE', cents: -500 }))).toBe('Credit removed');
  });
});

const section = (canEdit = true, onChanged = vi.fn()) => {
  render(
    <CreditSection
      customerId={CUSTOMER}
      customerName="Dana R."
      canEdit={canEdit}
      onChanged={onChanged}
    />,
  );
  return { onChanged, region: () => within(screen.getByRole('region', { name: 'Credit' })) };
};

describe('the Credit section of the file', () => {
  it('says it is loading, then the balance', async () => {
    hub.on('GET', CREDITS, { status: 200, body: read(1200, [entry()]) }).install();
    const { region } = section();
    expect(region().getByText('Loading credit…')).toBeTruthy();
    expect((await region().findByText('$12.00')).closest('p')?.textContent).toBe(
      'Credit on file: $12.00',
    );
  });

  it('shows $0.00 when there is none, with Remove credit off', async () => {
    hub.on('GET', CREDITS, { status: 200, body: read(0) }).install();
    const { region } = section();
    expect(await region().findByText('$0.00')).toBeTruthy();
    expect(region().getByText('No credit given yet.')).toBeTruthy();
    expect(region().getByRole('button', { name: 'Add credit' }).hasAttribute('disabled')).toBe(
      false,
    );
    expect(region().getByRole('button', { name: 'Remove credit' }).hasAttribute('disabled')).toBe(
      true,
    );
  });

  it('says plainly when the hub does not answer, and tries again', async () => {
    hub.on('GET', CREDITS, DOWN).install();
    const { region } = section();
    expect(await region().findByText('Could not load credit')).toBeTruthy();
    expect(region().queryByRole('button', { name: 'Add credit' })).toBeNull();
    hub.on('GET', CREDITS, { status: 200, body: read(700) });
    fireEvent.click(region().getByRole('button', { name: 'Try again' }));
    expect(await region().findByText('$7.00')).toBeTruthy();
  });

  it('lists the history newest first with the amount, the reason and who approved; Show all for more', async () => {
    const entries = [
      entry({
        kind: 'USE',
        cents: -500,
        orderId: ORDER,
        orderNumber: 1042,
        reason: null,
        enteredBy: null,
        approvedBy: null,
      }),
      ...Array.from({ length: 6 }, () => entry()),
    ];
    hub.on('GET', CREDITS, { status: 200, body: read(6700, entries) }).install();
    const { region } = section();
    const list = await region().findByRole('list', { name: 'Credit history' });
    const rows = within(list).getAllByRole('listitem');
    expect(rows).toHaveLength(5);
    expect(rows[0]?.textContent).toContain('Used on order #1042');
    expect(rows[0]?.textContent).toContain('-$5.00');
    expect(rows[1]?.textContent).toContain('Credit given');
    expect(rows[1]?.textContent).toContain('+$12.00');
    expect(rows[1]?.textContent).toContain('Burnt pizza · approved by Riley');
    fireEvent.click(region().getByRole('button', { name: 'Show all (7)' }));
    expect(within(list).getAllByRole('listitem')).toHaveLength(7);
  });

  it('has no Add or Remove for staff who may not edit customers', async () => {
    hub.on('GET', CREDITS, { status: 200, body: read(1200) }).install();
    const { region } = section(false);
    await region().findByText('$12.00');
    expect(region().queryByRole('button', { name: 'Add credit' })).toBeNull();
    expect(region().queryByRole('button', { name: 'Remove credit' })).toBeNull();
  });
});

/** Type an amount on the pad, digit by digit, as a cashier would ("1210" is $12.10). */
function typeAmount(dialog: HTMLElement, digits: string) {
  const pad = within(dialog)
    .getAllByRole('group')
    .find((g) => g.className.includes('ui-numpad'));
  if (pad === undefined) throw new Error('no amount pad');
  for (const d of digits) fireEvent.click(within(pad).getByRole('button', { name: d }));
}
async function typePin(pin: string) {
  const approval = await screen.findByRole('dialog', { name: 'Manager approval needed' });
  const pad = await within(approval).findByRole('group', { name: 'Manager PIN' });
  for (const d of pin) fireEvent.click(within(pad).getByRole('button', { name: d }));
  fireEvent.click(within(approval).getByRole('button', { name: 'Approve' }));
  return approval;
}

describe('Add credit', () => {
  function grantHub(balance = 1200, maxGrantCents = 10_000) {
    let current = balance;
    const entries: CustomerCreditEntry[] = [];
    hub
      .on('GET', CREDITS, () => ({ status: 200, body: read(current, entries, maxGrantCents) }))
      .on('POST', CREDITS, (call) => {
        const body = call.body as { cents: number; reason: string; overrideId?: string };
        if (body.overrideId !== OVERRIDE_ID)
          return needsManager({ overLimit: body.cents > maxGrantCents, maxGrantCents });
        current += body.cents;
        entries.unshift(entry({ cents: body.cents, reason: body.reason }));
        return { status: 201, body: { entryId: OVERRIDE_ID, balanceCents: current } };
      })
      .on('POST', OVERRIDE, approved)
      .install();
  }

  it('amount and reason first, then the PIN for exactly that; the same request goes again approved', async () => {
    grantHub();
    const { region, onChanged } = section();
    fireEvent.click(await region().findByRole('button', { name: 'Add credit' }));
    const sheet = screen.getByRole('dialog', { name: 'Add credit' });
    const go = within(sheet).getByRole('button', { name: 'Continue' });
    expect(go.hasAttribute('disabled')).toBe(true);
    typeAmount(sheet, '1210');
    expect(within(sheet).getByLabelText('Amount of credit').textContent).toBe('$12.10');
    expect(go.hasAttribute('disabled')).toBe(true);
    expect(within(sheet).getByText('Write the reason, or tap one.')).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Quality problem' }));
    const reason = within(sheet).getByLabelText<HTMLInputElement>('Reason');
    expect(reason.value).toBe('Quality problem');
    expect(
      within(sheet).getByRole('button', { name: 'Quality problem' }).getAttribute('aria-pressed'),
    ).toBe('true');
    // The starter is only a start: the manager adds to it.
    fireEvent.change(reason, { target: { value: 'Quality problem, burnt crust' } });
    expect(reason.maxLength).toBe(200);
    fireEvent.click(go);

    const approval = await screen.findByRole('dialog', { name: 'Manager approval needed' });
    expect(approval.textContent).toContain(
      "A manager's PIN is needed to approve customer credit: $12.10 credit for Dana R.",
    );
    await typePin('2468');
    expect(await region().findByText('$24.10')).toBeTruthy();
    expect(region().getByText('Credit given. Now on file: $24.10.')).toBeTruthy();

    const calls = hub.callsTo('POST', CREDITS);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body).toEqual({ cents: 1210, reason: 'Quality problem, burnt crust' });
    expect(calls[1]?.body).toEqual({
      cents: 1210,
      reason: 'Quality problem, burnt crust',
      overrideId: OVERRIDE_ID,
    });
    expect(Number.isInteger((calls[1]?.body as { cents: number }).cents)).toBe(true);
    // The approved request is a new request with a key of its own: the hub keeps the answer
    // to a key (the first key's answer is the 403) and refuses a key sent with another body.
    expect(calls[0]?.headers['idempotency-key']).toMatch(/\S{8,}/);
    expect(calls[1]?.headers['idempotency-key']).toMatch(/\S{8,}/);
    expect(calls[1]?.headers['idempotency-key']).not.toBe(calls[0]?.headers['idempotency-key']);
    // The approval: the permission, the hub's challenge, the amount; never the name or reason.
    const asked = hub.callsTo('POST', OVERRIDE)[0]?.body as Record<string, string>;
    expect(asked).toMatchObject({ permission: 'CUSTOMER_CREDIT', challenge: CHALLENGE });
    expect(asked['reason']).toBe('$12.10 customer credit');
    // The history comes again from the hub with the new entry; the order screen is told.
    await waitFor(() => {
      expect(region().getByText(/Quality problem, burnt crust/)).toBeTruthy();
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog', { name: 'Add credit' })).toBeNull();
  });

  it('a manager signed in still types the PIN: the hub asks whoever is signed in', async () => {
    grantHub();
    const { region } = section();
    fireEvent.click(await region().findByRole('button', { name: 'Add credit' }));
    const sheet = screen.getByRole('dialog', { name: 'Add credit' });
    typeAmount(sheet, '435');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Late order' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue' }));
    expect(await screen.findByRole('group', { name: 'Manager PIN' })).toBeTruthy();
    expect(hub.callsTo('POST', CREDITS)).toHaveLength(1);
    expect(hub.callsTo('POST', CREDITS)[0]?.body).toEqual({ cents: 435, reason: 'Late order' });
    expect(region().getByText('$12.00', { selector: '.pos-credit-balance strong' })).toBeTruthy();
  });

  it('above the usual limit: a plain note, Continue stays on, the PIN sheet says so', async () => {
    grantHub(1200, 10_000);
    const { region } = section();
    fireEvent.click(await region().findByRole('button', { name: 'Add credit' }));
    const sheet = screen.getByRole('dialog', { name: 'Add credit' });
    const note = "Above the usual $100.00 limit. A manager's code can approve it.";
    typeAmount(sheet, '10000');
    // At the limit: no note.
    expect(within(sheet).queryByText(note)).toBeNull();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Backspace' }));
    typeAmount(sheet, '1');
    expect(within(sheet).getByLabelText('Amount of credit').textContent).toBe('$100.01');
    expect(within(sheet).getByText(note)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Clear' }));
    typeAmount(sheet, '25000');
    expect(within(sheet).getByText(note)).toBeTruthy();
    fireEvent.click(within(sheet).getByRole('button', { name: 'Wrong order' }));
    const go = within(sheet).getByRole('button', { name: 'Continue' });
    expect(go.hasAttribute('disabled')).toBe(false);
    fireEvent.click(go);
    const approval = await screen.findByRole('dialog', { name: 'Manager approval needed' });
    expect(approval.textContent).toContain(
      '$250.00 credit for Dana R. (above the usual $100.00 limit).',
    );
    await typePin('2468');
    expect(await region().findByText('$262.00')).toBeTruthy();
    expect(hub.callsTo('POST', CREDITS).map((c) => (c.body as { cents: number }).cents)).toEqual([
      25000, 25000,
    ]);
  });

  it('within the usual limit the PIN sheet does not mention it', async () => {
    grantHub(1200, 10_000);
    const { region } = section();
    fireEvent.click(await region().findByRole('button', { name: 'Add credit' }));
    const sheet = screen.getByRole('dialog', { name: 'Add credit' });
    typeAmount(sheet, '10000');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Wrong order' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue' }));
    const approval = await screen.findByRole('dialog', { name: 'Manager approval needed' });
    expect(approval.textContent).toContain('approve customer credit: $100.00 credit for Dana R.');
    expect(approval.textContent).not.toContain('above the usual');
  });

  it('above the hard maximum is refused in the sheet, before any PIN', async () => {
    grantHub();
    const { region } = section();
    fireEvent.click(await region().findByRole('button', { name: 'Add credit' }));
    const sheet = screen.getByRole('dialog', { name: 'Add credit' });
    typeAmount(sheet, '100001');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Wrong order' }));
    expect(within(sheet).getByRole('alert').textContent).toBe(
      'The most one credit can be is $1,000.00.',
    );
    const go = within(sheet).getByRole('button', { name: 'Continue' });
    expect(go.hasAttribute('disabled')).toBe(true);
    fireEvent.click(go);
    expect(hub.callsTo('POST', CREDITS)).toHaveLength(0);
    expect(hub.callsTo('POST', OVERRIDE)).toHaveLength(0);
    expect(screen.queryByRole('dialog', { name: 'Manager approval needed' })).toBeNull();
  });

  it('a wrong PIN is said on the PIN sheet; closing it sends nothing more', async () => {
    grantHub();
    const { region } = section();
    fireEvent.click(await region().findByRole('button', { name: 'Add credit' }));
    const sheet = screen.getByRole('dialog', { name: 'Add credit' });
    typeAmount(sheet, '500');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Late order' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue' }));
    const approval = await typePin('1111');
    expect(await within(approval).findByText('Wrong PIN. Try again.')).toBeTruthy();
    fireEvent.click(within(approval).getByRole('button', { name: /Close/ }));
    expect(hub.callsTo('POST', CREDITS)).toHaveLength(1);
    // Back to the amount, which can be changed again.
    expect(within(sheet).getByRole('button', { name: 'Continue' }).hasAttribute('disabled')).toBe(
      false,
    );
  });

  it('the hub’s limit refusal after the PIN is worded with the limit', async () => {
    grantHub();
    hub.on('POST', CREDITS, (call) =>
      (call.body as { overrideId?: string }).overrideId === OVERRIDE_ID
        ? envelope(422, 'CUSTOMER_CREDIT_OVER_LIMIT', 'Over the limit', {
            details: { maxGrantCents: 2500 },
          })
        : needsManager(),
    );
    const { region } = section();
    fireEvent.click(await region().findByRole('button', { name: 'Add credit' }));
    const sheet = screen.getByRole('dialog', { name: 'Add credit' });
    typeAmount(sheet, '3000');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Late order' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue' }));
    await typePin('2468');
    expect(
      await within(sheet).findByText('One credit can be at most $25.00. Enter a smaller amount.'),
    ).toBeTruthy();
  });

  it('no answer after the PIN: Try again sends the approved request again with the same key', async () => {
    grantHub();
    let down = true;
    let current = 1200;
    hub.on('POST', CREDITS, (call) => {
      const body = call.body as { cents: number; overrideId?: string };
      if (body.overrideId !== OVERRIDE_ID) return needsManager();
      if (down) return DOWN;
      current += body.cents;
      return { status: 201, body: { entryId: OVERRIDE_ID, balanceCents: current } };
    });
    const { region } = section();
    fireEvent.click(await region().findByRole('button', { name: 'Add credit' }));
    const sheet = screen.getByRole('dialog', { name: 'Add credit' });
    typeAmount(sheet, '500');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Late order' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue' }));
    await typePin('2468');
    expect(await within(sheet).findByText(/it is not known whether this was saved/)).toBeTruthy();
    down = false;
    fireEvent.click(within(sheet).getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: 'Add credit' })).toBeNull();
    });
    const calls = hub.callsTo('POST', CREDITS);
    expect(calls).toHaveLength(3);
    // Asked (key 1, answered 403); approved (key 2, no answer); the same approved request
    // again with key 2, so the hub can never write it twice.
    const keys = calls.map((c) => c.headers['idempotency-key']);
    expect(keys[1]).not.toBe(keys[0]);
    expect(keys[2]).toBe(keys[1]);
    expect(calls[2]?.body).toEqual(calls[1]?.body);
    expect(calls[2]?.body).toMatchObject({ overrideId: OVERRIDE_ID });
    expect(hub.callsTo('POST', OVERRIDE)).toHaveLength(1);
  });
});

describe('Remove credit', () => {
  function removeHub(balance = 1200) {
    let current = balance;
    hub
      .on('GET', CREDITS, () => ({ status: 200, body: read(current, [entry({ cents: balance })]) }))
      .on('POST', REMOVE, (call) => {
        const body = call.body as { cents: number; overrideId?: string };
        if (body.overrideId !== OVERRIDE_ID) return needsManager();
        if (body.cents > current)
          return envelope(409, 'CUSTOMER_CREDIT_SHORT', 'Not that much', {
            details: { balanceCents: current },
          });
        current -= body.cents;
        return { status: 201, body: { entryId: OVERRIDE_ID, balanceCents: current } };
      })
      .on('POST', OVERRIDE, approved)
      .install();
  }

  it('takes credit off with its own wording, after the PIN, and the balance refreshes', async () => {
    removeHub();
    const { region } = section();
    fireEvent.click(await region().findByRole('button', { name: 'Remove credit' }));
    const sheet = screen.getByRole('dialog', { name: 'Remove credit' });
    expect(within(sheet).getByText(/Credit on file:/).textContent).toBe(
      'Dana R. · Credit on file: $12.00',
    );
    typeAmount(sheet, '500');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Given twice' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue' }));
    const approval = await screen.findByRole('dialog', { name: 'Manager approval needed' });
    expect(approval.textContent).toContain("Take $5.00 off Dana R.'s credit.");
    await typePin('2468');
    expect(await region().findByText('$7.00')).toBeTruthy();
    const calls = hub.callsTo('POST', REMOVE);
    expect(calls.map((c) => c.body)).toEqual([
      { cents: 500, reason: 'Given twice' },
      { cents: 500, reason: 'Given twice', overrideId: OVERRIDE_ID },
    ]);
    expect(calls[1]?.headers['idempotency-key']).not.toBe(calls[0]?.headers['idempotency-key']);
  });

  it('never more than the balance: refused before any PIN; "All of it" fills the balance', async () => {
    removeHub();
    const { region } = section();
    fireEvent.click(await region().findByRole('button', { name: 'Remove credit' }));
    const sheet = screen.getByRole('dialog', { name: 'Remove credit' });
    typeAmount(sheet, '1201');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Given by mistake' }));
    expect(within(sheet).getByRole('alert').textContent).toBe(
      'Dana R. has $12.00 credit on file: no more than that can come off.',
    );
    expect(within(sheet).getByRole('button', { name: 'Continue' }).hasAttribute('disabled')).toBe(
      true,
    );
    fireEvent.click(within(sheet).getByRole('button', { name: 'All of it $12.00' }));
    expect(within(sheet).getByLabelText('Amount to take off').textContent).toBe('$12.00');
    expect(hub.callsTo('POST', REMOVE)).toHaveLength(0);
  });

  it('the hub’s "not that much" is worded with what is left', async () => {
    removeHub();
    hub.on('POST', REMOVE, (call) =>
      (call.body as { overrideId?: string }).overrideId === OVERRIDE_ID
        ? envelope(409, 'CUSTOMER_CREDIT_SHORT', 'Not that much', {
            details: { balanceCents: 300 },
          })
        : needsManager(),
    );
    const { region } = section();
    fireEvent.click(await region().findByRole('button', { name: 'Remove credit' }));
    const sheet = screen.getByRole('dialog', { name: 'Remove credit' });
    typeAmount(sheet, '500');
    fireEvent.click(within(sheet).getByRole('button', { name: 'Given twice' }));
    fireEvent.click(within(sheet).getByRole('button', { name: 'Continue' }));
    await typePin('2468');
    expect(await within(sheet).findByText('Dana R. has $3.00 credit left.')).toBeTruthy();
  });
});

describe('in the customer sheet', () => {
  const profile: Customer = {
    id: CUSTOMER,
    locationId: '019a4b2c-0000-7000-8000-000000000104',
    version: 1,
    createdAt: '2026-11-08T08:00:00Z',
    updatedAt: '2026-11-08T08:00:00Z',
    details: { name: 'Dana R.', notes: 'Likes it well done', flags: [], phones: [], addresses: [] },
  };

  it('sits after the private notes and before Edit profile; nothing else waits for it', async () => {
    vi.mocked(getCustomer).mockResolvedValue(structuredClone(profile));
    hub.on('GET', CREDITS, DOWN).install();
    render(
      <CustomerSheet
        employeeId="employee"
        deviceId="device"
        canEdit
        initialCustomerId={CUSTOMER}
        onSelect={vi.fn().mockResolvedValue(true)}
        onClose={vi.fn()}
      />,
    );
    const credit = await screen.findByRole('region', { name: 'Credit' });
    const notes = screen.getByText('Private notes:');
    const edit = screen.getByRole('button', { name: 'Edit profile' });
    expect(notes.compareDocumentPosition(credit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(credit.compareDocumentPosition(edit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(await within(credit).findByText('Could not load credit')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use this customer' }).hasAttribute('disabled')).toBe(
      false,
    );
  });
});
