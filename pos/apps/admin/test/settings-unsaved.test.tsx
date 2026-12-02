import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { StaffingSetting, StoreSettings } from '@cassidys/contracts';
import { SETTINGS_CHANGED_TEXT } from '../src/components/settings/useSectionSave';
import { FakeHub, PRINCIPAL, envelope, savedSection } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { expectAskedAndStay, expectLeavesFreely } from './leave';
import { renderApp, navItem } from './render';

/**
 * Backlog 9 and 11 for the Settings tab: what is typed in a section joins the shared
 * "Leave without saving?" question until it is saved or put back; a save from a section
 * someone else changed since it was loaded is refused by the hub and the form says so, with
 * Reload, which shows their change.
 */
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
const STAFFING_URL = '/v1/store-settings/staffing';
const ORDERS = 'Orders one person handles in an hour';

function settings(staffing: Partial<StaffingSetting> = {}): StoreSettings {
  return {
    routeSuggestions: {
      source: 'SAVED',
      revision: 'r-route',
      value: { enabled: true, maxStops: 3, maxSpreadMeters: 2_000, maxWaitMinutes: 6 },
    },
    autoDispatch: {
      source: 'SAVED',
      revision: 'r-auto',
      value: { enabled: true, kitchenMinutes: 15, averageSpeedKmh: 30, minutesPerStop: 3 },
    },
    staffing: {
      source: 'SAVED',
      revision: 'r-1',
      value: { ordersPerPersonHour: 8, minimumStaff: 2, weeksOfHistory: 6 },
      ...staffing,
    },
  };
}

function withSettings(body: StoreSettings = settings()) {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
    .on('GET', '/v1/store-settings', { status: 200, body });
}

async function openTab() {
  fireEvent.click(await navItem('Settings'));
  await screen.findByRole('heading', { name: 'Settings' });
}
const form = (name: string) => screen.findByRole('form', { name });

describe('Settings sections and the unsaved-changes question', () => {
  it.each([
    ['Staffing suggestions', ORDERS, '12', 'the staffing settings'],
    ['Delivery route suggestions', 'Farthest apart (km)', '3', 'the route suggestion settings'],
    [
      'Automatic delivery assignment',
      'Minutes at each door',
      '5',
      'the automatic assignment settings',
    ],
  ])(
    '%s: typed asks first, Stay keeps it; put back asks nothing',
    async (name, label, typed, what) => {
      withSettings().install();
      renderApp();
      await openTab();
      const section = await form(name);
      const field = within(section).getByLabelText<HTMLInputElement>(label);
      const before = field.value;
      fireEvent.change(field, { target: { value: typed } });
      await expectAskedAndStay('Editor', what);
      expect(within(await form(name)).getByLabelText<HTMLInputElement>(label).value).toBe(typed);
      // Typed back to what was loaded: nothing to lose.
      fireEvent.change(within(await form(name)).getByLabelText(label), {
        target: { value: before },
      });
      await expectLeavesFreely('Editor', 'Menu: Editor');
    },
  );

  it('after a save, leaving asks nothing', async () => {
    withSettings()
      .on('PUT', STAFFING_URL, (call) => ({
        status: 200,
        body: { staffing: savedSection(call.body as StaffingSetting['value'], 'r-2') },
      }))
      .install();
    renderApp();
    await openTab();
    const section = await form('Staffing suggestions');
    fireEvent.change(within(section).getByLabelText(ORDERS), { target: { value: '12' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }));
    await within(section).findByRole('status');
    await expectLeavesFreely('Editor', 'Menu: Editor');
  });
});

describe('Settings sections: someone else saved first', () => {
  it('says so with Reload; Reload shows their change; the next save sends the new revision', async () => {
    let loads = 0;
    withSettings()
      .on('GET', '/v1/store-settings', () => {
        loads += 1;
        return {
          status: 200,
          body:
            loads === 1
              ? settings()
              : settings({
                  revision: 'r-theirs',
                  value: { ordersPerPersonHour: 9, minimumStaff: 4, weeksOfHistory: 6 },
                }),
        };
      })
      .on('PUT', STAFFING_URL, (call) =>
        (call.body as { expectedRevision?: string }).expectedRevision === 'r-theirs'
          ? {
              status: 200,
              body: { staffing: savedSection(call.body as StaffingSetting['value'], 'r-mine') },
            }
          : envelope(409, 'SETTINGS_CHANGED', 'Changed by someone else', {
              details: { section: 'staffing', actualRevision: 'r-theirs' },
            }),
      )
      .install();
    renderApp();
    await openTab();
    const section = await form('Staffing suggestions');
    fireEvent.change(within(section).getByLabelText(ORDERS), { target: { value: '12' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }));

    const alert = await within(section).findByRole('alert');
    expect(alert.textContent).toContain(SETTINGS_CHANGED_TEXT);
    expect(SETTINGS_CHANGED_TEXT).toBe(
      'Someone else changed these settings after you opened them. Reload to see their changes, then make yours again.',
    );
    expect(hub.callsTo('PUT', STAFFING_URL)[0]?.body).toMatchObject({ expectedRevision: 'r-1' });
    // Nothing was saved, so what was typed is still there (and still unsaved).
    expect(within(section).getByLabelText<HTMLInputElement>(ORDERS).value).toBe('12');
    expect(within(section).getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(
      true,
    );

    fireEvent.click(within(alert).getByRole('button', { name: 'Reload' }));
    await waitFor(() => {
      expect(within(section).getByLabelText<HTMLInputElement>(ORDERS).value).toBe('9');
    });
    expect(within(section).getByLabelText<HTMLInputElement>('Fewest people while open').value).toBe(
      '4',
    );
    expect(within(section).queryByRole('alert')).toBeNull();

    fireEvent.change(within(section).getByLabelText(ORDERS), { target: { value: '12' } });
    fireEvent.click(within(section).getByRole('button', { name: 'Save' }));
    await within(section).findByRole('status');
    expect(hub.callsTo('PUT', STAFFING_URL)[1]?.body).toMatchObject({
      ordersPerPersonHour: 12,
      minimumStaff: 4,
      expectedRevision: 'r-theirs',
    });
  });
});
