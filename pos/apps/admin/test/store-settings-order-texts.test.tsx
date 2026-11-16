import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { OrderTextsSetting, StoreSettings } from '@cassidys/contracts';
import { FakeHub, PRINCIPAL, savedSection } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp, navItem } from './render';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const MANAGER = {
  ...PRINCIPAL,
  permissions: [...PRINCIPAL.permissions, 'TIME_MANAGE', 'CUSTOMER_PRIVACY'],
};
const PUT_URL = '/v1/store-settings/order-texts';

function texts(over: Partial<OrderTextsSetting> = {}): StoreSettings {
  return {
    staffing: {
      source: 'DEFAULT',
      revision: 'r-staffing',
      value: { ordersPerPersonHour: 8, minimumStaff: 2, weeksOfHistory: 6 },
    },
    orderTexts: {
      source: 'DEFAULT',
      revision: 'r-texts',
      value: { enabled: false },
      provider: 'TWILIO',
      canSwitchOn: true,
      ...over,
    },
  };
}

function withSettings(settings: StoreSettings) {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
    .on('GET', '/v1/store-settings', { status: 200, body: settings });
}

async function openSection() {
  fireEvent.click(await navItem('Settings'));
  return screen.findByRole('form', { name: 'Order texts' });
}

describe('Settings tab: order texts', () => {
  it('says plainly who is texted, what switching off does, and needs a provider', async () => {
    withSettings(texts()).install();
    renderApp();
    const form = await openSection();
    const text = form.textContent;
    expect(text).toMatch(/Texts go only to customers who ticked the box for that order\./);
    expect(text).toMatch(
      /Switching off stops new texts\. Texts already queued still go out within minutes\./,
    );
    expect(text).toMatch(/Nothing is sent while no provider is configured\./);
    expect(text).toMatch(/Order texts are off\./);
    expect(text).toMatch(/Text provider on the hub: Twilio/);
    // The provider is only shown: nothing here to type into.
    expect(within(form).queryAllByRole('textbox')).toHaveLength(0);
  });

  it('names a missing provider', async () => {
    withSettings(texts({ provider: 'NONE' })).install();
    renderApp();
    const form = await openSection();
    expect(form.textContent).toMatch(/Text provider on the hub: None/);
    expect(form.textContent).toMatch(/no text is sent, even when on/);
  });

  it('the owner switches texts on with one press, sent once with its own key', async () => {
    withSettings(texts()).on('PUT', PUT_URL, (call) => ({
      status: 200,
      body: {
        orderTexts: {
          ...savedSection(call.body as OrderTextsSetting['value']),
          provider: 'TWILIO',
          canSwitchOn: true,
        },
      } satisfies StoreSettings,
    }));
    hub.install();
    renderApp();
    const form = await openSection();
    const button = within(form).getByRole('button', { name: 'Switch texts on' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect((await within(form).findByRole('status')).textContent).toBe(
      'Saved. Order texts are on.',
    );
    const puts = hub.callsTo('PUT', PUT_URL);
    expect(puts).toHaveLength(1);
    expect(puts[0]?.body).toEqual({ enabled: true, expectedRevision: 'r-texts' });
    expect(puts[0]?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(within(form).getByText('Order texts are on.')).toBeTruthy();
    expect(within(form).getByRole('button', { name: 'Switch texts off' })).toBeTruthy();
  });

  it('a manager cannot switch texts on: no button, and says who can', async () => {
    withSettings(texts({ canSwitchOn: false })).install();
    renderApp();
    const form = await openSection();
    expect(within(form).queryByRole('button')).toBeNull();
    expect(form.textContent).toMatch(/Only the owner can switch order texts on\./);
  });

  it('a manager can switch texts off', async () => {
    withSettings(texts({ source: 'SAVED', value: { enabled: true }, canSwitchOn: false })).on(
      'PUT',
      PUT_URL,
      {
        status: 200,
        body: {
          orderTexts: {
            source: 'SAVED',
            revision: 'r-off',
            value: { enabled: false },
            provider: 'TWILIO',
            canSwitchOn: false,
          },
        } satisfies StoreSettings,
      },
    );
    hub.install();
    renderApp();
    const form = await openSection();
    fireEvent.click(within(form).getByRole('button', { name: 'Switch texts off' }));
    expect((await within(form).findByRole('status')).textContent).toBe(
      'Saved. Order texts are off.',
    );
    expect(hub.callsTo('PUT', PUT_URL)[0]?.body).toEqual({
      enabled: false,
      expectedRevision: 'r-texts',
    });
    expect(form.textContent).toMatch(/Only the owner can switch order texts on\./);
  });

  it('says when what is stored cannot be read (texts are then off)', async () => {
    withSettings(texts({ source: 'UNREADABLE' })).install();
    renderApp();
    const form = await openSection();
    expect(within(form).getByRole('alert').textContent).toMatch(
      /could not be read, so texts are off/,
    );
  });

  it('a person without the privacy right is not shown the section', async () => {
    const { orderTexts: _texts, ...staffingOnly } = texts();
    withSettings(staffingOnly).install();
    renderApp();
    fireEvent.click(await navItem('Settings'));
    await screen.findByRole('form', { name: 'Staffing suggestions' });
    expect(screen.queryByRole('form', { name: 'Order texts' })).toBeNull();
  });
});
