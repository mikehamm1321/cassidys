import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode } from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { EXCEPTIONS_REVIEW_NOTE } from '@cassidys/contracts';
import { ExceptionsSection } from '../src/components/reports/ExceptionsSection';
import { ReportsTab } from '../src/components/ReportsTab';
import { FakeHub, envelope } from './fake-hub';
import { OWNER, withEveryReport } from './report-fixtures';
import { exceptions } from './report-labor-fixtures';
import { SUNDAY, setAddress } from './report-render';

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const FROM = '2026-11-23';
const TO = '2026-11-29';

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <StrictMode>
      <QueryClientProvider client={client}>
        <ExceptionsSection from={FROM} to={TO} />
      </QueryClientProvider>
    </StrictMode>,
  );
}

const serve = (body: unknown = exceptions(FROM, TO)) =>
  hub.on('GET', '/v1/reports/exceptions', { status: 200, body });

const rowWith = (table: HTMLElement, text: string) => {
  const found = within(table)
    .getAllByRole('row')
    .find((r) => r.textContent.includes(text));
  if (found === undefined) throw new Error(`No row with ${text}`);
  return found;
};

async function open() {
  serve().install();
  show();
  return screen.findByRole('region', { name: 'Things to review' });
}

const events = (region: HTMLElement) =>
  within(within(region).getByRole('table', { name: 'Events to review' }))
    .getAllByRole('row')
    .slice(1);

describe('Exceptions: the report', () => {
  it('opens with the review note and a tile for every kind, with its count and amount', async () => {
    const region = await open();
    expect(within(region).getByText(EXCEPTIONS_REVIEW_NOTE)).toBeTruthy();
    expect(hub.calls.map((c) => c.url)).toContain(`/v1/reports/exceptions?from=${FROM}&to=${TO}`);
    const tiles = within(region).getByLabelText('Things to review, by kind').textContent;
    expect(tiles).toContain('Changed after the kitchen got it2$18.00');
    expect(tiles).toContain('Refund2$24.00');
    expect(tiles).toContain('Payment undone1$25.00');
    expect(tiles).toContain('Cancelled after the sale1$41.00');
    // A kind with none says 0 and no amount; No Sale and approvals have no amount at all.
    expect(tiles).toContain('Discount after payment0Payment undone1$25.00');
    expect(tiles).toContain('No Sale5Manager approval used1');
  });

  it('shows each person’s count and rate per 100 orders, and the shop median', async () => {
    const region = await open();
    const table = within(region).getByRole('table', { name: 'Things to review by person' });
    const ana = rowWith(table, 'Ana').textContent;
    // 40 orders; 2 refunds is 5.00 per 100; 4 No Sale is 10.00 per 100.
    expect(ana).toContain('2 · 5.00');
    expect(ana).toContain('4 · 10.00');
    expect(rowWith(table, 'Ben').textContent).toContain('2 · 6.67');
    // The website is a channel, not a person: it shows dashes, never a flag.
    expect(rowWith(table, 'Website').textContent).toBe('Website12' + '—'.repeat(8));
    const median = rowWith(table, 'Shop median per 100 orders');
    expect(median.textContent).toBe(
      'Shop median per 100 orders' + '0.00'.repeat(6) + '4.00' + '0.00',
    );
  });

  it('marks only a person above usual, in words with a mark', async () => {
    const region = await open();
    const table = within(region).getByRole('table', { name: 'Things to review by person' });
    expect(within(table).getAllByText('Above usual')).toHaveLength(1);
    expect(rowWith(table, 'Ana').textContent).toContain('▲ Above usual');
    expect(rowWith(table, 'Ben').textContent).not.toContain('Above usual');
    expect(rowWith(table, 'Eve').textContent).not.toContain('Above usual');
  });

  it('lists every event, newest kinds first as the hub sends them, with order, who and reason', async () => {
    const region = await open();
    expect(events(region)).toHaveLength(12);
    const cancelled = events(region).find((r) => r.textContent.includes('Cancelled'));
    expect(cancelled?.textContent).toContain('Cancelled after the sale · Was completed');
    expect(cancelled?.textContent).toContain('#20');
    expect(cancelled?.textContent).toContain('Ben');
    expect(cancelled?.textContent).toContain('$41.00');
    expect(cancelled?.textContent).toContain('Customer complaint · approved by Eve');
    // An approval reads in words, and has no amount.
    const approval = events(region).find((r) => r.textContent.includes('Manager approval'));
    expect(approval?.textContent).toContain('Remove an item the kitchen had');
    expect(approval?.textContent).toContain('approved by Cass');
    // No Sale: no order and no amount are dashes.
    const noSale = events(region).find((r) => r.textContent.includes('No Sale'));
    expect(noSale?.textContent).toMatch(/No Sale—Ana——$/);
  });

  it('words everything as something to review, never an accusation', async () => {
    const region = await open();
    expect(region.textContent).not.toMatch(/fraud|theft|steal|stole|suspicious|cheat|guilty/i);
    expect(within(region).getByRole('heading', { name: 'Events to review' })).toBeTruthy();
  });
});

describe('Exceptions: filters, notice and downloads', () => {
  it('filters the events by kind and by person, and says when none match', async () => {
    const region = await open();
    const kind = within(region).getByLabelText('Kind');
    fireEvent.change(kind, { target: { value: 'REFUND' } });
    expect(events(region)).toHaveLength(2);
    fireEvent.change(kind, { target: { value: 'NO_SALE' } });
    expect(events(region)).toHaveLength(5);
    fireEvent.change(within(region).getByLabelText('Person'), {
      target: { value: '00000000-0000-7000-8000-00000000000e' },
    });
    expect(events(region)).toHaveLength(1);
    expect(events(region)[0]?.textContent).toContain('Eve');
    // Ben did no No Sale.
    fireEvent.change(within(region).getByLabelText('Person'), {
      target: { value: '019a0000-0000-7000-8000-0000000000b2' },
    });
    expect(within(region).getByText('No events match these filters.')).toBeTruthy();
    // Back to all kinds: Ben's four events.
    fireEvent.change(kind, { target: { value: '' } });
    expect(events(region)).toHaveLength(4);
  });

  it('says when the list is cut short, and not otherwise', async () => {
    const region = await open();
    expect(within(region).queryByText(/Showing .* of .* events/)).toBeNull();
  });

  it('tells how many of how many events are listed when the report is truncated', async () => {
    serve({ ...exceptions(FROM, TO), truncated: true, totalRows: 731 }).install();
    show();
    const region = await screen.findByRole('region', { name: 'Things to review' });
    expect(within(region).getByRole('status').textContent).toBe(
      'Showing 12 of 731 events. The tiles and the table by person count all of them.',
    );
  });

  it('downloads both tables as CSV through the hub', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:exceptions');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    hub
      .on('GET', '/v1/reports/exceptions/rows.csv', { status: 200, body: 'Kind\r\n' })
      .on('GET', '/v1/reports/exceptions/employees.csv', { status: 200, body: 'Person\r\n' });
    const region = await open();
    const buttons = within(region).getAllByRole('button', { name: /^Download .* as CSV$/ });
    expect(buttons.map((b) => b.getAttribute('aria-label'))).toEqual([
      'Download Things to review by person as CSV',
      'Download Events to review as CSV',
    ]);
    for (const b of buttons) fireEvent.click(b);
    await waitFor(() => {
      expect(saved.sort()).toEqual([
        `exceptions-employees-${FROM}-to-${TO}.csv`,
        `exceptions-rows-${FROM}-to-${TO}.csv`,
      ]);
    });
    const urls = hub.calls.map((c) => c.url);
    expect(urls).toContain(`/v1/reports/exceptions/rows.csv?from=${FROM}&to=${TO}`);
    expect(urls).toContain(`/v1/reports/exceptions/employees.csv?from=${FROM}&to=${TO}`);
  });

  it('is left out for someone refused and says when it could not load', async () => {
    hub.on('GET', '/v1/reports/exceptions', envelope(403, 'PERMISSION_DENIED', 'No')).install();
    const refused = show();
    await waitFor(() => {
      expect(screen.queryByText(/Loading/)).toBeNull();
    });
    expect(screen.queryByRole('region', { name: 'Things to review' })).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    refused.unmount();

    hub = new FakeHub();
    hub.on('GET', '/v1/reports/exceptions', envelope(503, 'BROKEN', 'The hub broke')).install();
    show();
    expect((await screen.findByRole('alert')).textContent).toMatch(
      /Could not load things to review/,
    );
  });
});

describe('Exceptions: on the Loss prevention tab', () => {
  it('sits under the sales by employee report', async () => {
    setAddress(`tab=loss&from=${FROM}&to=${TO}`);
    withEveryReport(hub, OWNER).install();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <ReportsTab now={SUNDAY} />
        </QueryClientProvider>
      </StrictMode>,
    );
    const ops = await screen.findByRole('region', { name: 'Sales by employee' });
    const review = await screen.findByRole('region', { name: 'Things to review' });
    expect(ops.compareDocumentPosition(review) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
