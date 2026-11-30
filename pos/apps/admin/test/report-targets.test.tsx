import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReportTargetsSetting } from '@cassidys/contracts';
import {
  ReportTargetsSection,
  bpsFromPercent,
  percentFromBps,
} from '../src/components/settings/ReportTargetsSection';
import { FakeHub, PRINCIPAL, envelope, type RecordedCall } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { navItem, renderApp } from './render';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const PATH = '/v1/store-settings/report-targets';
const LABOR = 'Labor target (% of net sales)';
const LATE = 'A delivery is late after (minutes, sent to delivered)';
const DAYPARTS = { lunch: '11:00', afternoon: '14:00', dinner: '17:00', late: '21:00' };

function setting(over: Partial<ReportTargetsSetting> = {}): ReportTargetsSetting {
  return {
    source: 'DEFAULT',
    revision: 'r-1',
    value: { laborTargetBps: 2_600, lateDeliveryMinutes: 45, dayparts: DAYPARTS },
    canChangeLaborTarget: false,
    ...over,
  };
}

/** The hub answers a save with what was sent, saved, at a new revision. */
function echo(call: RecordedCall) {
  const { expectedRevision: _r, ...value } = call.body as Record<string, unknown>;
  return {
    status: 200,
    body: { source: 'SAVED', revision: 'r-2', value, canChangeLaborTarget: false },
  };
}

function show(loaded: ReportTargetsSetting | ReturnType<typeof envelope> = setting()) {
  hub.on('GET', PATH, 'status' in loaded ? loaded : { status: 200, body: loaded });
  hub.on('PUT', PATH, echo);
  hub.install();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <ReportTargetsSection />
      </QueryClientProvider>
    </StrictMode>,
  );
}
const form = () => screen.findByRole('form', { name: 'Report targets' });
const input = (label: string) => screen.getByLabelText<HTMLInputElement>(label);
const type = (label: string, value: string) => {
  fireEvent.change(input(label), { target: { value } });
};
const puts = () => hub.calls.filter((c) => c.method === 'PUT' && c.url === PATH);
const save = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
};

describe('percent and basis points', () => {
  it('converts on the digits', () => {
    expect(percentFromBps(2_600)).toBe('26');
    expect(percentFromBps(2_650)).toBe('26.5');
    expect(percentFromBps(2_625)).toBe('26.25');
    expect(percentFromBps(0)).toBe('0');
    expect(bpsFromPercent('26')).toBe(2_600);
    expect(bpsFromPercent(' 26.5 ')).toBe(2_650);
    expect(bpsFromPercent('26.25')).toBe(2_625);
    expect(bpsFromPercent('100')).toBe(10_000);
    expect(bpsFromPercent('26.255')).toBeUndefined();
    expect(bpsFromPercent('-1')).toBeUndefined();
    expect(bpsFromPercent('')).toBeUndefined();
  });
});

describe('Settings: report targets', () => {
  it('a manager: the late minutes and the parts of the day, no labor target; saves them', async () => {
    show();
    await form();
    expect(screen.getByText('Not saved yet: these are the defaults.')).toBeTruthy();
    expect(screen.queryByLabelText(LABOR)).toBeNull();
    expect(input(LATE).value).toBe('45');
    expect(input('Lunch starts at').value).toBe('11:00');
    expect(input('Late starts at').value).toBe('21:00');
    type(LATE, '30');
    type('Dinner starts at', '16:30');
    save();
    expect(await screen.findByText('Saved. The reports use it from now on.')).toBeTruthy();
    const [sent] = puts();
    // The labor target goes back as it was loaded: the manager cannot change it.
    expect(sent?.body).toEqual({
      laborTargetBps: 2_600,
      lateDeliveryMinutes: 30,
      dayparts: { ...DAYPARTS, dinner: '16:30' },
      expectedRevision: 'r-1',
    });
    expect(sent?.headers['idempotency-key']).toMatch(/.+/);
    // What the hub saved is what the form now shows.
    expect(input(LATE).value).toBe('30');
  });

  it('the owner: the labor target as a percent, sent in basis points', async () => {
    show(setting({ canChangeLaborTarget: true, source: 'SAVED' }));
    await form();
    expect(input(LABOR).value).toBe('26');
    type(LABOR, '27.5');
    save();
    await waitFor(() => {
      expect(puts()).toHaveLength(1);
    });
    expect(puts()[0]?.body).toMatchObject({ laborTargetBps: 2_750, lateDeliveryMinutes: 45 });
  });

  it.each([
    [LABOR, '101', 'From 0 to 100'],
    [LABOR, 'twenty', 'Enter a percent such as 26 or 26.5'],
    [LATE, '9', 'From 10 to 180'],
    [LATE, '181', 'From 10 to 180'],
    [LATE, '45.5', 'Enter a whole number of minutes'],
    [LATE, '', 'Enter a whole number of minutes'],
    ['Lunch starts at', '', 'Enter a time such as 11:00'],
  ])('%s "%s" is refused with "%s", sending nothing', async (label, value, problem) => {
    show(setting({ canChangeLaborTarget: true }));
    await form();
    type(label, value);
    save();
    expect((await screen.findByRole('alert')).textContent).toBe(problem);
    expect(puts()).toHaveLength(0);
  });

  it('the parts of the day must start in order from the 4 AM start of the business day', async () => {
    show();
    await form();
    type('Lunch starts at', '15:00');
    save();
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Lunch, afternoon, dinner and late must start in that order, counting from the start of the business day (4 AM).',
    );
    expect(puts()).toHaveLength(0);
    // Late after midnight is still in order: 1 AM comes after 9 PM in the business day.
    type('Lunch starts at', '11:00');
    type('Late starts at', '01:00');
    save();
    await waitFor(() => {
      expect(puts()).toHaveLength(1);
    });
  });

  it('says when a saved value could not be read', async () => {
    show(setting({ source: 'UNREADABLE' }));
    await form();
    expect(screen.getByRole('alert').textContent).toContain('could not be read');
  });

  it('someone else saved first: says so, and Reload shows theirs', async () => {
    show();
    hub.on('PUT', PATH, envelope(409, 'SETTINGS_CHANGED', 'Changed', { details: {} }));
    await form();
    type(LATE, '30');
    save();
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Someone else changed these settings',
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Save' }).disabled).toBe(true);
    hub.on('GET', PATH, {
      status: 200,
      body: setting({
        source: 'SAVED',
        revision: 'r-9',
        value: { laborTargetBps: 2_600, lateDeliveryMinutes: 50, dayparts: DAYPARTS },
      }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => {
      expect(input(LATE).value).toBe('50');
    });
    expect(screen.queryByText(/Someone else changed/)).toBeNull();
  });

  it('a save that failed is sent again with the same key', async () => {
    show();
    hub.on('PUT', PATH, envelope(500, 'INTERNAL', 'Broken'));
    await form();
    type(LATE, '30');
    save();
    expect((await screen.findByRole('alert')).textContent).toBe('Not saved. Broken (INTERNAL)');
    hub.on('PUT', PATH, echo);
    save();
    expect(await screen.findByText('Saved. The reports use it from now on.')).toBeTruthy();
    const [first, second] = puts();
    expect(second?.headers['idempotency-key']).toBe(first?.headers['idempotency-key']);
  });

  it('shows nothing to someone the hub refuses, or a hub without the route', async () => {
    const refused = show(envelope(403, 'PERMISSION_DENIED', 'No'));
    await waitFor(() => {
      expect(refused.container.textContent).toBe('');
    });
    refused.unmount();
    hub = new FakeHub();
    const older = show(envelope(404, 'NOT_FOUND', 'No route'));
    await waitFor(() => {
      expect(older.container.textContent).toBe('');
    });
  });

  it('sits in the Settings tab with the other sections', async () => {
    hub
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', {
        status: 200,
        body: {
          ...PRINCIPAL,
          permissions: [...PRINCIPAL.permissions, 'TIME_MANAGE', 'REPORTS_VIEW'],
        },
      })
      .on('GET', '/v1/store-settings', {
        status: 200,
        body: {
          staffing: {
            source: 'DEFAULT',
            revision: 'r-s',
            value: { ordersPerPersonHour: 8, minimumStaff: 2, weeksOfHistory: 6 },
          },
        },
      })
      .on('GET', PATH, { status: 200, body: setting() })
      .install();
    renderApp();
    fireEvent.click(await navItem('Settings'));
    const targets = await form();
    expect(within(targets).getByLabelText(LATE)).toBeTruthy();
    expect(screen.getByRole('form', { name: 'Staffing suggestions' })).toBeTruthy();
  });
});
