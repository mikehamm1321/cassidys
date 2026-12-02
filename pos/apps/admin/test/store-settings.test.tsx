import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { StoreSettings } from '@cassidys/contracts';
import { kmToMeters, metersToKm, positionText } from '../src/api/store-settings';
import { FakeHub, PRINCIPAL, envelope, savedSection } from './fake-hub';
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
const PUT_URL = '/v1/store-settings/route-suggestions';
const SWITCH = 'Suggest runs on the dispatch board';

function stored(over: Partial<StoreSettings['routeSuggestions']> = {}): StoreSettings {
  return {
    routeSuggestions: {
      source: 'SAVED',
      revision: 'r-route',
      value: {
        enabled: true,
        maxStops: 3,
        maxSpreadMeters: 2_000,
        maxWaitMinutes: 6,
        shop: { latitude: 36.974112345, longitude: -122.030794 },
      },
      ...over,
    },
  };
}

function withSettings(settings: StoreSettings = stored()) {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
    .on('GET', '/v1/store-settings', { status: 200, body: settings });
}

async function openTab() {
  fireEvent.click(await navItem('Settings'));
  return screen.findByRole('form', { name: 'Delivery route suggestions' });
}

describe('kilometres and metres', () => {
  it('converts exactly, on the digits', () => {
    expect(kmToMeters('0.5')).toBe(500);
    expect(kmToMeters('2')).toBe(2_000);
    expect(kmToMeters('20')).toBe(20_000);
    expect(kmToMeters(' 1.1 ')).toBe(1_100);
    expect(kmToMeters('.25')).toBe(250);
    expect(kmToMeters('0.0005')).toBeUndefined();
    expect(kmToMeters('two')).toBeUndefined();
    expect(kmToMeters('')).toBeUndefined();
    expect(kmToMeters('-1')).toBeUndefined();
    expect(metersToKm(500)).toBe('0.5');
    expect(metersToKm(2_000)).toBe('2');
    expect(metersToKm(20_000)).toBe('20');
    expect(metersToKm(1_250)).toBe('1.25');
  });

  it('shows a position to 5 places', () => {
    expect(positionText(36.974112345)).toBe('36.97411');
    expect(positionText(-122.030796)).toBe('-122.0308');
    expect(positionText(-0.000001)).toBe('0');
  });
});

describe('Settings tab: delivery route suggestions', () => {
  it('shows what is saved, the position rounded to 5 places and the spread in km', async () => {
    withSettings().install();
    renderApp();
    const form = await openTab();
    expect(within(form).getByText(/suggesting which deliveries to send together/)).toBeTruthy();
    const value = (label: string) => within(form).getByLabelText<HTMLInputElement>(label).value;
    expect(value('Latitude')).toBe('36.97411');
    expect(value('Longitude')).toBe('-122.03079');
    expect(value('Farthest apart (km)')).toBe('2');
    expect(value('Longest wait for a partner (minutes)')).toBe('6');
    expect(value('Most stops in one run')).toBe('3');
    expect(within(form).getByRole('switch', { name: SWITCH }).getAttribute('aria-checked')).toBe(
      'true',
    );
  });

  it('says when what is stored cannot be read', async () => {
    withSettings(stored({ source: 'UNREADABLE' })).install();
    renderApp();
    const form = await openTab();
    expect(within(form).getByRole('alert').textContent).toMatch(/could not be read/);
  });

  it('refuses a bad value with a plain message by the field, and sends nothing', async () => {
    withSettings().install();
    renderApp();
    const form = await openTab();
    fireEvent.change(within(form).getByLabelText('Latitude'), { target: { value: '91' } });
    fireEvent.change(within(form).getByLabelText('Longitude'), { target: { value: 'west' } });
    fireEvent.change(within(form).getByLabelText('Farthest apart (km)'), {
      target: { value: '25' },
    });
    fireEvent.change(within(form).getByLabelText('Longest wait for a partner (minutes)'), {
      target: { value: '4.5' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    const alerts = within(form)
      .getAllByRole('alert')
      .map((a) => a.textContent);
    expect(alerts).toEqual([
      'Latitude is from -90 to 90',
      'Enter a decimal, like -122.03079',
      'From 0.1 to 20 km',
      'Enter whole minutes, like 6',
    ]);
    // One position without the other is refused too.
    fireEvent.change(within(form).getByLabelText('Latitude'), { target: { value: '' } });
    fireEvent.change(within(form).getByLabelText('Longitude'), { target: { value: '-122' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect(within(form).getByText('Enter the latitude too, or leave both blank')).toBeTruthy();
    expect(hub.callsTo('PUT', PUT_URL)).toHaveLength(0);
  });

  it('saves; pressing Save twice sends one key; km becomes exact metres', async () => {
    withSettings().on('PUT', PUT_URL, (call) => ({
      status: 200,
      body: {
        routeSuggestions: savedSection(
          call.body as NonNullable<StoreSettings['routeSuggestions']>['value'],
        ),
      } satisfies StoreSettings,
    }));
    hub.install();
    renderApp();
    const form = await openTab();
    fireEvent.click(within(form).getByRole('switch', { name: SWITCH }));
    fireEvent.change(within(form).getByLabelText('Most stops in one run'), {
      target: { value: '2' },
    });
    fireEvent.change(within(form).getByLabelText('Farthest apart (km)'), {
      target: { value: '0.5' },
    });
    fireEvent.change(within(form).getByLabelText('Latitude'), {
      target: { value: '36.9741234' },
    });
    const save = within(form).getByRole('button', { name: 'Save' });
    fireEvent.click(save);
    fireEvent.click(save);
    expect((await within(form).findByRole('status')).textContent).toMatch(/^Saved\./);
    const puts = hub.callsTo('PUT', PUT_URL);
    expect(puts).toHaveLength(1);
    expect(puts[0]?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
    expect(puts[0]?.body).toEqual({
      enabled: false,
      maxStops: 2,
      maxSpreadMeters: 500,
      maxWaitMinutes: 6,
      // Rounded to 5 places before it is sent.
      shop: { latitude: 36.97412, longitude: -122.03079 },
      expectedRevision: 'r-route',
    });
    const toggle = within(form).getByRole('switch', { name: SWITCH });
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(toggle.textContent).toBe('Suggestions off');

    // A later save is a new change, with its own key.
    fireEvent.change(within(form).getByLabelText('Farthest apart (km)'), {
      target: { value: '20' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', PUT_URL)).toHaveLength(2);
    });
    const second = hub.callsTo('PUT', PUT_URL)[1];
    expect((second?.body as { maxSpreadMeters: number }).maxSpreadMeters).toBe(20_000);
    expect(second?.headers['idempotency-key']).not.toBe(puts[0]?.headers['idempotency-key']);
  });

  it('a blank position is saved as none; a failed save is resent with the same key', async () => {
    let n = 0;
    withSettings().on('PUT', PUT_URL, (call) => {
      n += 1;
      if (n === 1) return envelope(503, 'UNAVAILABLE', 'The hub database is not answering');
      return { status: 200, body: { routeSuggestions: savedSection(call.body as object) } };
    });
    hub.install();
    renderApp();
    const form = await openTab();
    fireEvent.change(within(form).getByLabelText('Latitude'), { target: { value: '' } });
    fireEvent.change(within(form).getByLabelText('Longitude'), { target: { value: ' ' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect((await within(form).findByRole('alert')).textContent).toMatch(/^Not saved\./);
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await within(form).findByRole('status');
    const puts = hub.callsTo('PUT', PUT_URL);
    expect(puts).toHaveLength(2);
    expect(puts[0]?.body).toEqual({
      enabled: true,
      maxStops: 3,
      maxSpreadMeters: 2_000,
      maxWaitMinutes: 6,
      expectedRevision: 'r-route',
    });
    expect(puts[1]?.headers['idempotency-key']).toBe(puts[0]?.headers['idempotency-key']);
  });

  it('shows a plain message and Try again when the settings cannot be loaded', async () => {
    let n = 0;
    withSettings().on('GET', '/v1/store-settings', () => {
      n += 1;
      return n === 1
        ? envelope(403, 'PERMISSION_DENIED', 'Missing permission')
        : { status: 200, body: stored() };
    });
    hub.install();
    renderApp();
    fireEvent.click(await navItem('Settings'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/could not be loaded/);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByRole('form', { name: 'Delivery route suggestions' });
  });
});
