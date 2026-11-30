import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { UsageReport } from '@cassidys/contracts';
import { UsageSection } from '../src/components/reports/UsageSection';
import {
  matchIngredient,
  parseUsageCsv,
  quantityToMilli,
  readTypedRows,
  type KnownIngredient,
} from '../src/api/report-usage';
import { FakeHub, envelope } from './fake-hub';

/**
 * ADR-0020: the ingredient usage section, and reading a ProfitPlus file into the rows the hub
 * stores. Figures in the fixture are the hub's own (apps/api/test/report-usage-pg.test.ts);
 * the screen only formats them. Every expected text is worked out by hand.
 */
let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const BATCH = '019a0000-0000-7000-8000-0000000000b1';
const MANAGER = '019a0000-0000-7000-8000-0000000000e1';
const QUERY = '?from=2026-11-09&to=2026-11-09';
const known: KnownIngredient[] = [
  { ingredientKey: 'pc_bacon', name: 'Bacon' },
  { ingredientKey: 'sw_bacon', name: 'Bacon' },
  { ingredientKey: 'Cheese', name: 'Cheese' },
  { ingredientKey: 'Dough', name: 'Dough' },
  { ingredientKey: 'mushroom', name: 'Mushroom' },
  { ingredientKey: 'pepperoni', name: 'Pepperoni' },
  { ingredientKey: 'sw_add_turkey', name: 'Turkey' },
];
const usageRow = (ingredientKey: string, name: string, milli: number) => ({
  ingredientKey,
  name,
  theoreticalMilliOunces: milli,
  theoretical24ths: milli * 24,
});

function report(overrides: Partial<UsageReport> = {}): UsageReport {
  return {
    from: '2026-11-09',
    to: '2026-11-09',
    timeZone: 'America/Los_Angeles',
    generatedAt: '2026-11-21T18:00:00.000Z',
    weights: { basis: 'CURRENT', lastSavedAt: '2026-11-20T18:00:00.000Z' },
    usage: [
      usageRow('Dough', 'Dough', 120000),
      usageRow('Cheese', 'Cheese', 48000),
      usageRow('pepperoni', 'Pepperoni', 10550),
      usageRow('sw_add_turkey', 'Turkey', 5500),
    ],
    known,
    coverage: {
      weighedQuantity: 7,
      noWeight: [
        {
          itemId: 'soda_2l',
          itemName: '2 Liter Soda',
          sizeKey: 'regular',
          sizeName: 'Regular',
          quantity: 1,
        },
      ],
      missingWeights: [
        {
          ingredientKey: 'linguica',
          name: 'Linguica',
          itemId: 'pizza_combination',
          itemName: 'Combination',
          sizeKey: 'large',
          sizeName: 'Large',
          quantity: 2,
        },
      ],
    },
    variance: null,
    ...overrides,
  };
}
const withVariance = (): UsageReport =>
  report({
    variance: {
      batchId: BATCH,
      source: 'CSV',
      importedAt: '2026-11-21T18:00:00.000Z',
      importedBy: { employeeId: MANAGER, name: 'Manager' },
      rows: [
        {
          ingredientKey: 'pepperoni',
          name: 'Pepperoni',
          theoreticalMilliOunces: 10550,
          actualMilliOunces: 11550,
          varianceMilliOunces: 1000,
          varianceBps: 948,
          costCentsPerLb: 400,
          varianceCents: 25,
        },
        {
          ingredientKey: 'sw_add_turkey',
          name: 'Turkey',
          theoreticalMilliOunces: 5500,
          actualMilliOunces: 6000,
          varianceMilliOunces: 500,
          varianceBps: 909,
          costCentsPerLb: null,
          varianceCents: null,
        },
        {
          ingredientKey: 'Cheese',
          name: 'Cheese',
          theoreticalMilliOunces: 48000,
          actualMilliOunces: 47000,
          varianceMilliOunces: -1000,
          varianceBps: -208,
          costCentsPerLb: 8,
          varianceCents: -1,
        },
        {
          ingredientKey: 'Dough',
          name: 'Dough',
          theoreticalMilliOunces: 120000,
          actualMilliOunces: null,
          varianceMilliOunces: null,
          varianceBps: null,
          costCentsPerLb: null,
          varianceCents: null,
        },
      ],
      totals: {
        theoreticalMilliOunces: 64050,
        actualMilliOunces: 64550,
        varianceMilliOunces: 500,
        varianceCents: 24,
        unfavourableCents: 25,
        favourableCents: -1,
        costed: 2,
        notCosted: 1,
        notImported: 1,
      },
    },
  });

function show() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(
    <QueryClientProvider client={client}>
      <UsageSection from="2026-11-09" to="2026-11-09" />
    </QueryClientProvider>,
  );
}
const texts = (rows: HTMLElement[]) =>
  rows.map((r) => [...r.querySelectorAll('th, td')].map((c) => c.textContent.trim()));

describe('reading quantities and names', () => {
  it('reads quantities digit by digit into thousandths of an ounce', () => {
    expect(quantityToMilli('12.5', 'oz')).toBe(12500);
    expect(quantityToMilli(' 2.9375 ', 'lb')).toBe(47000); // 2.9375 × 16,000
    expect(quantityToMilli('1,204.5', 'oz')).toBe(1204500);
    expect(quantityToMilli('.5', 'oz')).toBe(500);
    expect(quantityToMilli('0', 'lb')).toBe(0);
    // Finer than a thousandth of an ounce: half up.
    expect(quantityToMilli('1.2345', 'oz')).toBe(1235);
    expect(quantityToMilli('1.2344', 'oz')).toBe(1234);
    expect(quantityToMilli('0.0001', 'lb')).toBe(2); // 1.6
    expect(quantityToMilli('2000000', 'oz')).toBe(2_000_000_000);
    for (const bad of ['', '5.', '-1', '1e3', '12.5.1', 'lots', '1,20', '2000001'])
      expect(quantityToMilli(bad, 'oz'), bad).toBeUndefined();
  });

  it('matches a code first, else exactly one name; never a near match', () => {
    expect(matchIngredient(' PEPPERONI ', known)).toEqual({
      ok: true,
      ingredient: { ingredientKey: 'pepperoni', name: 'Pepperoni' },
    });
    expect(matchIngredient('turkey', known)).toMatchObject({
      ok: true,
      ingredient: { ingredientKey: 'sw_add_turkey' },
    });
    expect(matchIngredient('pc_bacon', known)).toMatchObject({
      ok: true,
      ingredient: { ingredientKey: 'pc_bacon' },
    });
    expect(matchIngredient('Bacon', known)).toEqual({
      ok: false,
      reason: 'More than one ingredient has this name (pc_bacon, sw_bacon): use its code',
    });
    expect(matchIngredient('Pepperonis', known)).toEqual({
      ok: false,
      reason: 'No ingredient in the recipes has this name',
    });
  });

  it('reads a ProfitPlus file: matched rows to save, and every other row with its reason', () => {
    const file = [
      'ingredient,actual_quantity,unit,cost_per_unit',
      'Pepperoni,11.55,oz,0.25',
      ' cheese ,2.9375,LB,3.20',
      'Bacon,1,lb,',
      'pc_bacon,1,lb,',
      'Turkey,6,oz',
      'Napkins,10,oz,',
      'Mushroom,3,kg,',
      'Mushroom,lots,oz,',
      'pepperoni,1,oz,',
      'Mushroom,1.2345,oz,1.234',
      '"Mushroom",".5",oz,"1,204.50"',
      '',
    ].join('\r\n');
    const { matched, problems } = parseUsageCsv(file, known);
    expect(matched).toEqual([
      // 25¢ an ounce is $4.00 a pound.
      {
        line: 2,
        text: 'Pepperoni',
        ingredientKey: 'pepperoni',
        ingredientName: 'Pepperoni',
        actualMilliOunces: 11550,
        costCentsPerLb: 400,
      },
      {
        line: 3,
        text: 'cheese',
        ingredientKey: 'Cheese',
        ingredientName: 'cheese',
        actualMilliOunces: 47000,
        costCentsPerLb: 320,
      },
      {
        line: 5,
        text: 'pc_bacon',
        ingredientKey: 'pc_bacon',
        ingredientName: 'pc_bacon',
        actualMilliOunces: 16000,
        costCentsPerLb: null,
      },
      {
        line: 6,
        text: 'Turkey',
        ingredientKey: 'sw_add_turkey',
        ingredientName: 'Turkey',
        actualMilliOunces: 6000,
        costCentsPerLb: null,
      },
      // $1,204.50 an ounce × 16.
      {
        line: 12,
        text: 'Mushroom',
        ingredientKey: 'mushroom',
        ingredientName: 'Mushroom',
        actualMilliOunces: 500,
        costCentsPerLb: 1_927_200,
      },
    ]);
    expect(problems).toEqual([
      {
        line: 4,
        text: 'Bacon',
        reason: 'More than one ingredient has this name (pc_bacon, sw_bacon): use its code',
      },
      { line: 7, text: 'Napkins', reason: 'No ingredient in the recipes has this name' },
      { line: 8, text: 'Mushroom', reason: 'Unit "kg" is not oz or lb' },
      { line: 9, text: 'Mushroom', reason: 'Quantity "lots" is not an amount like 12.5' },
      { line: 10, text: 'pepperoni', reason: 'The same ingredient as line 2' },
      {
        line: 11,
        text: 'Mushroom',
        reason: 'Cost "1.234": Use at most two digits after the point, like 12.50',
      },
    ]);
  });

  it('a file without the columns is refused whole', () => {
    expect(parseUsageCsv('Item,Qty\nPepperoni,4', known)).toEqual({
      matched: [],
      problems: [
        {
          line: 1,
          text: 'Item,Qty',
          reason:
            'The first row must name the columns ingredient, actual_quantity, unit, cost_per_unit (missing: ingredient, actual_quantity, unit)',
        },
      ],
    });
  });

  it('typed rows are read the same way, under the POS’s name', () => {
    const { matched, problems } = readTypedRows(
      [
        { ingredient: 'Cheese', quantity: '2.5', unit: 'lb', cost: '3.20' },
        { ingredient: '', quantity: '', unit: 'oz', cost: '' },
        { ingredient: 'sw_add_turkey', quantity: 'x', unit: 'oz', cost: '' },
      ],
      known,
    );
    expect(matched).toEqual([
      {
        line: 1,
        text: 'Cheese',
        ingredientKey: 'Cheese',
        ingredientName: 'Cheese',
        actualMilliOunces: 40000,
        costCentsPerLb: 320,
      },
    ]);
    expect(problems).toEqual([
      { line: 3, text: 'Turkey', reason: 'Quantity "x" is not an amount like 12.5' },
    ]);
  });
});

describe('ingredient usage section (ADR-0020)', () => {
  it('shows what the recipes call for, in ounces and pounds, and what is not counted', async () => {
    hub.on('GET', '/v1/reports/usage', { status: 200, body: report() }).install();
    show();
    const table = await screen.findByRole('table', { name: 'Ingredients' });
    expect(texts(within(table).getAllByRole('row'))).toEqual([
      [
        'Ingredient',
        'Recipes call for (oz)',
        '(lb)',
        'ProfitPlus used (oz)',
        'Difference (oz)',
        'Difference %',
        'Difference $',
      ],
      // 120 oz is 7.5 lb; 10.55 oz is 0.659 lb, shown 0.66.
      ['Dough', '120.00', '7.50', '—', '—', '—', '—'],
      ['Cheese', '48.00', '3.00', '—', '—', '—', '—'],
      ['Pepperoni', '10.55', '0.66', '—', '—', '—', '—'],
      ['Turkey', '5.50', '0.34', '—', '—', '—', '—'],
    ]);
    const region = screen.getByRole('region', { name: 'Ingredient usage' });
    expect(region.textContent).toContain(
      'Worked out from the recipe weights as they are today, last changed Nov 20, 2026',
    );
    expect(region.textContent).toContain('Changing a weight changes past dates too.');
    const coverage = within(region).getByLabelText('Not counted in ounces');
    expect(coverage.textContent).toContain('7 items sold had recipe weights.');
    expect([...coverage.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      '2 Liter Soda (Regular): 1 sold, no recipe weights',
      'Linguica on Combination (Large): no weight, 2 sold',
    ]);
    expect(
      screen
        .getAllByRole('button', { name: /^Download .* as CSV$/ })
        .map((b) => b.getAttribute('aria-label')),
    ).toEqual(['Download ingredient usage as CSV']);
    expect(screen.queryByRole('region', { name: 'Most over used, in dollars' })).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'Remove ProfitPlus usage for these dates' }),
    ).toBeNull();
  });

  it('with ProfitPlus usage: the difference in ounces, percent and dollars, and the top over-used', async () => {
    hub.on('GET', '/v1/reports/usage', { status: 200, body: withVariance() }).install();
    show();
    const table = await screen.findByRole('table', { name: 'Ingredients' });
    expect(texts(within(table).getAllByRole('row')).slice(1)).toEqual([
      ['Pepperoni', '10.55', '0.66', '11.55', '+1.00', '+9.48%', '+$0.25'],
      ['Turkey', '5.50', '0.34', '6.00', '+0.50', '+9.09%', '—'],
      ['Cheese', '48.00', '3.00', '47.00', '−1.00', '−2.08%', '-$0.01'],
      ['Dough', '120.00', '7.50', '—', '—', '—', '—'],
      // 64.05 oz is 4.003 lb.
      ['Brought in from ProfitPlus', '64.05', '4.00', '64.55', '+0.50', '', '+$0.24'],
    ]);
    const totals = screen.getByLabelText('Difference from ProfitPlus', { selector: 'dl' });
    const stat = (label: string) =>
      within(totals).getByText(label).parentElement?.textContent ?? '';
    expect(stat('Used more than the recipes')).toBe('Used more than the recipes$0.25');
    expect(stat('Used less than the recipes')).toBe('Used less than the recipes$0.01');
    expect(stat('Difference in dollars')).toBe(
      'Difference in dollars+$0.242 with a cost, 1 without',
    );
    expect(screen.getByRole('region', { name: 'Ingredient usage' }).textContent).toContain(
      '1 ingredient is not in what was brought in: no difference is shown for it.',
    );
    const top = screen.getByRole('list', { name: 'Most over used, in dollars' });
    expect(
      within(top)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Pepperoni$0.25 +1.00 oz']);
    expect(screen.getAllByRole('button', { name: /^Download .* as CSV$/ })).toHaveLength(2);
  });

  it('imports a pasted file: a preview first, then one save that replaces the period', async () => {
    let reads = 0;
    hub
      .on('GET', '/v1/reports/usage', () => {
        reads++;
        return { status: 200, body: report() };
      })
      .on('PUT', '/v1/reports/usage/actuals', (call) => ({
        status: 200,
        body: {
          actuals: {
            from: '2026-11-09',
            to: '2026-11-09',
            batchId: BATCH,
            source: 'CSV',
            importedAt: '2026-11-21T18:00:00.000Z',
            importedBy: { employeeId: MANAGER, name: 'Manager' },
            rows: (call.body as { rows: unknown[] }).rows,
          },
        },
      }))
      .install();
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Import ProfitPlus usage' }));
    const save = screen.getByRole('button', { name: /^Save 0 ingredients/ });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('File contents'), {
      target: {
        value:
          'ingredient,actual_quantity,unit,cost_per_unit\nPepperoni,11.55,oz,0.25\nNapkins,3,oz,\nturkey,0.375,lb,\n',
      },
    });
    const preview = screen.getByRole('table', { name: 'Will be saved' });
    expect(texts(within(preview).getAllByRole('row'))).toEqual([
      ['Line', 'As written', 'Ingredient', 'Used (oz)', 'Cost per lb'],
      ['2', 'Pepperoni', 'pepperoni', '11.55', '$4.00'],
      // 0.375 lb is 6 oz.
      ['4', 'turkey', 'sw_add_turkey', '6.00', '—'],
    ]);
    expect(
      within(screen.getByRole('list', { name: 'Not matched' })).getByRole('listitem').textContent,
    ).toBe('Line 3: Napkins: No ingredient in the recipes has this name');
    fireEvent.click(screen.getByRole('button', { name: 'Save 2 ingredients for 2026-11-09' }));
    expect(await screen.findByText('Saved 2 ingredients for 2026-11-09.')).toBeTruthy();
    const [put] = hub.callsTo('PUT', `/v1/reports/usage/actuals${QUERY}`);
    expect(put?.headers['idempotency-key']).toMatch(/^usage-/);
    expect(put?.body).toEqual({
      source: 'CSV',
      rows: [
        {
          ingredientKey: 'pepperoni',
          ingredientName: 'Pepperoni',
          actualMilliOunces: 11550,
          costCentsPerLb: 400,
        },
        {
          ingredientKey: 'sw_add_turkey',
          ingredientName: 'turkey',
          actualMilliOunces: 6000,
          costCentsPerLb: null,
        },
      ],
    });
    // The report is read again with the new rows.
    await waitFor(() => {
      expect(reads).toBe(2);
    });
  });

  it('typed rows save as TYPED; a refused save says why', async () => {
    hub
      .on('GET', '/v1/reports/usage', { status: 200, body: report() })
      .on(
        'PUT',
        '/v1/reports/usage/actuals',
        envelope(
          422,
          'USAGE_ACTUALS_INVALID',
          'Some rows are not ingredients in the shop’s recipes',
        ),
      )
      .install();
    show();
    fireEvent.click(await screen.findByRole('button', { name: 'Import ProfitPlus usage' }));
    fireEvent.click(screen.getByRole('button', { name: 'Type it in' }));
    fireEvent.change(screen.getByLabelText('Row 1 ingredient'), { target: { value: 'Cheese' } });
    fireEvent.change(screen.getByLabelText('Row 1 used'), { target: { value: '2.5' } });
    fireEvent.change(screen.getByLabelText('Row 1 unit'), { target: { value: 'lb' } });
    fireEvent.change(screen.getByLabelText('Row 1 cost per unit'), { target: { value: '3.20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save 1 ingredient for 2026-11-09' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Could not save:');
    expect(hub.callsTo('PUT', `/v1/reports/usage/actuals${QUERY}`)[0]?.body).toEqual({
      source: 'TYPED',
      rows: [
        {
          ingredientKey: 'Cheese',
          ingredientName: 'Cheese',
          actualMilliOunces: 40000,
          costCentsPerLb: 320,
        },
      ],
    });
  });

  it('removes the ProfitPlus usage for the dates only after asking', async () => {
    hub
      .on('GET', '/v1/reports/usage', { status: 200, body: withVariance() })
      .on('DELETE', '/v1/reports/usage/actuals', { status: 200, body: { deleted: 4 } })
      .install();
    show();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Remove ProfitPlus usage for these dates' }),
    );
    expect(hub.callsTo('DELETE', `/v1/reports/usage/actuals${QUERY}`)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Yes, remove it' }));
    expect(await screen.findByText('ProfitPlus usage for 2026-11-09 removed.')).toBeTruthy();
    expect(hub.callsTo('DELETE', `/v1/reports/usage/actuals${QUERY}`)).toHaveLength(1);
  });

  it('downloads the variance CSV through the hub', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:usage');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    hub
      .on('GET', '/v1/reports/usage', { status: 200, body: withVariance() })
      .on('GET', '/v1/reports/usage/variance.csv', { status: 200, body: 'Ingredient\r\n' })
      .install();
    show();
    fireEvent.click(
      await screen.findByRole('button', { name: 'Download the difference from ProfitPlus as CSV' }),
    );
    await waitFor(() => {
      expect(saved).toEqual(['usage-variance-2026-11-09-to-2026-11-09.csv']);
    });
    expect(hub.callsTo('GET', `/v1/reports/usage/variance.csv${QUERY}`)[0]?.headers['accept']).toBe(
      'text/csv',
    );
  });

  it('shows nothing to someone the hub does not let see it', async () => {
    hub.on('GET', '/v1/reports/usage', envelope(403, 'FORBIDDEN', 'Not allowed')).install();
    const { container } = show();
    await waitFor(() => {
      expect(container.textContent).toBe('');
    });
  });
});
