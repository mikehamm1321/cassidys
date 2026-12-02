import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { Customer, CustomerExport } from '@cassidys/contracts';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp, navItem, queryNavItem } from './render';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const ID = '019a0000-0000-7000-8000-0000000000d1';
const PRIVACY = {
  ...PRINCIPAL,
  permissions: [...PRINCIPAL.permissions, 'CUSTOMER_VIEW', 'CUSTOMER_PRIVACY'],
};
const CASHIERISH = { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'CUSTOMER_VIEW'] };
const customer: Customer = {
  id: ID,
  locationId: '019a0000-0000-7000-8000-0000000000e1',
  version: 2,
  createdAt: '2026-11-01T10:00:00.000Z',
  updatedAt: '2026-11-02T10:00:00.000Z',
  details: {
    name: 'Dana Example',
    notes: 'Likes extra napkins',
    flags: [],
    phones: [
      {
        id: '019a0000-0000-7000-8000-0000000000f1',
        label: 'Cell',
        number: '+18315550100',
        primary: true,
      },
    ],
    addresses: [],
  },
};
const found = {
  customers: [
    { id: ID, name: 'Dana Example', version: 2, phones: customer.details.phones, flags: [] },
  ],
  truncated: false,
};

function install(principal = PRIVACY) {
  hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: principal })
    .on('GET', '/v1/customers/search', { status: 200, body: found })
    .on('GET', `/v1/customers/${ID}`, { status: 200, body: customer });
}
async function openDana() {
  renderApp();
  fireEvent.click(await navItem('Customers'));
  fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '831555' } });
  fireEvent.click(screen.getByRole('button', { name: 'Find' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Dana Example' }));
  return screen.findByRole('region', { name: 'Dana Example' });
}

describe('customer privacy in the admin (M10-T08)', () => {
  it('is a tab only for staff who may export and erase', async () => {
    install(CASHIERISH);
    hub.install();
    renderApp();
    await navItem('Editor');
    expect(queryNavItem('Customers')).toBeNull();
  });

  it('downloads everything kept about the customer', async () => {
    const data: CustomerExport = {
      exportedAt: '2026-11-09T20:00:00.000Z',
      customer,
      orders: [],
      aiCalls: [],
      callerId: [],
    };
    install();
    hub.on('GET', `/v1/customers/${ID}/privacy-export`, { status: 200, body: data }).install();
    const created = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const click = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);
    const panel = await openDana();
    expect(within(panel).getByText('Phone +18315550100 (Cell)')).toBeTruthy();
    fireEvent.click(within(panel).getByRole('button', { name: 'Download their data' }));
    await waitFor(() => {
      expect(click).toHaveBeenCalledTimes(1);
    });
    expect(created).toHaveBeenCalledTimes(1);
  });

  it('erases only with a reason and a confirmation, and says when orders are still open', async () => {
    install();
    let refuse = true;
    hub
      .on('POST', `/v1/customers/${ID}/erase`, () =>
        refuse
          ? envelope(409, 'CUSTOMER_ORDERS_OPEN', 'Open orders', {
              details: {
                openOrders: [
                  { id: 'o1', displayNumber: 42 },
                  // R-90: taken ahead, no number until its day; and one with nothing to name it.
                  { id: 'o2', displayNumber: null, scheduledAt: '2026-11-22T02:00:00.000Z' },
                  { id: 'o3', displayNumber: null, scheduledAt: null },
                ],
              },
            })
          : {
              status: 200,
              body: {
                customerId: ID,
                ordersRedacted: 3,
                erasedAt: '2026-11-09T20:00:00.000Z',
                alreadyErased: false,
              },
            },
      )
      .install();
    const panel = await openDana();
    fireEvent.click(within(panel).getByRole('button', { name: 'Erase customer…' }));
    const form = within(panel).getByRole('form', { name: 'Erase Dana Example' });
    const go = within(form).getByRole('button', { name: 'Erase Dana Example' });
    expect(go.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(form).getByLabelText('The customer asked'));
    expect(go.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(form).getByLabelText('I understand this cannot be undone'));
    expect(go.hasAttribute('disabled')).toBe(false);
    fireEvent.click(go);
    expect(await within(panel).findByRole('alert')).toHaveProperty(
      'textContent',
      'Not erased: finish, settle or cancel their open orders first (#42, the order for Sat 6:00 PM, an order with no number yet).',
    );
    refuse = false;
    fireEvent.click(go);
    expect(
      await screen.findByText(
        'Dana Example was erased. 3 past order(s) now show “Erased customer”.',
      ),
    ).toBeTruthy();
    const calls = hub.callsTo('POST', `/v1/customers/${ID}/erase`);
    expect(calls.map((c) => c.body)).toEqual([
      { reason: 'CUSTOMER_REQUEST' },
      { reason: 'CUSTOMER_REQUEST' },
    ]);
    expect(calls.every((c) => typeof c.headers['idempotency-key'] === 'string')).toBe(true);
  });
});
