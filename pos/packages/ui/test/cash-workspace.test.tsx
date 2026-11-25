import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { DriverCashView } from '@cassidys/contracts';
import { CashWorkspace, type CashAdapter } from '../src/cash/CashWorkspace';

const shiftId = '11111111-1111-4111-8111-111111111111',
  orderId = '22222222-2222-4222-8222-222222222222',
  drawerId = '33333333-3333-4333-8333-333333333333',
  tipEntryId = '44444444-4444-4444-8444-444444444444';
const scope = {
  locationId: 'shop',
  deviceId: 'terminal',
  employeeId: '55555555-5555-4555-8555-555555555555',
};
let view: DriverCashView, refresh: () => void, adapter: CashAdapter;
beforeEach(() => {
  localStorage.clear();
  view = {
    cash: {
      shiftId,
      driverId: scope.employeeId,
      version: 1,
      status: 'OPEN',
      shiftStatus: 'OPEN',
      settlement: null,
      projection: {
        cashBalanceCents: 2000,
        cardTipsOwedCents: 3500,
        declaredCashTipsCents: 0,
        countedCashCents: null,
        varianceCents: null,
        drawerChanges: [],
        unpaidCardTips: [{ tipEntryId, remainingCents: 3500 }],
      },
    },
    activeRun: false,
    returnedCents: 0,
    creditCents: 0,
    orders: [
      {
        orderId,
        displayNumber: 42,
        revision: 3,
        creditCents: 0,
        fulfillmentStatus: 'DELIVERED',
        paymentStatus: 'UNPAID',
        totalCents: 1000,
        capturedCents: 0,
        dueCents: 1000,
        collectible: true,
      },
    ],
  };
  adapter = {
    load: vi.fn(() => Promise.resolve(structuredClone(view))),
    drawers: vi.fn(() =>
      Promise.resolve([{ id: drawerId, name: 'Front', active: true, balanceCents: 10000 }]),
    ),
    send: vi.fn(() =>
      Promise.resolve({
        commandId: crypto.randomUUID(),
        shiftId,
        version: 2,
        changeCents: 500,
        remainingCents: 500,
      }),
    ),
    subscribe: (changed, status) => {
      refresh = changed;
      status(true);
      return { close: vi.fn() };
    },
    valid: () => true,
    error: (cause) => ({
      status: cause instanceof Error && cause.message === 'denied' ? 403 : 0,
      retryable: true,
      message: cause instanceof Error ? cause.message : 'Unknown error',
    }),
  };
});
const start = (canManage = false, storage = () => localStorage) =>
  render(<CashWorkspace scope={scope} adapter={adapter} canManage={canManage} storage={storage} />);
async function collect() {
  fireEvent.click(await screen.findByRole('button', { name: 'Collect cash for #42' }));
  fireEvent.change(screen.getByLabelText('Amount applied to order'), { target: { value: '5.00' } });
  fireEvent.change(screen.getByLabelText('Cash received from customer'), {
    target: { value: '10.00' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm cash collected' }));
}
it('shows hub balances, restricts manager actions and persists the exact capture before sending', async () => {
  adapter.send = vi.fn<CashAdapter['send']>((saved) => {
    expect(Object.values(localStorage)).toContain(JSON.stringify(saved));
    expect(saved.command).toEqual({
      type: 'CAPTURE_CASH',
      shiftId,
      expectedVersion: 1,
      orderId,
      expectedRevision: 3,
      amountCents: 500,
      tenderedCents: 1000,
    });
    view.cash.version = 2;
    return Promise.resolve({
      commandId: crypto.randomUUID(),
      shiftId,
      version: 2,
      changeCents: 500,
      remainingCents: 500,
    });
  });
  start();
  expect(await screen.findByText('Cash to hand in: $20.00')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Receive cash hand-in' })).toBeNull();
  await collect();
  expect(
    await screen.findByText('Cash recorded. Give $5.00 change. $5.00 remains due.'),
  ).toBeTruthy();
  expect(adapter.send).toHaveBeenCalledTimes(1);
  expect(localStorage.length).toBe(0);
});
it('keeps an uncertain capture across reload and retries the original key/body', async () => {
  const send = vi
    .fn<CashAdapter['send']>()
    .mockRejectedValueOnce(new Error('Reply lost'))
    .mockResolvedValue({
      commandId: crypto.randomUUID(),
      shiftId,
      version: 2,
      changeCents: 500,
      remainingCents: 500,
    });
  adapter.send = send;
  const first = start();
  await collect();
  expect(await screen.findByText('Reply lost')).toBeTruthy();
  first.unmount();
  start();
  fireEvent.click(await screen.findByRole('button', { name: 'Retry saved cash action' }));
  await waitFor(() => {
    expect(send).toHaveBeenCalledTimes(2);
  });
  expect(send.mock.calls[1]).toEqual(send.mock.calls[0]);
  await waitFor(() => {
    expect(localStorage.length).toBe(0);
  });
});
it('sends nothing when durable storage cannot save the action', async () => {
  start(false, () => ({
    getItem: localStorage.getItem.bind(localStorage),
    clear: localStorage.clear.bind(localStorage),
    setItem() {
      throw new Error('Full');
    },
    removeItem: localStorage.removeItem.bind(localStorage),
    key: localStorage.key.bind(localStorage),
    length: 0,
  }));
  await collect();
  expect(await screen.findByText(/Nothing was sent/)).toBeTruthy();
  expect(adapter.send).not.toHaveBeenCalled();
});
it('retains acknowledged actions when local cleanup fails, blocking new money until exact retry', async () => {
  const cleanup = vi.spyOn(Storage.prototype, 'removeItem').mockImplementationOnce(() => {
    throw new Error('Storage unavailable');
  });
  try {
    start();
    await collect();
    expect(await screen.findByText(/Hub confirmed.*local recovery/)).toBeTruthy();
    expect(localStorage.length).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: 'Retry saved cash action' }));
    await waitFor(() => {
      expect(adapter.send).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(localStorage.length).toBe(0);
    });
  } finally {
    cleanup.mockRestore();
  }
});
it('invalidates an open collection form after another terminal changes the order revision', async () => {
  start();
  fireEvent.click(await screen.findByRole('button', { name: 'Collect cash for #42' }));
  const first = view.orders[0];
  if (!first) throw new Error('Missing fixture order');
  view.orders[0] = { ...first, revision: 4 };
  refresh();
  await waitFor(() => {
    expect(screen.queryByRole('button', { name: 'Confirm cash collected' })).toBeNull();
  });
  expect(adapter.send).not.toHaveBeenCalled();
});
it('purges balances and forms on denied refresh before any fallible cleanup', async () => {
  start();
  fireEvent.click(await screen.findByRole('button', { name: 'Collect cash for #42' }));
  adapter.load = vi.fn(() => Promise.reject(new Error('denied')));
  refresh();
  expect(await screen.findByText('denied')).toBeTruthy();
  expect(screen.queryByText('Cash to hand in: $20.00')).toBeNull();
  expect(screen.queryByLabelText('Cash received from customer')).toBeNull();
});
it('requires explicit separate manager tip payment and allocates partial cents to earned sources', async () => {
  start(true);
  fireEvent.click(await screen.findByRole('button', { name: 'Pay card tips' }));
  expect(screen.getByRole('combobox', { name: 'Cash drawer' })).toBeTruthy();
  fireEvent.change(screen.getByLabelText('Card tips paid in cash'), { target: { value: '10.00' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm card tips paid' }));
  await waitFor(() => {
    expect(adapter.send).toHaveBeenCalledTimes(1);
  });
  expect(vi.mocked(adapter.send).mock.calls[0]?.[0].command).toEqual({
    type: 'PAY_CARD_TIPS',
    shiftId,
    expectedVersion: 1,
    drawerId,
    allocations: [{ tipEntryId, amountCents: 1000 }],
  });
});
it('requires counted cash and receipt confirmations plus a reason for settlement differences', async () => {
  view.orders = [];
  view.cash.projection.cardTipsOwedCents = 0;
  view.cash.projection.unpaidCardTips = [];
  start(true);
  fireEvent.click(await screen.findByRole('button', { name: 'Review settlement' }));
  const confirm = screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm settlement' });
  expect(confirm.disabled).toBe(true);
  fireEvent.click(screen.getByLabelText('All counted cash has been received and recorded'));
  fireEvent.click(screen.getByLabelText('Receipts have been received'));
  expect(confirm.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Reason for cash difference'), {
    target: { value: 'Counted together; shortage accepted' },
  });
  fireEvent.click(confirm);
  await waitFor(() => {
    expect(adapter.send).toHaveBeenCalledTimes(1);
  });
  expect(vi.mocked(adapter.send).mock.calls[0]?.[0].command).toMatchObject({
    type: 'SETTLE',
    expectedBalanceCents: 2000,
    receiptsReceived: true,
    allCashReceived: true,
    varianceReason: 'Counted together; shortage accepted',
  });
});
it('rejects fractional cents and over-collection without writing or sending a new action', async () => {
  start();
  fireEvent.click(await screen.findByRole('button', { name: 'Collect cash for #42' }));
  for (const value of ['1.234', '-1.00', '10.01']) {
    fireEvent.change(screen.getByLabelText('Amount applied to order'), { target: { value } });
    fireEvent.change(screen.getByLabelText('Cash received from customer'), {
      target: { value: '20.00' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm cash collected' }));
    expect(adapter.send).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  }
});
it('purges private balances after mutation authorization loss and retains recovery even if storage cleanup is broken', async () => {
  adapter.send = vi.fn(() => Promise.reject(new Error('denied')));
  const cleanup = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
    throw new Error('No storage');
  });
  try {
    start();
    await collect();
    expect(await screen.findByText('denied')).toBeTruthy();
    expect(screen.queryByText('Cash to hand in: $20.00')).toBeNull();
    expect(localStorage.length).toBe(1);
    expect(cleanup).not.toHaveBeenCalled();
  } finally {
    cleanup.mockRestore();
  }
});
it('ignores a cash acknowledgement after the signed-in session changes', async () => {
  let reply: ((saved: Awaited<ReturnType<CashAdapter['send']>>) => void) | undefined;
  adapter.send = vi.fn(
    () =>
      new Promise<Awaited<ReturnType<CashAdapter['send']>>>((resolve) => {
        reply = resolve;
      }),
  );
  start();
  await collect();
  adapter.valid = () => false;
  if (!reply) throw new Error('Missing deferred response');
  reply({
    commandId: crypto.randomUUID(),
    shiftId,
    version: 2,
    changeCents: 500,
    remainingCents: 500,
  });
  await waitFor(() => {
    expect(screen.queryByText('Cash to hand in: $20.00')).toBeNull();
  });
  expect(screen.queryByText('Cash recorded. Give $5.00 change. $5.00 remains due.')).toBeNull();
  expect(localStorage.length).toBe(1);
});
it('retains durable recovery if storage enumeration fails after a hub acknowledgement', async () => {
  let failRead = false;
  const storage: Storage = {
    get length() {
      if (failRead) {
        failRead = false;
        throw new Error('Enumeration failed');
      }
      return localStorage.length;
    },
    getItem: localStorage.getItem.bind(localStorage),
    key: localStorage.key.bind(localStorage),
    removeItem: localStorage.removeItem.bind(localStorage),
    clear: localStorage.clear.bind(localStorage),
    setItem: localStorage.setItem.bind(localStorage),
  };
  adapter.send = vi.fn(() => {
    failRead = true;
    return Promise.resolve({
      commandId: crypto.randomUUID(),
      shiftId,
      version: 2,
      changeCents: 500,
      remainingCents: 500,
    });
  });
  const first = start(false, () => storage);
  await collect();
  expect(await screen.findByText(/Hub confirmed.*local recovery/)).toBeTruthy();
  expect(localStorage.length).toBe(1);
  first.unmount();
  start();
  expect(await screen.findByRole('button', { name: 'Retry saved cash action' })).toBeTruthy();
});
it('keeps the confirmed change instruction when a following refresh cannot reach the hub', async () => {
  adapter.send = vi.fn(() => {
    adapter.load = vi.fn(() => Promise.reject(new Error('Hub unavailable')));
    return Promise.resolve({
      commandId: crypto.randomUUID(),
      shiftId,
      version: 2,
      changeCents: 500,
      remainingCents: 500,
    });
  });
  start();
  await collect();
  expect(await screen.findByText('Hub unavailable')).toBeTruthy();
  expect(screen.getByText('Cash recorded. Give $5.00 change. $5.00 remains due.')).toBeTruthy();
  expect(screen.queryByText('Cash to hand in: $20.00')).toBeNull();
  expect(localStorage.length).toBe(0);
});
it('says what is wrong with a typed amount in plain words, never the parser`s own', async () => {
  render(
    <CashWorkspace
      scope={scope}
      adapter={adapter}
      canManage
      shiftId={shiftId}
      driverName="Driver One"
      storage={() => localStorage}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Issue starting bank' }));
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'Start of shift' } });
  const bank = screen.getByLabelText('Bank cash handed to driver');
  const confirm = () => {
    fireEvent.click(screen.getByRole('button', { name: 'Confirm bank issued' }));
  };
  // Seen in the walk-through (2026-11-23): "Cannot parse as a decimal amount: no digits".
  fireEvent.change(bank, { target: { value: '' } });
  confirm();
  expect(screen.getByText('Enter an amount in "Bank cash handed to driver".')).toBeTruthy();
  fireEvent.change(bank, { target: { value: 'twenty' } });
  confirm();
  expect(
    screen.getByText(
      '"twenty" in "Bank cash handed to driver" is not an amount. Use dollars and cents, like 20.00.',
    ),
  ).toBeTruthy();
  fireEvent.change(bank, { target: { value: '-5' } });
  confirm();
  expect(screen.getByText('"Bank cash handed to driver" cannot be less than zero.')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/Cannot parse|decimal amount|no digits/);
  expect(adapter.send).not.toHaveBeenCalled();
  // A real amount still goes through.
  fireEvent.change(bank, { target: { value: '20.00' } });
  confirm();
  await waitFor(() => {
    expect(adapter.send).toHaveBeenCalledTimes(1);
  });
});
it('issues a $0 bank only after the plain question (Q-82)', async () => {
  render(
    <CashWorkspace
      scope={scope}
      adapter={adapter}
      canManage
      shiftId={shiftId}
      driverName="Driver One"
      storage={() => localStorage}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Issue starting bank' }));
  fireEvent.change(screen.getByLabelText('Bank cash handed to driver'), {
    target: { value: '0.00' },
  });
  fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'No cash tonight' } });
  fireEvent.click(screen.getByRole('button', { name: 'Confirm bank issued' }));
  expect(await screen.findByText('Send Driver One out with no cash bank?')).toBeTruthy();
  expect(adapter.send).not.toHaveBeenCalled();
  // Changing the amount drops the question; asked again, Yes sends it.
  fireEvent.click(screen.getByRole('button', { name: 'Change the amount' }));
  expect(screen.queryByText('Send Driver One out with no cash bank?')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm bank issued' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Yes, no cash bank' }));
  await waitFor(() => {
    expect(adapter.send).toHaveBeenCalledTimes(1);
  });
  expect(vi.mocked(adapter.send).mock.calls[0]?.[0].command).toEqual({
    type: 'ISSUE_BANK',
    shiftId,
    expectedVersion: 1,
    drawerId,
    amountCents: 0,
    reason: 'No cash tonight',
  });
});

// Q-89 (owner, 2026-11-23): money given back out of the cash the driver still holds.
it('says how much the driver gave back to customers, so the collections and the hand-in add up', async () => {
  const first = start(true);
  await screen.findByText(/Cash to hand in:/);
  // Nothing given back: nothing said.
  expect(screen.queryByText(/Given back to customers/)).toBeNull();
  first.unmount();
  view = { ...view, returnedCents: 1000 };
  start(true);
  expect(
    await screen.findByText('Given back to customers out of this cash (already taken off): $10.00'),
  ).toBeTruthy();
});
it('a recorded settlement shows what the driver gave back, only when there was any', async () => {
  const settlement = {
    id: crypto.randomUUID(),
    shiftId,
    driverId: scope.employeeId,
    approvedBy: crypto.randomUUID(),
    settledAt: '2026-11-24T05:00:00.000Z',
    bankIssuedCents: 2000,
    cashCapturedCents: 3000,
    cashHandedInCents: 4000,
    cardTipsEarnedCents: 0,
    cardTipsPaidCents: 0,
    declaredCashTipsCents: 0,
    varianceCents: 0,
    varianceReason: null,
    receiptsReceived: true as const,
    allCashReceived: true as const,
  };
  view = { ...view, cash: { ...view.cash, status: 'SETTLED', settlement } };
  const first = start(true);
  await screen.findByText('Settlement recorded');
  expect(screen.queryByText(/Given back to customers by the driver/)).toBeNull();
  first.unmount();
  view = {
    ...view,
    cash: { ...view.cash, settlement: { ...settlement, cashReturnedCents: 1000 } },
  };
  start(true);
  expect(await screen.findByText('Given back to customers by the driver: $10.00')).toBeTruthy();
});

// Owner, 2026-11-25 (note 6, D-6): no drawers, no bank to issue, three lines and one button.
const simple = () => {
  view = {
    ...view,
    cash: {
      ...view.cash,
      projection: { ...view.cash.projection, cardTipsOwedCents: 0, unpaidCardTips: [] },
    },
    cashOut: {
      deliveriesTotalCents: 5501,
      paidByCardCents: 2500,
      handedInCents: 0,
      cashOwedCents: 3001,
      bankCents: 2000,
    },
  };
};
it('shows total deliveries, paid by card, cash owed and the bank, with no drawers or bank to issue', async () => {
  simple();
  start(true);
  expect(await screen.findByText('Total deliveries: $55.01')).toBeTruthy();
  expect(screen.getByText('Paid by card: $25.00')).toBeTruthy();
  expect(screen.getByText('Cash owed by driver: $30.01')).toBeTruthy();
  expect(screen.getByText('Bank coming back: $20.00')).toBeTruthy();
  for (const gone of ['Cash drawers', 'Add drawer with initial count'])
    expect(screen.queryByText(gone)).toBeNull();
  for (const gone of [
    'Issue starting bank',
    'Receive cash hand-in',
    'Review settlement',
    'Pay card tips',
  ])
    expect(screen.queryByRole('button', { name: gone })).toBeNull();
});
it('one press records a cash-out of exactly the cash owed', async () => {
  simple();
  adapter.send = vi.fn<CashAdapter['send']>((saved) => {
    expect(saved.command).toEqual({
      type: 'CASH_OUT',
      shiftId,
      expectedVersion: 1,
      expectedOwedCents: 3001,
      handedInCents: 3001,
    });
    return Promise.resolve({ commandId: crypto.randomUUID(), shiftId, version: 4 });
  });
  start(true);
  fireEvent.click(await screen.findByRole('button', { name: 'Record cash-out' }));
  expect(await screen.findByText('Cash-out recorded.')).toBeTruthy();
  expect(adapter.send).toHaveBeenCalledTimes(1);
});
it('a different amount asks the amount and a reason, and sends both', async () => {
  simple();
  start(true);
  fireEvent.click(await screen.findByRole('button', { name: 'Different amount' }));
  const field = screen.getByLabelText<HTMLInputElement>('Cash handed in (not the bank)');
  expect(field.value).toBe('30.01');
  expect(screen.queryByLabelText('Reason for the difference')).toBeNull();
  fireEvent.change(field, { target: { value: '29.01' } });
  const buttons = screen.getAllByRole<HTMLButtonElement>('button', { name: 'Record cash-out' });
  const submit = buttons.find((b) => b.type === 'submit');
  if (!submit) throw new Error('No submit button in the sheet');
  expect(submit.disabled).toBe(true);
  fireEvent.change(screen.getByLabelText('Reason for the difference'), {
    target: { value: 'Short a dollar' },
  });
  expect(submit.disabled).toBe(false);
  fireEvent.click(submit);
  await waitFor(() => {
    expect(adapter.send).toHaveBeenCalledTimes(1);
  });
  expect(vi.mocked(adapter.send).mock.calls[0]?.[0].command).toEqual({
    type: 'CASH_OUT',
    shiftId,
    expectedVersion: 1,
    expectedOwedCents: 3001,
    handedInCents: 2901,
    reason: 'Short a dollar',
  });
});
it('no cash-out while the driver is still out, and a driver sees the figures but no button', async () => {
  simple();
  view = { ...view, activeRun: true };
  const first = start(true);
  const press = await screen.findByRole<HTMLButtonElement>('button', { name: 'Record cash-out' });
  expect(press.disabled).toBe(true);
  first.unmount();
  view = { ...view, activeRun: false };
  start(false);
  expect(await screen.findByText('Cash owed by driver: $30.01')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Record cash-out' })).toBeNull();
});
