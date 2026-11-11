import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { AuditLogDetail, AuditLogEntry, AuditLogPage } from '@cassidys/contracts';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { renderApp } from './render';
import { addDays, businessDate } from '../src/api/reports';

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
  employee: { id: 'e-manager', displayName: 'Manager', roleId: 'MANAGER' },
  permissions: ['MENU_VIEW', 'REPORTS_VIEW', 'CUSTOMER_PRIVACY'],
};
const REPORTS_ONLY = { ...PRINCIPAL, permissions: ['MENU_VIEW', 'REPORTS_VIEW'] };
const OWNER = { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'CUSTOMER_PRIVACY'] };

const MANAGER_ID = '019a0000-0000-7000-8000-0000000000e1';
const id = (n: number) => `019a0000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const entry = (n: number, over: Partial<AuditLogEntry> = {}): AuditLogEntry => ({
  id: id(n),
  occurredAt: '2026-11-11T19:00:00.000000Z',
  action: 'NO_SALE',
  label: 'No sale (drawer opened)',
  employeeId: MANAGER_ID,
  employeeName: 'Sam',
  deviceId: 'd-1',
  deviceName: 'Front counter',
  targetType: null,
  targetId: null,
  reason: null,
  ...over,
});
const REFUND = entry(1, {
  action: 'TENDER_REFUNDED',
  label: 'Payment refunded',
  targetType: 'order',
  targetId: 'o-17',
  reason: 'Burnt pizza',
});
const detail: AuditLogDetail = {
  entry: REFUND,
  details: { amountCents: 1299, customer: { name: 'Dana' } },
  requestId: 'req-1',
  withheld: ['reviewToken'],
};

function install(principal: object, pages: Record<string, AuditLogPage>) {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: principal })
    .on('GET', '/v1/audit', (call) => {
      const cursor = new URL(call.url, 'http://hub').searchParams.get('cursor') ?? '';
      const page = pages[cursor];
      return page === undefined
        ? envelope(400, 'AUDIT_CURSOR_INVALID', 'Start the search again')
        : { status: 200, body: page };
    })
    .on('GET', `/v1/audit/${REFUND.id}`, { status: 200, body: detail });
}
const searches = () => hub.calls.filter((c) => c.url.startsWith('/v1/audit?'));
const query = (url: string) => Object.fromEntries(new URL(url, 'http://hub').searchParams);
const page = (entries: AuditLogEntry[], nextCursor: string | null): AuditLogPage => ({
  from: '2026-11-05',
  to: '2026-11-11',
  entries,
  nextCursor,
});

describe('Activity tab (M6-T10)', () => {
  it('is a tab only for staff with the privacy right', async () => {
    hub
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', { status: 200, body: REPORTS_ONLY })
      .install();
    renderApp();
    await screen.findByRole('tab', { name: 'Editor' });
    expect(screen.queryByRole('tab', { name: 'Activity' })).toBeNull();
  });

  it('lists who did what, loads more, and opens one entry’s details', async () => {
    const first = [REFUND, ...Array.from({ length: 49 }, (_, i) => entry(i + 2))];
    install(MANAGER, {
      '': page(first, 'next-1'),
      'next-1': page([entry(60, { employeeId: null, employeeName: null, deviceName: null })], null),
    }).install();
    renderApp();
    fireEvent.click(await screen.findByRole('tab', { name: 'Activity' }));
    const table = await screen.findByRole('table', { name: 'Activity' });
    const rows = () => within(table).getAllByRole('row');
    expect(rows()).toHaveLength(51);
    expect(rows()[1]?.textContent).toMatch(/Payment refundedSamFront counterorder o-17Burnt pizza/);
    // The list never asked for details.
    expect(hub.calls.some((c) => c.url.startsWith(`/v1/audit/`))).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    await waitFor(() => {
      expect(rows()).toHaveLength(52);
    });
    expect(rows()[51]?.textContent).toMatch(/No sale \(drawer opened\)The system—/);
    expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
    expect(query(searches()[1]?.url ?? '')['cursor']).toBe('next-1');

    const firstRow = rows()[1];
    if (firstRow === undefined) throw new Error('no row');
    fireEvent.click(within(firstRow).getByRole('button', { name: /^Details of Payment refunded/ }));
    const panel = await screen.findByRole('region', { name: 'Activity details' });
    const recorded = await within(panel).findByLabelText('What was recorded');
    expect(recorded.textContent).toBe('amountCents1299customer{"name":"Dana"}');
    expect(within(panel).getByRole('status').textContent).toMatch(/reviewToken/);
    await waitFor(() => {
      expect(document.activeElement?.textContent).toBe('Payment refunded');
    });
    fireEvent.click(within(panel).getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('region', { name: 'Activity details' })).toBeNull();
  });

  it('searches with the chosen filters; staff filters only for the owner', async () => {
    install(MANAGER, { '': page([REFUND], null) }).install();
    renderApp();
    fireEvent.click(await screen.findByRole('tab', { name: 'Activity' }));
    await screen.findByRole('table', { name: 'Activity' });
    const form = screen.getByRole('form', { name: 'Search the activity' });
    const what = within(form).getByLabelText('What');
    expect(within(what).queryByText('All staff changes')).toBeNull();
    expect(within(what).queryByText('Staff name changed')).toBeNull();
    fireEvent.change(what, { target: { value: 'TENDER_*' } });
    // People come from the results (a manager cannot list staff).
    fireEvent.change(within(form).getByLabelText('Who'), { target: { value: MANAGER_ID } });
    fireEvent.change(within(form).getByLabelText('About'), { target: { value: 'order' } });
    fireEvent.change(within(form).getByLabelText('Id (optional)'), {
      target: { value: ' o-17 ' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Search' }));
    await waitFor(() => {
      expect(searches()).toHaveLength(2);
    });
    const today = businessDate(new Date());
    expect(query(searches()[1]?.url ?? '')).toEqual({
      from: addDays(today, -6),
      to: today,
      action: 'TENDER_*',
      employeeId: MANAGER_ID,
      targetType: 'order',
      targetId: 'o-17',
    });
  });

  it('refuses more than 62 days before asking the hub, and says why the hub refused', async () => {
    install(OWNER, {}).install();
    renderApp();
    fireEvent.click(await screen.findByRole('tab', { name: 'Activity' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Start the search again/);
    const form = screen.getByRole('form', { name: 'Search the activity' });
    expect(within(within(form).getByLabelText('What')).getByText('All staff changes')).toBeTruthy();
    const today = businessDate(new Date());
    fireEvent.change(within(form).getByLabelText('From'), {
      target: { value: addDays(today, -62) },
    });
    expect(screen.getByText('Choose at most 62 days.')).toBeTruthy();
    expect(within(form).getByRole('button', { name: 'Search' })).toHaveProperty('disabled', true);
  });
});
