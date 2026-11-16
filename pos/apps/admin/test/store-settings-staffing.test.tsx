import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { StaffingSetting, StoreSettings } from '@cassidys/contracts';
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
  permissions: [...PRINCIPAL.permissions, 'TIME_MANAGE', 'DELIVERY_RUN_MANAGE'],
};
const PUT_URL = '/v1/store-settings/staffing';
const ORDERS = 'Orders one person handles in an hour';
const FEWEST = 'Fewest people while open';
const WEEKS = 'Weeks of history';

const ROUTE: NonNullable<StoreSettings['routeSuggestions']> = {
  source: 'SAVED',
  revision: 'r-route',
  value: { enabled: true, maxStops: 3, maxSpreadMeters: 2_000, maxWaitMinutes: 6 },
};
function both(staffing: Partial<StaffingSetting> = {}): StoreSettings {
  return {
    routeSuggestions: ROUTE,
    staffing: {
      source: 'SAVED',
      revision: 'r-staffing',
      value: { ordersPerPersonHour: 8, minimumStaff: 2, weeksOfHistory: 6 },
      ...staffing,
    },
  };
}

function withSettings(settings: StoreSettings = both()) {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
    .on('GET', '/v1/store-settings', { status: 200, body: settings });
}

async function openTab() {
  fireEvent.click(await navItem('Settings'));
  await screen.findByRole('heading', { name: 'Settings' });
}
const staffingForm = () => screen.findByRole('form', { name: 'Staffing suggestions' });

describe('Settings tab: staffing suggestions', () => {
  it('shows what is saved, with what the Schedule tab does with it', async () => {
    withSettings().install();
    renderApp();
    await openTab();
    const form = await staffingForm();
    expect(within(form).getByText(/Schedule tab.s staffing panel uses these/)).toBeTruthy();
    const value = (label: string) => within(form).getByLabelText<HTMLInputElement>(label).value;
    expect(value(ORDERS)).toBe('8');
    expect(value(FEWEST)).toBe('2');
    expect(value(WEEKS)).toBe('6');
    // The route suggestions section is there too, in its own form.
    expect(screen.getByRole('form', { name: 'Delivery route suggestions' })).toBeTruthy();
  });

  it('shows only the sections the hub sent', async () => {
    withSettings({ routeSuggestions: ROUTE }).install();
    renderApp();
    await openTab();
    await screen.findByRole('form', { name: 'Delivery route suggestions' });
    expect(screen.queryByRole('form', { name: 'Staffing suggestions' })).toBeNull();
  });

  it('a person with only the staffing right sees only staffing', async () => {
    const { routeSuggestions: _route, ...staffingOnly } = both();
    withSettings(staffingOnly).install();
    renderApp();
    await openTab();
    await staffingForm();
    expect(screen.queryByRole('form', { name: 'Delivery route suggestions' })).toBeNull();
  });

  it('says when what is stored cannot be read', async () => {
    withSettings(both({ source: 'UNREADABLE' })).install();
    renderApp();
    await openTab();
    const form = await staffingForm();
    expect(within(form).getByRole('alert').textContent).toMatch(
      /could not be read, so the Schedule tab uses the defaults/,
    );
  });

  it('refuses a bad value with a plain message by the field, and sends nothing', async () => {
    withSettings().install();
    renderApp();
    await openTab();
    const form = await staffingForm();
    fireEvent.change(within(form).getByLabelText(ORDERS), { target: { value: '0' } });
    fireEvent.change(within(form).getByLabelText(FEWEST), { target: { value: '2.5' } });
    fireEvent.change(within(form).getByLabelText(WEEKS), { target: { value: '27' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect(
      within(form)
        .getAllByRole('alert')
        .map((a) => a.textContent),
    ).toEqual(['From 1 to 100', 'Enter a whole number', 'From 1 to 26']);
    expect(hub.callsTo('PUT', PUT_URL)).toHaveLength(0);
  });

  it('saves; pressing Save twice sends one key; the route section keeps what was typed', async () => {
    withSettings().on('PUT', PUT_URL, (call) => ({
      status: 200,
      body: {
        staffing: savedSection(call.body as StaffingSetting['value']),
      } satisfies StoreSettings,
    }));
    hub.install();
    renderApp();
    await openTab();
    const route = await screen.findByRole('form', { name: 'Delivery route suggestions' });
    fireEvent.change(within(route).getByLabelText('Latitude'), { target: { value: '36.5' } });
    const form = await staffingForm();
    fireEvent.change(within(form).getByLabelText(ORDERS), { target: { value: '12' } });
    fireEvent.change(within(form).getByLabelText(FEWEST), { target: { value: ' 3 ' } });
    const save = within(form).getByRole('button', { name: 'Save' });
    fireEvent.click(save);
    fireEvent.click(save);
    expect((await within(form).findByRole('status')).textContent).toMatch(/^Saved\./);
    const puts = hub.callsTo('PUT', PUT_URL);
    expect(puts).toHaveLength(1);
    expect(puts[0]?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(puts[0]?.body).toEqual({
      ordersPerPersonHour: 12,
      minimumStaff: 3,
      weeksOfHistory: 6,
      expectedRevision: 'r-staffing',
    });
    expect(within(form).getByLabelText<HTMLInputElement>(FEWEST).value).toBe('3');
    // Saving staffing did not touch the other section.
    expect(within(route).getByLabelText<HTMLInputElement>('Latitude').value).toBe('36.5');
    expect(hub.callsTo('PUT', '/v1/store-settings/route-suggestions')).toHaveLength(0);

    // A later save is a new change, with its own key.
    fireEvent.change(within(form).getByLabelText(WEEKS), { target: { value: '10' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', PUT_URL)).toHaveLength(2);
    });
    expect(hub.callsTo('PUT', PUT_URL)[1]?.headers['idempotency-key']).not.toBe(
      puts[0]?.headers['idempotency-key'],
    );
    // ...from the revision the first save answered with.
    expect(hub.callsTo('PUT', PUT_URL)[1]?.body).toMatchObject({ expectedRevision: 'r-saved' });
  });
});

describe('Settings tab: elsewhere', () => {
  it('names where the other settings live, as text', async () => {
    withSettings().install();
    renderApp();
    await openTab();
    const section = await screen.findByRole('region', { name: 'Elsewhere' });
    const text = section.textContent;
    expect(text).toMatch(/Loyalty.*the Loyalty tab/);
    expect(text).toMatch(/Call transcripts.*the AI calls tab/);
    expect(text).toMatch(/Website orders and website delivery.*Web orders list/);
    expect(within(section).queryAllByRole('button')).toHaveLength(0);
    expect(within(section).queryAllByRole('textbox')).toHaveLength(0);
  });
});
