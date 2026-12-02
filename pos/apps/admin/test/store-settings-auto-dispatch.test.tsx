import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import type { AutoDispatchSetting, StoreSettings } from '@cassidys/contracts';
import { checkAutoDispatchDraft } from '../src/components/settings/AutoDispatchSection';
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

const MANAGER = { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'DELIVERY_RUN_MANAGE'] };
const PUT_URL = '/v1/store-settings/auto-dispatch';
const KITCHEN = 'Minutes the kitchen takes to make an order';
const SPEED = 'Driving speed, km/h in a straight line';
const DOOR = 'Minutes at each door';

const ROUTE: NonNullable<StoreSettings['routeSuggestions']> = {
  source: 'SAVED',
  revision: 'r-route',
  value: { enabled: true, maxStops: 3, maxSpreadMeters: 2_000, maxWaitMinutes: 6 },
};
function both(auto: Partial<AutoDispatchSetting> = {}): StoreSettings {
  return {
    routeSuggestions: ROUTE,
    autoDispatch: {
      source: 'SAVED',
      revision: 'r-auto',
      value: { enabled: true, kitchenMinutes: 15, averageSpeedKmh: 30, minutesPerStop: 3 },
      ...auto,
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
const autoForm = () => screen.findByRole('form', { name: 'Automatic delivery assignment' });

describe('the draft check', () => {
  it('takes whole numbers inside the hub limits and nothing else', () => {
    const draft = {
      enabled: true,
      kitchenMinutes: ' 20 ',
      averageSpeedKmh: '25',
      minutesPerStop: '0',
    };
    expect(checkAutoDispatchDraft(draft)).toEqual({
      ok: true,
      value: { enabled: true, kitchenMinutes: 20, averageSpeedKmh: 25, minutesPerStop: 0 },
    });
    expect(
      checkAutoDispatchDraft({
        ...draft,
        kitchenMinutes: '0',
        averageSpeedKmh: '4',
        minutesPerStop: '31',
      }),
    ).toEqual({
      ok: false,
      problems: {
        kitchenMinutes: 'From 1 to 120',
        averageSpeedKmh: 'From 5 to 100',
        minutesPerStop: 'From 0 to 30',
      },
    });
    expect(checkAutoDispatchDraft({ ...draft, kitchenMinutes: '12.5' })).toEqual({
      ok: false,
      problems: { kitchenMinutes: 'Enter a whole number' },
    });
  });
});

describe('Settings tab: automatic delivery assignment', () => {
  it('shows what is saved and says where the grouping numbers are', async () => {
    withSettings().install();
    renderApp();
    await openTab();
    const form = await autoForm();
    const value = (label: string) => within(form).getByLabelText<HTMLInputElement>(label).value;
    expect(value(KITCHEN)).toBe('15');
    expect(value(SPEED)).toBe('30');
    expect(value(DOOR)).toBe('3');
    expect(
      within(form)
        .getByRole('switch', { name: 'Assign deliveries to drivers automatically' })
        .getAttribute('aria-checked'),
    ).toBe('true');
    expect(within(form).getByText(/route\s+suggestion numbers above/)).toBeTruthy();
  });

  it('is not shown to someone the hub sent no section for', async () => {
    withSettings({ routeSuggestions: ROUTE }).install();
    renderApp();
    await openTab();
    await screen.findByRole('form', { name: 'Delivery route suggestions' });
    expect(screen.queryByRole('form', { name: 'Automatic delivery assignment' })).toBeNull();
  });

  it('says when what is stored cannot be read, and that nothing is assigned meanwhile', async () => {
    withSettings(both({ source: 'UNREADABLE' })).install();
    renderApp();
    await openTab();
    const form = await autoForm();
    expect(within(form).getByRole('alert').textContent).toMatch(
      /could not be read, so nothing is assigned automatically/,
    );
  });

  it('refuses a bad value with a plain message by the field, and sends nothing', async () => {
    withSettings().install();
    renderApp();
    await openTab();
    const form = await autoForm();
    fireEvent.change(within(form).getByLabelText(KITCHEN), { target: { value: '0' } });
    fireEvent.change(within(form).getByLabelText(SPEED), { target: { value: 'fast' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect(
      within(form)
        .getAllByRole('alert')
        .map((a) => a.textContent),
    ).toEqual(['From 1 to 120', 'Enter a whole number']);
    expect(hub.callsTo('PUT', PUT_URL)).toHaveLength(0);
  });

  it('switches it off and saves; pressing Save twice sends one key; the route section is untouched', async () => {
    withSettings().on('PUT', PUT_URL, (call) => ({
      status: 200,
      body: {
        autoDispatch: savedSection(call.body as AutoDispatchSetting['value']),
      } satisfies StoreSettings,
    }));
    hub.install();
    renderApp();
    await openTab();
    const form = await autoForm();
    fireEvent.click(
      within(form).getByRole('switch', { name: 'Assign deliveries to drivers automatically' }),
    );
    fireEvent.change(within(form).getByLabelText(KITCHEN), { target: { value: '20' } });
    const save = within(form).getByRole('button', { name: 'Save' });
    fireEvent.click(save);
    fireEvent.click(save);
    expect((await within(form).findByRole('status')).textContent).toMatch(/^Saved\./);
    const puts = hub.callsTo('PUT', PUT_URL);
    expect(puts).toHaveLength(1);
    expect(puts[0]?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(puts[0]?.body).toEqual({
      enabled: false,
      kitchenMinutes: 20,
      averageSpeedKmh: 30,
      minutesPerStop: 3,
      // The revision the form was filled from.
      expectedRevision: 'r-auto',
    });
    expect(
      within(form)
        .getByRole('switch', { name: 'Assign deliveries to drivers automatically' })
        .getAttribute('aria-checked'),
    ).toBe('false');
    expect(hub.callsTo('PUT', '/v1/store-settings/route-suggestions')).toHaveLength(0);
  });

  it('a failed save says so and is resent with the same key', async () => {
    let calls = 0;
    withSettings().on('PUT', PUT_URL, (call) => {
      calls += 1;
      return calls === 1
        ? { status: 503, body: { error: { code: 'UNAVAILABLE', message: 'Hub is busy' } } }
        : {
            status: 200,
            body: {
              autoDispatch: savedSection(call.body as AutoDispatchSetting['value']),
            } satisfies StoreSettings,
          };
    });
    hub.install();
    renderApp();
    await openTab();
    const form = await autoForm();
    const save = within(form).getByRole('button', { name: 'Save' });
    fireEvent.click(save);
    expect((await within(form).findByRole('alert')).textContent).toMatch(/^Not saved\./);
    fireEvent.click(save);
    expect((await within(form).findByRole('status')).textContent).toMatch(/^Saved\./);
    const puts = hub.callsTo('PUT', PUT_URL);
    expect(puts).toHaveLength(2);
    expect(puts[1]?.headers['idempotency-key']).toBe(puts[0]?.headers['idempotency-key']);
  });
});
