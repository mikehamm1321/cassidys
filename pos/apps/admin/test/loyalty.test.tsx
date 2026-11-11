import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { LoyaltyAccount } from '@cassidys/contracts';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp } from './render';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const ID = '019a0000-0000-7000-8000-0000000000d1';
const EMPLOYEE = '019a0000-0000-7000-8000-0000000000e9';
const MANAGER = {
  ...PRINCIPAL,
  permissions: [...PRINCIPAL.permissions, 'CUSTOMER_VIEW', 'REPORTS_VIEW', 'CUSTOMER_PRIVACY'],
};
const found = {
  customers: [
    {
      id: ID,
      name: 'Dana Example',
      version: 2,
      phones: [
        {
          id: '019a0000-0000-7000-8000-0000000000f1',
          label: 'Cell',
          number: '+18315550100',
          primary: true,
        },
      ],
      flags: [],
    },
  ],
  truncated: false,
};
const account: LoyaltyAccount = {
  customerId: ID,
  member: true,
  joinedAt: '2026-11-01T10:00:00.000Z',
  balance: 15,
  memberships: [{ action: 'JOIN', employeeId: EMPLOYEE, at: '2026-11-01T10:00:00.000Z' }],
  entries: [
    {
      id: '019a0000-0000-7000-8000-0000000000a2',
      kind: 'REVERSE',
      points: -10,
      orderId: '019a0000-0000-7000-8000-0000000000b1',
      orderNumber: 42,
      refundId: '019a0000-0000-7000-8000-0000000000c1',
      reason: null,
      employeeId: null,
      baseCents: null,
      pointsPerDollar: null,
      refundCents: 1000,
      orderTotalCents: 2738,
      clampedPoints: 0,
      at: '2026-11-02T10:00:00.000Z',
    },
    {
      id: '019a0000-0000-7000-8000-0000000000a1',
      kind: 'EARN',
      points: 25,
      orderId: '019a0000-0000-7000-8000-0000000000b1',
      orderNumber: 42,
      refundId: null,
      reason: null,
      employeeId: null,
      baseCents: 2550,
      pointsPerDollar: 1,
      refundCents: null,
      orderTotalCents: 2738,
      clampedPoints: 0,
      at: '2026-11-01T11:00:00.000Z',
    },
  ],
};

function install(principal = MANAGER) {
  hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: principal })
    .on('GET', '/v1/loyalty/settings', {
      status: 200,
      body: { enabled: false, pointsPerDollar: 1 },
    })
    .on('GET', '/v1/customers/search', { status: 200, body: found })
    .on('GET', `/v1/loyalty/customers/${ID}`, { status: 200, body: account });
}
async function openDana() {
  renderApp();
  fireEvent.click(await screen.findByRole('tab', { name: 'Loyalty' }));
  fireEvent.change(screen.getByLabelText('Phone'), { target: { value: '831555' } });
  fireEvent.click(screen.getByRole('button', { name: 'Find' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Dana Example' }));
  return screen.findByRole('region', { name: 'Dana Example' });
}

describe('loyalty points in the admin (M8-T10a)', () => {
  it('switches points on with a rate', async () => {
    install();
    hub.on('PUT', '/v1/loyalty/settings', (c) => ({ status: 200, body: c.body })).install();
    renderApp();
    fireEvent.click(await screen.findByRole('tab', { name: 'Loyalty' }));
    const form = await screen.findByRole('form', { name: 'Loyalty settings' });
    const save = within(form).getByRole('button', { name: 'Save' });
    await waitFor(() => {
      expect(within(form).getByLabelText<HTMLInputElement>('Earn points').disabled).toBe(false);
    });
    expect(save.hasAttribute('disabled')).toBe(true);
    fireEvent.click(within(form).getByLabelText('Earn points'));
    fireEvent.change(within(form).getByLabelText('Points per dollar'), {
      target: { value: '2' },
    });
    fireEvent.click(save);
    expect(
      await within(form).findByText('Saved. Customers who joined now earn points.'),
    ).toBeTruthy();
    expect(hub.callsTo('PUT', '/v1/loyalty/settings')[0]?.body).toEqual({
      enabled: true,
      pointsPerDollar: 2,
    });
  });

  it('shows the balance and history, and a correction sends one key per press', async () => {
    install();
    hub
      .on('POST', `/v1/loyalty/customers/${ID}/adjust`, () => ({
        status: 201,
        body: { ...account, balance: 20 },
      }))
      .install();
    const panel = await openDana();
    expect(within(panel).getByText('15 points')).toBeTruthy();
    const history = within(panel).getByRole('list', { name: 'Points history for Dana Example' });
    expect(within(history).getByText(/-10 · Refund on order #42/)).toBeTruthy();
    expect(within(history).getByText(/\+25 · Earned on order #42/)).toBeTruthy();

    const form = within(panel).getByRole('form', { name: 'Correct points' });
    const go = within(form).getByRole('button', { name: 'Correct' });
    expect(go.hasAttribute('disabled')).toBe(true);
    fireEvent.change(within(form).getByLabelText('Points (+ or −)'), { target: { value: '5' } });
    fireEvent.change(within(form).getByLabelText('Reason'), { target: { value: 'Goodwill' } });
    fireEvent.click(go);
    expect(await within(panel).findByText('20 points')).toBeTruthy();
    const sent = hub.callsTo('POST', `/v1/loyalty/customers/${ID}/adjust`);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({ points: 5, reason: 'Goodwill' });
    expect(sent[0]?.headers['idempotency-key']).toMatch(/.+/);
  });

  it('records leaving, and shows the hub refusing a correction', async () => {
    install();
    hub
      .on('POST', `/v1/loyalty/customers/${ID}/leave`, () => ({
        status: 200,
        body: { ...account, member: false, joinedAt: null },
      }))
      .on('POST', `/v1/loyalty/customers/${ID}/adjust`, () =>
        envelope(409, 'LOYALTY_BALANCE_TOO_LOW', 'The balance is 15 points'),
      )
      .install();
    const panel = await openDana();
    fireEvent.click(within(panel).getByRole('button', { name: 'Leave (stop earning)' }));
    expect(
      await within(panel).findByRole('button', { name: 'Join (customer said yes)' }),
    ).toBeTruthy();
    expect(within(panel).getByText('Left')).toBeTruthy();
    const form = within(panel).getByRole('form', { name: 'Correct points' });
    fireEvent.change(within(form).getByLabelText('Points (+ or −)'), { target: { value: '-99' } });
    fireEvent.change(within(form).getByLabelText('Reason'), { target: { value: 'Too many' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Correct' }));
    expect((await within(panel).findByRole('alert')).textContent).toContain('15 points');
  });

  it('is a tab only for staff who read customers and reports', async () => {
    install({ ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'CUSTOMER_VIEW'] });
    hub.install();
    renderApp();
    await screen.findByRole('tab', { name: 'Editor' });
    expect(screen.queryByRole('tab', { name: 'Loyalty' })).toBeNull();
  });
});
