import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import type { OrderSnapshot } from '@cassidys/contracts';
import { ToastProvider } from '@cassidys/ui';
import { Shell } from '../src/shell/Shell';
import { memoryOutbox } from '../src/outbox';
import type { OutboxStore } from '../src/outbox/types';
import { localFromSnapshot } from '../src/sync';
import { cassidysMenu } from '@cassidys/testing';
import {
  DEVICE_TOKEN,
  FakeHub,
  PRINCIPAL,
  draftSnapshot,
  loginResponse,
  pricedLine,
} from './fake-hub';

/**
 * Audit A7-04: the open order saved on the terminal is shown to whoever signs in next. Its
 * customer's name, phone and address stay hidden from a person the hub would not show them
 * to (no CUSTOMER_VIEW), as the hub's own answers to that person leave them out.
 */
const CUSTOMER = {
  customerId: '019a4b2c-0000-7000-8000-0000000000c1',
  customerVersion: 1,
  name: 'Dana Whitfield',
  phone: {
    id: '019a4b2c-0000-7000-8000-0000000000c2',
    label: '',
    number: '+15415550123',
    primary: true,
  },
  flags: [],
};

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub().withAuth().withOrders();
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function savedOrderWithCustomer(): Promise<OutboxStore> {
  const outbox = memoryOutbox();
  const base = draftSnapshot({ type: 'PICKUP' }, 2) as unknown as OrderSnapshot;
  const line = {
    lineId: 'l-1',
    itemId: 'breadsticks',
    variantId: 'regular',
    quantity: 1,
    modifiers: [],
  };
  const priced = pricedLine(cassidysMenu('loc_hub'), line, 599);
  const snapshot = {
    ...base,
    customer: CUSTOMER,
    cart: { lines: [line], couponCodes: [], declinedComplimentary: [] },
    quote: { ...base.quote, lines: [priced], subtotalCents: 599, totalCents: 599 },
  } as OrderSnapshot;
  await outbox.saveOpenOrder(localFromSnapshot(snapshot));
  return outbox;
}

async function signInWith(permissions: readonly string[], outbox: OutboxStore): Promise<void> {
  const login = loginResponse();
  const body = login.body as { session: { permissions: readonly string[] } };
  hub.on('POST', '/v1/auth/pin', {
    ...login,
    body: { ...body, session: { ...body.session, permissions } },
  });
  hub.on('GET', '/v1/auth/session', { status: 200, body: { ...PRINCIPAL, permissions } });
  hub.install();
  localStorage.setItem('cassidys.pos.deviceToken', DEVICE_TOKEN);
  render(
    <ToastProvider>
      <Shell outbox={outbox} />
    </ToastProvider>,
  );
  await screen.findByRole('heading', { name: 'Sign in' });
  for (const digit of '1234') fireEvent.click(screen.getByRole('button', { name: digit }));
  await act(() => {
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    return Promise.resolve();
  });
  await screen.findByRole('button', { name: /Finish & pay/ });
}

async function finishSheetText(): Promise<string> {
  fireEvent.click(screen.getByRole('button', { name: /Finish & pay/ }));
  const sheet = await screen.findByRole('dialog', { name: 'Finish & pay' });
  return sheet.textContent;
}

describe('the next person to sign in', () => {
  it('without CUSTOMER_VIEW does not see the saved customer name or phone', async () => {
    const outbox = await savedOrderWithCustomer();
    await signInWith(['ORDER_CREATE', 'ORDER_EDIT', 'PAYMENT_RECORD'], outbox);
    const text = await finishSheetText();
    expect(text).not.toContain('Dana Whitfield');
    expect(text).not.toContain('555-0123');
  });

  it('with CUSTOMER_VIEW still sees them', async () => {
    const outbox = await savedOrderWithCustomer();
    await signInWith(['ORDER_CREATE', 'ORDER_EDIT', 'PAYMENT_RECORD', 'CUSTOMER_VIEW'], outbox);
    const text = await finishSheetText();
    expect(text).toContain('Dana Whitfield');
  });
});
