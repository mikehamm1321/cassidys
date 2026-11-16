import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { SupportTab } from '../src/components/SupportTab';
import { FakeHub, PRINCIPAL, envelope, type FakeResponse } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { navItem, queryNavItem, renderApp } from './render';
import {
  crash,
  crashDetail,
  fixed,
  freeze,
  ID,
  list,
  minutesBefore,
  NOW,
  outbox,
  outboxDetail,
} from './support-fixtures';

const OPEN_URL = '/v1/support/incidents?status=open';
const ALL_URL = '/v1/support/incidents?status=all';
const LIST = '/v1/support/incidents';

let hub: FakeHub;
beforeEach(() => {
  // Only the clock is fixed (6:42 PM at the shop); timers stay real for react-query.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(NOW));
  hub = new FakeHub();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
});

function renderTab(props: { refreshMs?: number } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <SupportTab {...props} />
    </QueryClientProvider>,
  );
}

/** Wraps the installed fake hub: requests to a matching URL fail as if the hub were off. */
function network() {
  const inner = globalThis.fetch;
  const state = { offline: false, hold: undefined as Promise<void> | undefined };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('/v1/support/')) {
      if (state.offline) throw new TypeError('Failed to fetch');
      if (state.hold !== undefined) await state.hold;
    }
    return inner(input, init);
  });
  return state;
}

const rows = () => within(screen.getByRole('list', { name: /problems$/ })).getAllByRole('listitem');
const rowButton = (title: RegExp) => screen.getByRole('button', { name: title });

function withList(body: unknown) {
  return hub.on(
    'GET',
    LIST,
    typeof body === 'function' ? (body as () => FakeResponse) : { status: 200, body },
  );
}

describe('Support tab: who sees it', () => {
  it('is offered only to staff who manage devices, under Shop', async () => {
    hub
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', {
        status: 200,
        body: {
          ...PRINCIPAL,
          permissions: PRINCIPAL.permissions.filter((p) => p !== 'DEVICE_REGISTER'),
        },
      })
      .install();
    renderApp();
    await navItem('Editor');
    expect(queryNavItem('Support')).toBeNull();
    expect(hub.calls.some((c) => c.url.startsWith(LIST))).toBe(false);
  });

  it('opens from the side menu for a manager and loads the open problems', async () => {
    withList(list([crash]))
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .install();
    renderApp();
    const item = await navItem('Support');
    expect(item.closest('[role="group"]')?.getAttribute('aria-label')).toBe('Shop');
    fireEvent.click(item);
    expect(await screen.findByRole('button', { name: /The order screen crashed/ })).toBeTruthy();
    expect(hub.callsTo('GET', OPEN_URL)).toHaveLength(1);
  });
});

describe('Support tab: the list', () => {
  it('shows each problem in plain words, critical open ones first, with the open count', async () => {
    // Deliberately out of order: the screen must still put the critical open ones on top.
    withList(list([fixed, freeze, crash, outbox], 2)).install();
    renderTab();
    await screen.findByRole('list', { name: 'Open problems' });
    expect(rows().map((r) => r.querySelector('.support-row-title')?.textContent)).toEqual([
      'Orders are waiting to sync',
      'The order screen crashed',
      'The kitchen screen stopped responding',
      'The back office crashed',
    ]);
    expect(screen.getByRole('heading', { name: /Support/ }).textContent).toBe('Support2 new');
    const first = rowButton(/The order screen crashed/);
    expect(first.textContent).toBe(
      "CriticalThe order screen crashedCannot read properties of undefined (reading 'priceCents')3 times today on Counter 1 and Counter 2 · last 5 minutes ago (6:37 PM) · POS version 1.4.2New",
    );
    // The error's own words tell two errors on one screen apart; a monitor check has none.
    expect(first.querySelector('.support-row-hint')?.textContent).toBe(crash.detail);
    expect(rowButton(/Orders are waiting/).querySelector('.support-row-hint')).toBeNull();
    expect(first.querySelector('time')?.getAttribute('dateTime')).toBe(crash.lastAt);
    expect(first.querySelector('svg')).not.toBeNull();
    expect(rowButton(/Orders are waiting/).textContent).toBe(
      "CriticalOrders are waiting to syncOnce today, found by the hub's own checks · last 2 minutes ago (6:40 PM)New",
    );
    expect(rowButton(/kitchen screen stopped/).textContent).toBe(
      'WarningThe kitchen screen stopped responding4 times since yesterday on Kitchen screen · last 40 minutes ago (6:02 PM) · Kitchen screen version 1.4.1Seen by Maria',
    );
    expect(rowButton(/back office crashed/).textContent).toMatch(
      /last 2 days ago \(Nov 13, 2026, 6:42 PM\).*Fixed by Sam$/,
    );
  });

  it('shows a loading line, then the empty state for Open', async () => {
    withList(list([])).install();
    const net = network();
    let release: () => void = () => undefined;
    net.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    renderTab();
    expect(screen.getByText('Loading the problems the hub has recorded…')).toBeTruthy();
    release();
    expect((await screen.findByText(/^Nothing needs attention/)).textContent).toBe(
      'Nothing needs attention. The screens and the hub have reported no problems.',
    );
    expect(screen.getByRole('heading', { name: /Support/ }).textContent).toBe('Support');
  });

  it('switches to All, which asks the hub for every problem', async () => {
    withList((): FakeResponse => ({ status: 200, body: list([crash]) })).install();
    renderTab();
    await screen.findByRole('list', { name: 'Open problems' });
    const all = screen.getByRole('button', { name: 'All' });
    expect(all.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(all);
    await screen.findByRole('list', { name: 'All problems' });
    expect(all.getAttribute('aria-pressed')).toBe('true');
    expect(hub.callsTo('GET', ALL_URL)).toHaveLength(1);
  });

  it('keeps the last list, greyed, with when it was loaded, when the hub stops answering', async () => {
    withList(list([crash])).install();
    const net = network();
    renderTab();
    await screen.findByRole('list', { name: 'Open problems' });
    net.offline = true;
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    const notice = await screen.findByText(/Can't reach the hub right now/);
    expect(notice.textContent).toBe(
      "Can't reach the hub right now. Showing what was loaded at 6:42 PM.",
    );
    expect(screen.getByRole('list', { name: 'Open problems' }).className).toContain(
      'support-stale',
    );
    expect(rowButton(/The order screen crashed/)).toBeTruthy();

    net.offline = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => {
      expect(screen.queryByText(/Can't reach the hub/)).toBeNull();
    });
    expect(screen.getByRole('list', { name: 'Open problems' }).className).not.toContain(
      'support-stale',
    );
  });

  it('says plainly when the hub cannot be reached and nothing was loaded yet', async () => {
    withList(list([crash])).install();
    network().offline = true;
    renderTab();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe("Can't reach the hub right now.Try again");
    expect(screen.queryByRole('list', { name: 'Open problems' })).toBeNull();
  });

  it('says the hub sent something it does not understand instead of crashing', async () => {
    withList({
      incidents: [{ id: 'not-a-uuid', title: 'x' }],
      openCount: 1,
      truncated: false,
    }).install();
    renderTab();
    expect((await screen.findByRole('alert')).textContent).toBe(
      'The hub sent something this screen does not understand.Try again',
    );
  });

  it('says why when the hub refuses the list', async () => {
    withList(() => envelope(403, 'FORBIDDEN', 'Not allowed')).install();
    renderTab();
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /Could not load the problems: Not allowed/,
    );
  });
});

describe('Support tab: one problem', () => {
  function install() {
    withList(list([crash, outbox]))
      .on('GET', `${LIST}/${ID.crash}`, { status: 200, body: crashDetail })
      .on('GET', `${LIST}/${ID.outbox}`, { status: 200, body: outboxDetail })
      .install();
  }

  it('opens by keyboard and shows the detail, the times and the history newest first', async () => {
    install();
    const user = userEvent.setup({ advanceTimers: () => undefined });
    renderTab();
    const button = await screen.findByRole('button', { name: /The order screen crashed/ });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    button.focus();
    await user.keyboard('{Enter}');
    const region = await screen.findByRole('region', { name: 'Details: The order screen crashed' });
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(region.querySelector('.support-detail-text')?.textContent).toBe(crash.detail);
    const facts = region.querySelector('.support-facts')?.textContent;
    expect(facts).toBe(
      'First seen5:12 PM (1 hour ago)Last seen6:37 PM (5 minutes ago)How many times3 timesWhereCounter 1, Counter 2',
    );
    const history = await within(region).findByRole('list', { name: 'What happened' });
    expect(
      within(history)
        .getAllByRole('listitem')
        .map((li) => li.firstElementChild?.textContent),
    ).toEqual([
      'Seen again on Counter 2, 2 times',
      "Maria marked it as seen: 'reloaded the terminal'",
      'First seen on Counter 1',
    ]);
    // Space closes it again.
    button.focus();
    await user.keyboard(' ');
    expect(screen.queryByRole('region', { name: /^Details/ })).toBeNull();
  });

  it('keeps the stacks folded under "For the developer", with a Copy button', async () => {
    install();
    const writeText = vi.fn<(text: string) => Promise<void>>(() => Promise.resolve());
    vi.stubGlobal('navigator', { userAgent: navigator.userAgent, clipboard: { writeText } });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /The order screen crashed/ }));
    const region = await screen.findByRole('region', { name: /^Details/ });
    const summary = await within(region).findByText('For the developer');
    const details = summary.closest('details');
    expect(details?.open).toBe(false);
    fireEvent.click(summary);
    expect(details?.open).toBe(true);
    const stack = within(region).getByLabelText('Stack');
    expect(stack.tagName).toBe('PRE');
    expect(stack.tabIndex).toBe(0);
    expect(stack.textContent).toContain('at lineTotal (pricing.ts:41:12)');
    expect(stack.textContent).toContain('Component stack:');
    fireEvent.click(within(region).getByRole('button', { name: 'Copy' }));
    expect(await within(region).findByText('Copied.')).toBeTruthy();
    expect(writeText.mock.calls[0]?.[0]).toContain('TypeError: Cannot read properties');
  });

  it('tells the person to copy by hand when the browser has no clipboard', async () => {
    install();
    vi.stubGlobal('navigator', { userAgent: navigator.userAgent });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /The order screen crashed/ }));
    const region = await screen.findByRole('region', { name: /^Details/ });
    fireEvent.click(await within(region).findByRole('button', { name: 'Copy' }));
    expect(
      within(region).getByText(
        'This browser would not copy it. Select the text above and copy it by hand.',
      ),
    ).toBeTruthy();
  });

  it('marks one as seen with a note, then loads the list again', async () => {
    let acknowledged = false;
    withList(() => ({
      status: 200,
      body: list([
        acknowledged
          ? {
              ...crash,
              status: 'ACKNOWLEDGED',
              acknowledgedBy: 'Maria',
              acknowledgedAt: minutesBefore(0),
            }
          : crash,
      ]),
    }))
      .on('GET', `${LIST}/${ID.crash}`, { status: 200, body: crashDetail })
      .on('POST', `${LIST}/${ID.crash}/acknowledge`, () => {
        acknowledged = true;
        return { status: 200, body: { ...crash, status: 'ACKNOWLEDGED' } };
      })
      .install();
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /The order screen crashed/ }));
    const region = await screen.findByRole('region', { name: /^Details/ });
    fireEvent.click(within(region).getByRole('button', { name: 'Mark as seen' }));
    const form = within(region).getByRole('form', { name: 'Mark as seen' });
    fireEvent.change(within(form).getByLabelText(/^Note/), {
      target: { value: ' reloaded the terminal ' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Mark as seen' }));
    expect(await screen.findByText('Marked as seen: The order screen crashed')).toBeTruthy();
    expect(hub.callsTo('POST', `${LIST}/${ID.crash}/acknowledge`)[0]?.body).toEqual({
      note: 'reloaded the terminal',
    });
    await waitFor(() => {
      expect(rowButton(/The order screen crashed/).textContent).toMatch(/Seen by Maria$/);
    });
    expect(hub.callsTo('GET', OPEN_URL).length).toBeGreaterThanOrEqual(2);
    // Seen: only "Mark as fixed" is left.
    expect(within(region).queryByRole('button', { name: 'Mark as seen' })).toBeNull();
    expect(within(region).getByRole('button', { name: 'Mark as fixed' })).toBeTruthy();
  });

  it('shows the hub’s refusal in plain words and leaves the row and the note as they were', async () => {
    withList(list([crash]))
      .on('GET', `${LIST}/${ID.crash}`, { status: 200, body: crashDetail })
      .on(
        'POST',
        `${LIST}/${ID.crash}/resolve`,
        envelope(409, 'INCIDENT_CHANGED', 'Someone else changed it first'),
      )
      .install();
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /The order screen crashed/ }));
    const region = await screen.findByRole('region', { name: /^Details/ });
    fireEvent.click(within(region).getByRole('button', { name: 'Mark as fixed' }));
    const form = within(region).getByRole('form', { name: 'Mark as fixed' });
    fireEvent.change(within(form).getByLabelText(/^Note/), { target: { value: 'new cable' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Mark as fixed' }));
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'The hub did not accept that: Someone else changed it first',
    );
    expect(within(form).getByLabelText<HTMLTextAreaElement>(/^Note/).value).toBe('new cable');
    expect(rowButton(/The order screen crashed/).textContent).toMatch(/New$/);
    expect(within(form).getByRole('button', { name: 'Mark as fixed' })).toHaveProperty(
      'disabled',
      false,
    );
    expect(hub.callsTo('GET', OPEN_URL)).toHaveLength(1);
  });

  it('says nothing was changed when the hub cannot be reached for an action', async () => {
    install();
    const net = network();
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /The order screen crashed/ }));
    const region = await screen.findByRole('region', { name: /^Details/ });
    fireEvent.click(within(region).getByRole('button', { name: 'Mark as seen' }));
    const form = within(region).getByRole('form', { name: 'Mark as seen' });
    net.offline = true;
    fireEvent.click(within(form).getByRole('button', { name: 'Mark as seen' }));
    expect((await within(form).findByRole('alert')).textContent).toBe(
      "Can't reach the hub right now. Nothing was changed; try again.",
    );
  });

  it('is disabled while sending', async () => {
    install();
    hub.on('POST', `${LIST}/${ID.crash}/acknowledge`, { status: 204 });
    renderTab();
    const net = network();
    fireEvent.click(await screen.findByRole('button', { name: /The order screen crashed/ }));
    const region = await screen.findByRole('region', { name: /^Details/ });
    fireEvent.click(within(region).getByRole('button', { name: 'Mark as seen' }));
    const form = within(region).getByRole('form', { name: 'Mark as seen' });
    let release: () => void = () => undefined;
    net.hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Mark as seen' }));
    const sending = await within(form).findByRole('button', { name: 'Sending…' });
    expect(sending).toHaveProperty('disabled', true);
    expect(within(form).getByLabelText(/^Note/)).toHaveProperty('disabled', true);
    expect(within(form).getByRole('button', { name: 'Cancel' })).toHaveProperty('disabled', true);
    net.hold = undefined;
    release();
    expect(await screen.findByText('Marked as seen: The order screen crashed')).toBeTruthy();
  });

  it('refuses a note over 300 characters and sends an empty note as none', async () => {
    install();
    hub.on('POST', `${LIST}/${ID.outbox}/resolve`, { status: 204 });
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /Orders are waiting/ }));
    const region = await screen.findByRole('region', { name: /^Details: Orders/ });
    // A monitor check clears by itself: the resolve button says so before it is pressed.
    const line = 'This clears by itself when the check passes; mark it fixed only to hide it.';
    expect(within(region).getByText(line)).toBeTruthy();
    fireEvent.click(within(region).getByRole('button', { name: 'Mark as fixed' }));
    const form = within(region).getByRole('form', { name: 'Mark as fixed' });
    expect(within(form).getByText(line)).toBeTruthy();
    const note = within(form).getByLabelText<HTMLTextAreaElement>(/^Note/);
    expect(note.maxLength).toBe(300);
    fireEvent.change(note, { target: { value: 'a'.repeat(301) } });
    expect(within(form).getByText('301 of 300 characters')).toBeTruthy();
    fireEvent.click(within(form).getByRole('button', { name: 'Mark as fixed' }));
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'Keep the note to 300 characters (it has 301).',
    );
    expect(hub.callsTo('POST', `${LIST}/${ID.outbox}/resolve`)).toHaveLength(0);
    fireEvent.change(note, { target: { value: '   ' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Mark as fixed' }));
    await waitFor(() => {
      expect(hub.callsTo('POST', `${LIST}/${ID.outbox}/resolve`)[0]?.body).toEqual({});
    });
  });

  it('puts the focus on the note when a form opens, and back on its button after Cancel', async () => {
    install();
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /The order screen crashed/ }));
    const region = await screen.findByRole('region', { name: /^Details/ });
    fireEvent.click(within(region).getByRole('button', { name: 'Mark as fixed' }));
    const form = within(region).getByRole('form', { name: 'Mark as fixed' });
    expect(document.activeElement).toBe(within(form).getByLabelText(/^Note/));
    fireEvent.click(within(form).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(document.activeElement).toBe(
        within(region).getByRole('button', { name: 'Mark as fixed' }),
      );
    });
    expect(hub.calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('offers no actions on a fixed one', async () => {
    withList(list([fixed]))
      .on('GET', `${LIST}/${ID.fixed}`, {
        status: 200,
        body: { ...fixed, stack: null, componentStack: null, frozenMs: null, history: [] },
      })
      .install();
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /back office crashed/ }));
    const region = await screen.findByRole('region', { name: /^Details/ });
    await within(region).findByText('Nothing recorded yet.');
    expect(within(region).queryByRole('button', { name: /^Mark as/ })).toBeNull();
    expect(within(region).getByText('No stack was sent with this problem.')).toBeTruthy();
  });

  it('says how long a frozen screen stopped responding', async () => {
    withList(list([freeze]))
      .on('GET', `${LIST}/${ID.freeze}`, {
        status: 200,
        body: { ...freeze, stack: null, componentStack: null, frozenMs: 14_000, history: [] },
      })
      .install();
    renderTab();
    fireEvent.click(await screen.findByRole('button', { name: /kitchen screen stopped/ }));
    expect(await screen.findByText('The screen stopped responding for 14 seconds.')).toBeTruthy();
  });
});

describe('Support tab: refreshing by itself', () => {
  it('loads again on a timer while shown, stops while the browser tab is hidden and after leaving', async () => {
    withList(list([crash])).install();
    const view = renderTab({ refreshMs: 40 });
    await waitFor(
      () => {
        expect(hub.callsTo('GET', OPEN_URL).length).toBeGreaterThanOrEqual(3);
      },
      { timeout: 2000 },
    );

    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await new Promise((r) => setTimeout(r, 60));
    const hidden = hub.callsTo('GET', OPEN_URL).length;
    await new Promise((r) => setTimeout(r, 250));
    expect(hub.callsTo('GET', OPEN_URL).length).toBe(hidden);

    act(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => {
      expect(hub.callsTo('GET', OPEN_URL).length).toBeGreaterThan(hidden);
    });

    view.unmount();
    await new Promise((r) => setTimeout(r, 60));
    const gone = hub.callsTo('GET', OPEN_URL).length;
    await new Promise((r) => setTimeout(r, 250));
    expect(hub.callsTo('GET', OPEN_URL).length).toBe(gone);
  });
});
