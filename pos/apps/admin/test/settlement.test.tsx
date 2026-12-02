import { afterEach, expect, it, vi } from 'vitest';
import { fireEvent, screen, within, waitFor } from '@testing-library/react';
import type { SettlementDay, SettlementRange } from '@cassidys/contracts';
import { FakeHub, PRINCIPAL, envelope } from './fake-hub';
import { smallMenu } from './fixtures/menu';
import { expectAskedAndStay, expectLeavesFreely } from './leave';
import { renderApp, navItem, queryNavItem } from './render';

const DATE = '2026-11-02';
const entry = (revision = 1) => ({
  id: `00000000-0000-7000-8000-00000000002${String(revision)}`,
  businessDate: DATE,
  revision,
  source: 'MANUAL' as const,
  fileDigest: null,
  reason: revision === 1 ? null : 'Retyped',
  enteredAt: '2026-11-03T18:00:00.000Z',
  employeeId: '00000000-0000-7000-8000-000000000013',
  employeeName: 'Synthetic manager',
  batches: [
    {
      terminal: 'T1',
      batchRef: '0412',
      salesCount: 10,
      salesCents: 24_764,
      refundsCount: 0,
      refundsCents: 0,
      feesCents: null,
      deposit: null,
    },
  ],
});
const day = (withEntry: boolean): SettlementDay => ({
  businessDate: DATE,
  closed: true,
  pos: { salesCount: 9, salesCents: 22_875, refundsCount: 0, refundsCents: 0 },
  online: { status: 'NOT_AVAILABLE', receivedCents: 0, refundedCents: 0 },
  reconciliation: withEntry
    ? {
        status: 'DIFFERENCES',
        batchTotals: {
          salesCount: 10,
          salesCents: 24_764,
          refundsCount: 0,
          refundsCents: 0,
          netCents: 24_764,
        },
        fees: { status: 'NOT_ENTERED', enteredCents: 0 },
        differences: [
          { kind: 'SALES_COUNT', pos: 9, batch: 10, difference: 1 },
          { kind: 'SALES_CENTS', pos: 22_875, batch: 24_764, difference: 1_889 },
        ],
        deposits: [],
        batchesWithoutDeposit: 1,
      }
    : {
        status: 'NO_BATCH',
        batchTotals: null,
        fees: null,
        differences: [{ kind: 'POS_WITHOUT_BATCH' }],
        deposits: [],
        batchesWithoutDeposit: 0,
      },
  entry: withEntry ? entry() : null,
  history: [],
});
const range = (status: SettlementRange['days'][number]['status']): SettlementRange => ({
  from: '2026-11-01',
  to: DATE,
  days: [
    {
      businessDate: '2026-11-01',
      status: 'NO_ACTIVITY',
      closed: true,
      posSalesCents: 0,
      batchSalesCents: null,
      differences: 0,
      revision: 0,
    },
    {
      businessDate: DATE,
      status,
      closed: true,
      posSalesCents: 22_875,
      batchSalesCents: status === 'NO_BATCH' ? null : 24_764,
      differences: status === 'NO_BATCH' ? 1 : 2,
      revision: status === 'NO_BATCH' ? 0 : 1,
    },
  ],
});
function hub(permissions: string[]) {
  return new FakeHub()
    .withDraft(smallMenu())
    .withPublished(smallMenu())
    .on('GET', '/v1/auth/session', {
      status: 200,
      body: { ...PRINCIPAL, permissions: [...PRINCIPAL.permissions, ...permissions] },
    });
}
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});
const open = async () => {
  renderApp();
  fireEvent.click(await navItem('Card settlement'));
  fireEvent.click(await screen.findByRole('button', { name: `Open ${DATE}` }));
  return screen.findByRole('region', { name: `Settlement for ${DATE}` });
};

it('is hidden without report access', async () => {
  hub([]).install();
  renderApp();
  await navItem('Editor');
  expect(queryNavItem('Card settlement')).toBeNull();
});

it('lists days with status and shows both sides and every difference, read-only without day close', async () => {
  hub(['REPORTS_VIEW'])
    .on('GET', '/v1/settlements', { status: 200, body: range('DIFFERENCES') })
    .on('GET', `/v1/settlements/${DATE}`, { status: 200, body: day(true) })
    .install();
  renderApp();
  fireEvent.click(await navItem('Card settlement'));
  const table = await screen.findByRole('table', { name: 'Settlement days' });
  expect(within(table).getByRole('row', { name: new RegExp(DATE) }).textContent).toContain(
    'Differences',
  );
  expect(within(table).getByRole('row', { name: /2026-11-01/ }).textContent).toContain(
    'Not entered',
  );
  fireEvent.click(screen.getByRole('button', { name: `Open ${DATE}` }));
  const detail = await screen.findByRole('region', { name: `Settlement for ${DATE}` });
  const compared = await within(detail).findByRole('table', { name: 'Credit compared' });
  const sales = within(compared).getByRole('row', { name: /Sales total/ });
  expect(sales.textContent).toContain('$228.75');
  expect(sales.textContent).toContain('$247.64');
  expect(within(compared).getByRole('row', { name: /Online card payments/ }).textContent).toContain(
    'Not available yet',
  );
  const diffs = within(detail).getByRole('list', { name: 'Differences' });
  expect(diffs.textContent).toContain('Sales count: POS 9, processor 10 (+1)');
  expect(diffs.textContent).toContain('Sales total: POS $228.75, processor $247.64 (+$18.89)');
  expect(within(detail).getByText(/Fees: not entered/)).toBeTruthy();
  expect(within(detail).queryByRole('form', { name: 'Enter batches' })).toBeNull();
});

it('enters a batch in exact cents with an idempotency key', async () => {
  const server = hub(['REPORTS_VIEW', 'DAY_CLOSE'])
    .on('GET', '/v1/settlements', { status: 200, body: range('NO_BATCH') })
    .on('GET', `/v1/settlements/${DATE}`, { status: 200, body: day(false) })
    .on('POST', `/v1/settlements/${DATE}`, { status: 201, body: day(true) });
  server.install();
  const detail = await open();
  const form = await within(detail).findByRole('form', { name: 'Enter batches' });
  fireEvent.change(within(form).getByLabelText('Batch 1 terminal'), { target: { value: 'T1' } });
  fireEvent.change(within(form).getByLabelText('Batch 1 batch number'), {
    target: { value: '0412' },
  });
  fireEvent.change(within(form).getByLabelText('Batch 1 sales count'), { target: { value: '10' } });
  // 0.29 * 100 is 28.999... in floating point; the field must give exactly 24764 here and 29 below.
  fireEvent.change(within(form).getByLabelText('Batch 1 sales total'), {
    target: { value: '247.64' },
  });
  fireEvent.change(within(form).getByLabelText('Batch 1 fees'), { target: { value: '0.29' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Save batches' }));
  await within(detail).findByRole('list', { name: 'Differences' });
  const post = server.calls.find((c) => c.method === 'POST');
  expect(post?.headers['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  expect(post?.body).toEqual({
    expectedRevision: 0,
    batches: [
      {
        terminal: 'T1',
        batchRef: '0412',
        salesCount: 10,
        salesCents: 24_764,
        refundsCount: 0,
        refundsCents: 0,
        feesCents: 29,
        deposit: null,
      },
    ],
  });
});

it('asks for a reason before a correction and shows the hub refusal', async () => {
  const server = hub(['REPORTS_VIEW', 'DAY_CLOSE'])
    .on('GET', '/v1/settlements', { status: 200, body: range('DIFFERENCES') })
    .on('GET', `/v1/settlements/${DATE}`, { status: 200, body: day(true) })
    .on(
      'POST',
      `/v1/settlements/${DATE}`,
      envelope(409, 'SETTLEMENT_STALE_REVISION', 'Someone changed this day’s settlement'),
    );
  server.install();
  const detail = await open();
  const form = await within(detail).findByRole('form', { name: 'Enter batches' });
  const save = within(form).getByRole<HTMLButtonElement>('button', { name: 'Save correction' });
  expect(save.disabled).toBe(true);
  fireEvent.change(within(form).getByLabelText('Reason for the correction'), {
    target: { value: 'One sale keyed twice' },
  });
  expect(save.disabled).toBe(false);
  fireEvent.click(save);
  expect((await within(form).findByRole('alert')).textContent).toContain(
    'SETTLEMENT_STALE_REVISION',
  );
  expect(server.calls.find((c) => c.method === 'POST')?.body).toMatchObject({
    expectedRevision: 1,
    reason: 'One sale keyed twice',
  });
});

it('imports a pasted synthetic file and shows the refused line', async () => {
  const server = hub(['REPORTS_VIEW', 'DAY_CLOSE'])
    .on('GET', '/v1/settlements', { status: 200, body: range('NO_BATCH') })
    .on('GET', `/v1/settlements/${DATE}`, { status: 200, body: day(false) })
    .on(
      'POST',
      `/v1/settlements/${DATE}/import`,
      envelope(
        400,
        'SETTLEMENT_IMPORT_REFUSED',
        'Line 3: This looks like a card number. Card numbers are never stored.',
        { details: { line: 3 } },
      ),
    );
  server.install();
  const detail = await open();
  const form = await within(detail).findByRole('form', { name: 'Import a batch file' });
  fireEvent.change(within(form).getByLabelText('File contents'), {
    target: { value: 'business_date,terminal\n' },
  });
  fireEvent.click(within(form).getByRole('button', { name: 'Import file' }));
  expect((await within(form).findByRole('alert')).textContent).toContain('Line 3');
  await waitFor(() => {
    expect(server.calls.find((c) => c.method === 'POST')?.body).toEqual({
      expectedRevision: 0,
      format: 'synthetic-batch-v1',
      csv: 'business_date,terminal\n',
    });
  });
});

it('shows a denial instead of any figures', async () => {
  hub(['REPORTS_VIEW'])
    .on('GET', '/v1/settlements', envelope(403, 'FORBIDDEN', 'Report access removed'))
    .install();
  renderApp();
  fireEvent.click(await navItem('Card settlement'));
  await screen.findByText(/Report access removed/);
  expect(screen.queryByRole('table', { name: 'Settlement days' })).toBeNull();
});

// Backlog 9: what is typed in the batch report joins the shared "Leave without saving?".
it('asks before leaving with batch totals typed; Stay keeps them; after Save it asks nothing', async () => {
  hub(['REPORTS_VIEW', 'DAY_CLOSE'])
    .on('GET', '/v1/settlements', { status: 200, body: range('NO_BATCH') })
    .on('GET', `/v1/settlements/${DATE}`, { status: 200, body: day(false) })
    .on('POST', `/v1/settlements/${DATE}`, { status: 201, body: day(true) })
    .install();
  const detail = await open();
  const form = await within(detail).findByRole('form', { name: 'Enter batches' });
  const total = () => within(form).getByLabelText<HTMLInputElement>('Batch 1 sales total');
  // Text that is not an amount yet is still something typed.
  fireEvent.change(total(), { target: { value: '247.6x' } });
  await expectAskedAndStay('Editor', 'the card settlement for Nov 2');
  expect(total().value).toBe('247.6x');
  // Put back as loaded: nothing to lose.
  fireEvent.change(total(), { target: { value: '0.00' } });
  await expectLeavesFreely('Reports', 'Sales: Reports');
});

it('after the batches are saved, leaving asks nothing', async () => {
  hub(['REPORTS_VIEW', 'DAY_CLOSE'])
    .on('GET', '/v1/settlements', { status: 200, body: range('NO_BATCH') })
    .on('GET', `/v1/settlements/${DATE}`, { status: 200, body: day(false) })
    .on('POST', `/v1/settlements/${DATE}`, { status: 201, body: day(true) })
    .install();
  const detail = await open();
  const form = await within(detail).findByRole('form', { name: 'Enter batches' });
  fireEvent.change(within(form).getByLabelText('Batch 1 sales total'), {
    target: { value: '247.64' },
  });
  fireEvent.click(within(form).getByRole('button', { name: 'Save batches' }));
  await within(detail).findByRole('list', { name: 'Differences' });
  await expectLeavesFreely('Reports', 'Sales: Reports');
});
