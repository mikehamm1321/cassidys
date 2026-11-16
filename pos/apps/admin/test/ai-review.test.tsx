import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import type { AiOrderReviewDetail, AiOrderReviewList } from '@cassidys/contracts';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { expectAskedAndStay, expectLeavesFreely } from './leave';
import { renderApp, navItem, queryNavItem } from './render';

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
  permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW', 'CUSTOMER_PRIVACY'],
};
const REPORTS_ONLY = { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, 'REPORTS_VIEW'] };
const CHANGED = '019a0000-0000-7000-8000-0000000000d1';
const SAME = '019a0000-0000-7000-8000-0000000000d2';

const row = (orderId: string, over: object) => ({
  orderId,
  externalOrderId: `call-${orderId.slice(-2)}`,
  displayNumber: 12,
  calledAt: '2026-11-11T19:00:00.000Z',
  outcome: 'ACCEPTED_UNCHANGED',
  agentTotalCents: 1797,
  sentTotalCents: 1797,
  discrepancyCounts: {},
  hasTranscript: false,
  ...over,
});
const list = (from: string, to: string): AiOrderReviewList =>
  ({
    from,
    to,
    counts: {
      acceptedUnchanged: 1,
      acceptedChanged: 1,
      rejected: 2,
      cancelledByCaller: 0,
      waiting: 0,
    },
    orders: [
      row(CHANGED, {
        outcome: 'ACCEPTED_CHANGED',
        sentTotalCents: 1797,
        agentTotalCents: 1747,
        discrepancyCounts: { LINE_CHANGED: 1, TOTAL_CHANGED: 1 },
        hasTranscript: true,
      }),
      row(SAME, {}),
    ],
    truncated: false,
  }) as AiOrderReviewList;
const detail: AiOrderReviewDetail = {
  order: row(CHANGED, {
    outcome: 'ACCEPTED_CHANGED',
    agentTotalCents: 1747,
    discrepancyCounts: { LINE_CHANGED: 1, TOTAL_CHANGED: 1 },
    hasTranscript: true,
  }) as AiOrderReviewDetail['order'],
  agentLines: [{ name: 'Breadsticks', size: 'Regular', quantity: 2, options: [] }],
  sentLines: [{ name: 'Breadsticks', size: 'Regular', quantity: 3, options: [] }],
  agentOrderType: 'PICKUP',
  sentOrderType: 'PICKUP',
  discrepancies: [
    {
      kind: 'LINE_CHANGED',
      changes: ['QUANTITY'],
      before: { name: 'Breadsticks', size: 'Regular', quantity: 2, options: [] },
      after: { name: 'Breadsticks', size: 'Regular', quantity: 3, options: [] },
    },
    { kind: 'TOTAL_CHANGED', beforeCents: 1747, afterCents: 1797 },
  ],
  transcript: {
    storedAt: '2026-11-11T19:05:00.000Z',
    deleteAfter: '2026-12-11T19:05:00.000Z',
    lines: [
      { speaker: 'CALLER', text: 'Two breadsticks, my card is [card removed]' },
      { speaker: 'AGENT', text: 'We take payment at pickup.' },
    ],
    removed: { CARD: 1, PHONE: 0, EMAIL: 0, ADDRESS: 0, NUMBER: 0 },
  },
};

function install(principal: object) {
  return hub
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', { status: 200, body: principal })
    .on('GET', '/v1/ai-transcripts/settings', {
      status: 200,
      body: { enabled: false, retentionDays: 30 },
    })
    .on('GET', '/v1/ai-orders/review', (call) => {
      const q = new URL(call.url, 'http://hub').searchParams;
      return { status: 200, body: list(q.get('from') ?? '', q.get('to') ?? '') };
    })
    .on('GET', `/v1/ai-orders/${CHANGED}/review`, { status: 200, body: detail });
}

describe('AI calls tab (M7-T11)', () => {
  it('is a tab only for staff who see reports', async () => {
    hub.withDraft(smallMenu()).withPublished(smallMenu()).install();
    renderApp();
    await navItem('Editor');
    expect(queryNavItem('AI calls')).toBeNull();
  });

  it('shows the counts and the orders, and one order’s changes and redacted transcript', async () => {
    install(REPORTS_ONLY).install();
    renderApp();
    fireEvent.click(await navItem('AI calls'));
    const counts = await screen.findByLabelText('AI order counts');
    expect(counts.textContent).toMatch(/Sent as taken1Sent with changes1Rejected2/);
    const table = await screen.findByRole('table', { name: 'AI orders' });
    const rows = within(table).getAllByRole('row');
    expect(rows[1]?.textContent).toMatch(
      /#12Sent with changes1 changed, 1 total\$17\.47\$17\.97Yes/,
    );
    expect(rows[2]?.textContent).toMatch(/Sent as taken—/);
    // Without CUSTOMER_PRIVACY the setting is shown, not changeable.
    expect((await screen.findByText(/Call transcripts are off/)).textContent).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Change' })).toBeNull();
    // Nothing is read until someone opens an order.
    expect(hub.calls.some((c) => c.url === `/v1/ai-orders/${CHANGED}/review`)).toBe(false);

    const first = rows[1];
    if (first === undefined) throw new Error('no order row');
    fireEvent.click(within(first).getByRole('button', { name: /^Details/ }));
    const details = await screen.findByRole('region', { name: 'AI order details' });
    const changes = await within(details).findByRole('list', { name: 'Changes' });
    expect(changes.textContent).toMatch(
      /Staff changed the quantity: 2 × Regular Breadsticks → 3 × Regular Breadsticks/,
    );
    expect(changes.textContent).toMatch(/Total \$17\.47 → \$17\.97/);
    const transcript = within(details).getByRole('list', { name: 'Call transcript' });
    expect(transcript.textContent).toBe(
      'Caller: Two breadsticks, my card is [card removed]Agent: We take payment at pickup.',
    );
  });

  it('lets a manager with the privacy right switch transcripts on for a number of days', async () => {
    install(MANAGER)
      .on('PUT', '/v1/ai-transcripts/settings', (call) => ({ status: 200, body: call.body }))
      .install();
    renderApp();
    fireEvent.click(await navItem('AI calls'));
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }));
    const form = screen.getByRole('form', { name: 'Change the transcript setting' });
    fireEvent.click(within(form).getByLabelText('Keep call transcripts'));
    fireEvent.change(within(form).getByLabelText(/^Days to keep/), { target: { value: '120' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    expect((await within(form).findByRole('alert')).textContent).toBe(
      'Keep transcripts for 1 to 90 days',
    );
    expect(hub.callsTo('PUT', '/v1/ai-transcripts/settings')).toHaveLength(0);
    fireEvent.change(within(form).getByLabelText(/^Days to keep/), { target: { value: '14' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(hub.callsTo('PUT', '/v1/ai-transcripts/settings')[0]?.body).toEqual({
        enabled: true,
        retentionDays: 14,
      });
    });
  });

  // Backlog 9: the transcript setting being changed joins the shared question.
  it('asks before leaving a changed transcript setting; Cancel and Save ask nothing', async () => {
    install(MANAGER)
      .on('PUT', '/v1/ai-transcripts/settings', (call) => ({ status: 200, body: call.body }))
      .install();
    renderApp();
    fireEvent.click(await navItem('AI calls'));
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }));
    const form = () => screen.getByRole('form', { name: 'Change the transcript setting' });
    fireEvent.change(within(form()).getByLabelText(/^Days to keep/), { target: { value: '14' } });
    await expectAskedAndStay('Editor', 'the call transcript setting');
    expect(within(form()).getByLabelText<HTMLInputElement>(/^Days to keep/).value).toBe('14');
    fireEvent.click(within(form()).getByRole('button', { name: 'Cancel' }));
    await expectLeavesFreely('Editor', 'Menu: Editor');

    fireEvent.click(await navItem('AI calls'));
    fireEvent.click(await screen.findByRole('button', { name: 'Change' }));
    fireEvent.click(within(form()).getByLabelText('Keep call transcripts'));
    fireEvent.click(within(form()).getByRole('button', { name: 'Save' }));
    await waitFor(() => {
      expect(screen.queryByRole('form', { name: 'Change the transcript setting' })).toBeNull();
    });
    await expectLeavesFreely('Editor', 'Menu: Editor');
  });

  it('says why the orders could not be loaded', async () => {
    hub
      .withDraft(smallMenu())
      .withPublished(smallMenu())
      .on('GET', '/v1/auth/session', { status: 200, body: REPORTS_ONLY })
      .on('GET', '/v1/ai-transcripts/settings', {
        status: 200,
        body: { enabled: true, retentionDays: 30 },
      })
      .on(
        'GET',
        '/v1/ai-orders/review',
        envelope(400, 'REVIEW_RANGE_INVALID', 'Choose at most 62 days'),
      )
      .install();
    renderApp();
    fireEvent.click(await navItem('AI calls'));
    expect((await screen.findByRole('alert')).textContent).toMatch(/Choose at most 62 days/);
    expect((await screen.findByText(/kept for 30 days/)).textContent).toBeTruthy();
  });
});
