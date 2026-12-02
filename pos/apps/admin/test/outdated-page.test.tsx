import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, within } from '@testing-library/react';
import { StoreSettingsSchema, type StoreSettings } from '@cassidys/contracts';
import { describeError } from '../src/state/useMenuEditor';
import { page, resetPageOutdated, UNREADABLE_ANSWER } from '../src/state/outdatedPage';
import { FakeHub, PRINCIPAL } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp, navItem } from './render';

/**
 * Quality review 2026-11-15, left after wave 25: a back-office page left open across an
 * upgrade showed a parse error on its next settings save (and "Not saved", though the hub
 * had saved it) until it was reloaded.
 */
let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  // After, not before: the first test below sees the page as it really starts.
  resetPageOutdated();
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const MANAGER = { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'DELIVERY_RUN_MANAGE'] };
const SETTINGS: StoreSettings = {
  autoDispatch: {
    source: 'SAVED',
    revision: 'r-auto',
    value: { enabled: true, kitchenMinutes: 15, averageSpeedKmh: 30, minutesPerStop: 3 },
  },
};
/** What a newer hub might send back: a kind of answer this page's check does not know. */
const FROM_A_NEWER_HUB = {
  autoDispatch: {
    source: 'SET_BY_A_NEWER_HUB',
    revision: 'r-new',
    value: { enabled: true, kitchenMinutes: 20, averageSpeedKmh: 30, minutesPerStop: 3 },
  },
};
const PARSE_NOISE = /invalid_type|invalid_value|expected|"path"|\[\s*\{/;

describe('an answer this page is too old to read', () => {
  it('a page that can read its answers shows no such banner', async () => {
    hub
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
      .on('GET', '/v1/store-settings', { status: 200, body: SETTINGS });
    hub.install();
    renderApp();
    fireEvent.click(await navItem('Settings'));
    await screen.findByRole('form', { name: 'Automatic delivery assignment' });
    expect(screen.queryByText('Saved, but this page is older than the hub.')).toBeNull();
  });

  it('is put in plain words wherever an error is described, never as the parse error', () => {
    let thrown: unknown;
    try {
      StoreSettingsSchema.parse(FROM_A_NEWER_HUB);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect(describeError(thrown)).toBe(UNREADABLE_ANSWER);
    expect(UNREADABLE_ANSWER).not.toMatch(PARSE_NOISE);
    // Any other error keeps its own words.
    expect(describeError(new Error('The printer is on fire'))).toBe('The printer is on fire');
  });

  it('after a settings save: says Saved, says to reload the page, and reloads it on the button', async () => {
    hub
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', { status: 200, body: MANAGER })
      .on('GET', '/v1/store-settings', { status: 200, body: SETTINGS })
      .on('PUT', '/v1/store-settings/auto-dispatch', { status: 200, body: FROM_A_NEWER_HUB });
    hub.install();
    const reload = vi.spyOn(page, 'reload').mockImplementation(() => undefined);
    renderApp();
    fireEvent.click(await navItem('Settings'));
    const form = await screen.findByRole('form', { name: 'Automatic delivery assignment' });
    fireEvent.change(within(form).getByLabelText('Minutes the kitchen takes to make an order'), {
      target: { value: '20' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));

    // The hub saved it (it answered 200): the form says so, and never "Not saved".
    expect((await within(form).findByRole('status')).textContent).toMatch(/^Saved\./);
    expect(within(form).queryByText(/Not saved/)).toBeNull();
    const banner = await screen.findByText('Saved, but this page is older than the hub.');
    const alert = banner.closest<HTMLElement>('[role="alert"]');
    if (alert === null) throw new Error('the banner is not an alert');
    expect(alert.textContent).toMatch(/The hub was upgraded after this page was opened/);
    expect(document.body.textContent).not.toMatch(PARSE_NOISE);
    expect(hub.callsTo('PUT', '/v1/store-settings/auto-dispatch')).toHaveLength(1);

    fireEvent.click(within(alert).getByRole('button', { name: 'Reload this page' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });
});
