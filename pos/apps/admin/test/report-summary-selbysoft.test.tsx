import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import { SummaryReportSchema, type SummaryReport } from '@cassidys/contracts';
import { FakeHub, envelope } from './fake-hub';
import { MANAGER, summary, withEveryReport } from './report-fixtures';
import { renderReports, setAddress } from './report-render';

/**
 * RPT-S1/S2 (owner, 2026-12-01): the Menu tab shows what SelbySoft's Business Summary Recap
 * shows: each menu group by order type and by size with its average price, each topping's
 * charge and its menu groups and sizes, and the other choices. Every figure below is the
 * hub's, worked out by hand for a day of three pizzas and a side:
 * - pickup at the counter: a Large Combination ($44.51) and a Large Combination with half
 *   pepperoni added ($44.52, $1.50 of it the pepperoni), and Garlic Twists (Large) with ranch
 *   ($29.28, $0.75 of it the ranch);
 * - delivery: a Large Pan Combination with black olives in its recipe ($29.28);
 * so Specialty Pizzas is 3 units, $118.31 (average $39.44, rounded half up from $39.4367).
 */
const DAY = '2026-11-23';

function selbysoft(): SummaryReport {
  const base = summary(DAY, DAY);
  return SummaryReportSchema.parse({
    ...base,
    groups: [
      {
        categoryId: 'specialty_pizza',
        name: 'Specialty Pizzas',
        units: 3,
        unitShareBps: 7500,
        netCents: 11831,
        shareBps: 8016,
        averagePriceCents: 3944,
        byType: [
          {
            fulfillmentType: 'PICKUP',
            units: 2,
            unitShareBps: 6667,
            netCents: 8903,
            shareBps: 7525,
            averagePriceCents: 4452,
          },
          {
            fulfillmentType: 'DELIVERY',
            units: 1,
            unitShareBps: 3333,
            netCents: 2928,
            shareBps: 2475,
            averagePriceCents: 2928,
          },
          {
            fulfillmentType: 'DINE_IN',
            units: 0,
            unitShareBps: 0,
            netCents: 0,
            shareBps: 0,
            averagePriceCents: 0,
          },
        ],
        sizes: [
          {
            key: 'size:large',
            name: 'Large',
            units: 2,
            unitShareBps: 6667,
            netCents: 8903,
            shareBps: 7525,
            averagePriceCents: 4452,
          },
          {
            key: 'size:large:pan',
            name: 'Large Pan',
            units: 1,
            unitShareBps: 3333,
            netCents: 2928,
            shareBps: 2475,
            averagePriceCents: 2928,
          },
        ],
      },
      {
        categoryId: 'sides',
        name: 'Sides',
        units: 1,
        unitShareBps: 2500,
        netCents: 2928,
        shareBps: 1984,
        averagePriceCents: 2928,
        byType: [
          {
            fulfillmentType: 'PICKUP',
            units: 1,
            unitShareBps: 10_000,
            netCents: 2928,
            shareBps: 10_000,
            averagePriceCents: 2928,
          },
          {
            fulfillmentType: 'DELIVERY',
            units: 0,
            unitShareBps: 0,
            netCents: 0,
            shareBps: 0,
            averagePriceCents: 0,
          },
          {
            fulfillmentType: 'DINE_IN',
            units: 0,
            unitShareBps: 0,
            netCents: 0,
            shareBps: 0,
            averagePriceCents: 0,
          },
        ],
        sizes: [
          {
            key: 'item:garlic_twists:large',
            name: 'Garlic Twists (Large)',
            units: 1,
            unitShareBps: 10_000,
            netCents: 2928,
            shareBps: 10_000,
            averagePriceCents: 2928,
          },
        ],
      },
    ],
    ingredients: [
      {
        modifierId: 'pepperoni',
        name: 'Pepperoni',
        timesTwelfths: 30,
        recipeTwelfths: 24,
        addedTwelfths: 6,
        extraTwelfths: 0,
        lightTwelfths: 0,
        removedTwelfths: 0,
        chargedCents: 150,
        groups: [
          {
            categoryId: 'specialty_pizza',
            name: 'Specialty Pizzas',
            timesTwelfths: 30,
            chargedCents: 150,
            sizes: [
              { key: 'size:large', name: 'Large', timesTwelfths: 18, chargedCents: 150 },
              { key: 'size:large:pan', name: 'Large Pan', timesTwelfths: 12, chargedCents: 0 },
            ],
          },
        ],
      },
      {
        modifierId: 'black_olives',
        name: 'Black Olives',
        timesTwelfths: 6,
        recipeTwelfths: 6,
        addedTwelfths: 0,
        extraTwelfths: 0,
        lightTwelfths: 0,
        removedTwelfths: 0,
        chargedCents: 0,
        groups: [
          {
            categoryId: 'specialty_pizza',
            name: 'Specialty Pizzas',
            timesTwelfths: 6,
            chargedCents: 0,
            sizes: [
              { key: 'size:large:pan', name: 'Large Pan', timesTwelfths: 6, chargedCents: 0 },
            ],
          },
        ],
      },
    ],
    choices: [
      {
        modifierId: 'crust_regular',
        name: 'Regular Crust',
        timesTwelfths: 24,
        defaultTwelfths: 24,
        removedTwelfths: 0,
        chargedCents: 0,
        groups: [
          {
            categoryId: 'specialty_pizza',
            name: 'Specialty Pizzas',
            timesTwelfths: 24,
            chargedCents: 0,
            sizes: [{ key: 'size:large', name: 'Large', timesTwelfths: 24, chargedCents: 0 }],
          },
        ],
      },
      {
        modifierId: 'dressing_ranch',
        name: 'Ranch',
        timesTwelfths: 12,
        defaultTwelfths: 0,
        removedTwelfths: 0,
        chargedCents: 75,
        groups: [
          {
            categoryId: 'sides',
            name: 'Sides',
            timesTwelfths: 12,
            chargedCents: 75,
            sizes: [
              {
                key: 'item:garlic_twists:large',
                name: 'Garlic Twists (Large)',
                timesTwelfths: 12,
                chargedCents: 75,
              },
            ],
          },
        ],
      },
      {
        // "No mayo": taken off only, so nothing to open.
        modifierId: 'mayo',
        name: 'Mayo',
        timesTwelfths: 0,
        defaultTwelfths: 0,
        removedTwelfths: 12,
        chargedCents: 0,
        groups: [],
      },
    ],
  });
}

let hub: FakeHub;
beforeEach(() => {
  hub = new FakeHub();
  setAddress(`tab=menu&from=${DAY}&to=${DAY}`);
});
afterEach(() => {
  delete (globalThis as { fetch?: unknown }).fetch;
  vi.restoreAllMocks();
});

const texts = (rows: HTMLElement[]) =>
  rows.map((r) =>
    [...r.querySelectorAll(':scope > th, :scope > td')].map((c) => c.textContent.trim()),
  );
/** A table's rows as text (header rows too), only the rows of that table. */
const tableRows = (table: HTMLElement) =>
  texts([...table.querySelectorAll<HTMLElement>(':scope > thead > tr, :scope > tbody > tr')]);
/** The main table of a panel (its first table), without the breakdown rows. */
const mainRows = (panel: HTMLElement) => {
  const table = within(panel).getAllByRole('table')[0];
  if (table === undefined) throw new Error('No table');
  return texts(
    [...table.querySelectorAll<HTMLElement>(':scope > thead > tr, :scope > tbody > tr')].filter(
      (r) => !r.classList.contains('summary-detail'),
    ),
  );
};

async function openMenu(report: SummaryReport = selbysoft()) {
  withEveryReport(hub, MANAGER)
    .on('GET', '/v1/reports/summary', { status: 200, body: report })
    .install();
  renderReports();
  return screen.findByRole('region', { name: 'Menu groups' });
}

describe('menu groups by order type and size (RPT-S1)', () => {
  it('adds the average price, and each group opens to its order types and sizes', async () => {
    const groups = await openMenu();
    expect(mainRows(groups)).toEqual([
      ['Menu group', 'Units', 'Share of units', 'Net sales', 'Share of sales', 'Average price'],
      ['Specialty Pizzas', '3', '75.0%', '$118.31', '80.2%', '$39.44'],
      ['Sides', '1', '25.0%', '$29.28', '19.8%', '$29.28'],
    ]);
    // Closed: the breakdown is in the page (for paper) but hidden.
    expect(
      within(groups).queryByRole('table', { name: 'Specialty Pizzas by order type' }),
    ).toBeNull();
    const open = within(groups).getByRole('button', { name: 'Specialty Pizzas' });
    expect(open.getAttribute('aria-expanded')).toBe('false');
    const detail = document.getElementById(open.getAttribute('aria-controls') ?? '');
    expect(detail?.hasAttribute('hidden')).toBe(true);

    fireEvent.click(open);
    expect(open.getAttribute('aria-expanded')).toBe('true');
    expect(detail?.hasAttribute('hidden')).toBe(false);
    const types = within(groups).getByRole('table', { name: 'Specialty Pizzas by order type' });
    expect(tableRows(types)).toEqual([
      [
        'Order type',
        'Units',
        'Share of the group’s units',
        'Net sales',
        'Share of the group’s sales',
        'Average price',
      ],
      ['Pickup', '2', '66.7%', '$89.03', '75.3%', '$44.52'],
      ['Delivery', '1', '33.3%', '$29.28', '24.8%', '$29.28'],
      // Always listed; nothing sold, so no average.
      ['Dine-in', '0', '0.0%', '$0.00', '0.0%', '—'],
    ]);
    const sizes = within(groups).getByRole('table', { name: 'Specialty Pizzas by size' });
    expect(tableRows(sizes).slice(1)).toEqual([
      ['Large', '2', '66.7%', '$89.03', '75.3%', '$44.52'],
      ['Large Pan', '1', '33.3%', '$29.28', '24.8%', '$29.28'],
    ]);
    // Only the group opened shows its breakdown.
    expect(within(groups).queryByRole('table', { name: 'Sides by size' })).toBeNull();
    fireEvent.click(within(groups).getByRole('button', { name: 'Sides' }));
    expect(
      tableRows(within(groups).getByRole('table', { name: 'Sides by size' })).slice(1),
    ).toEqual([['Garlic Twists (Large)', '1', '100.0%', '$29.28', '100.0%', '$29.28']]);

    // Closing hides it again.
    fireEvent.click(open);
    expect(open.getAttribute('aria-expanded')).toBe('false');
    expect(
      within(groups).queryByRole('table', { name: 'Specialty Pizzas by order type' }),
    ).toBeNull();
  });

  it('keeps each group with its breakdown when the table is sorted', async () => {
    const groups = await openMenu();
    fireEvent.click(within(groups).getByRole('button', { name: 'Average price' }));
    expect(mainRows(groups).map((r) => r[0])).toEqual(['Menu group', 'Specialty Pizzas', 'Sides']);
    fireEvent.click(within(groups).getByRole('button', { name: 'Average price' }));
    expect(mainRows(groups).map((r) => r[0])).toEqual(['Menu group', 'Sides', 'Specialty Pizzas']);
    fireEvent.click(within(groups).getByRole('button', { name: 'Sides' }));
    const body = within(groups).getAllByRole('table')[0]?.querySelector('tbody');
    // Sides, its breakdown, then Specialty Pizzas and its (hidden) breakdown.
    expect(
      [...(body?.children ?? [])].map((r) => r.className || r.textContent.slice(0, 5)),
    ).toEqual(['Sides', 'summary-detail', 'Speci', 'summary-detail']);
  });
});

describe('toppings and other choices (RPT-S2)', () => {
  it('adds what was charged for each topping, and opens it to its menu groups and sizes', async () => {
    await openMenu();
    const toppings = screen.getByRole('region', { name: 'Toppings' });
    expect(mainRows(toppings)).toEqual([
      [
        'Topping',
        'Times',
        'In a recipe',
        'Added by the customer',
        'Extra',
        'Light',
        'Removed',
        'Charged',
      ],
      // Counts in twelfths shown as whole pizzas, as before; nothing charged is a dash.
      ['Pepperoni', '2.5', '2', '0.5', '—', '—', '—', '$1.50'],
      ['Black Olives', '0.5', '0.5', '—', '—', '—', '—', '—'],
    ]);
    fireEvent.click(within(toppings).getByRole('button', { name: 'Pepperoni' }));
    const detail = within(toppings).getByRole('table', {
      name: 'Pepperoni by menu group and size',
    });
    expect(tableRows(detail)).toEqual([
      ['Menu group and size', 'Times', 'Charged'],
      ['Specialty Pizzas', '2.5', '$1.50'],
      ['Large', '1.5', '$1.50'],
      ['Large Pan', '1', '—'],
    ]);
    // A size row sits under its group.
    expect(detail.querySelectorAll('tr.summary-subsize')).toHaveLength(2);
    expect(
      within(toppings).queryByRole('table', { name: 'Black Olives by menu group and size' }),
    ).toBeNull();
  });

  it('lists the other choices with what came with the item, what was taken off and charged', async () => {
    await openMenu();
    const choices = screen.getByRole('region', { name: 'Other choices' });
    expect(mainRows(choices)).toEqual([
      ['Choice', 'Times', 'Came with it', 'Taken off', 'Charged'],
      ['Regular Crust', '2', '2', '—', '—'],
      ['Ranch', '1', '—', '—', '$0.75'],
      ['Mayo', '—', '—', '1', '—'],
    ]);
    // A choice only ever taken off has nothing to open.
    expect(within(choices).queryByRole('button', { name: 'Mayo' })).toBeNull();
    fireEvent.click(within(choices).getByRole('button', { name: 'Ranch' }));
    expect(
      tableRows(within(choices).getByRole('table', { name: 'Ranch by menu group and size' })),
    ).toEqual([
      ['Menu group and size', 'Times', 'Charged'],
      ['Sides', '1', '$0.75'],
      ['Garlic Twists (Large)', '1', '$0.75'],
    ]);
    // After the toppings, before the items.
    const panels = screen
      .getAllByRole('region')
      .map((r) => r.getAttribute('aria-labelledby') ?? '')
      .map((id) => document.getElementById(id)?.textContent);
    expect(panels.indexOf('Other choices')).toBe(panels.indexOf('Toppings') + 1);
    expect(panels.indexOf('Items')).toBe(panels.indexOf('Other choices') + 1);
  });
});

describe('the new CSV files (RPT-S1/S2)', () => {
  it('offers each breakdown as its own file from the hub', async () => {
    const saved: string[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => 'blob:summary');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      saved.push(this.download);
    });
    for (const file of ['menu-group-types', 'menu-group-sizes', 'ingredient-sizes'])
      hub.on('GET', `/v1/reports/summary/${file}.csv`, { status: 200, body: 'Menu group\r\n' });
    hub.on('GET', '/v1/reports/summary/choices.csv', envelope(503, 'X', 'The hub is busy'));
    await openMenu();
    const panel = screen.getByRole('tabpanel');
    const summaryButtons = ['Menu groups', 'Pizzas', 'Toppings', 'Other choices', 'Items'].flatMap(
      (name) =>
        within(within(panel).getByRole('region', { name }))
          .getAllByRole('button', { name: /^Download .* as CSV$/ })
          .map((b) => b.getAttribute('aria-label')),
    );
    expect(summaryButtons).toEqual([
      'Download Menu groups as CSV',
      'Download Menu groups by order type as CSV',
      'Download Menu groups by size as CSV',
      'Download Pizzas as CSV',
      'Download Toppings as CSV',
      'Download Toppings by menu group and size as CSV',
      'Download Other choices as CSV',
      'Download Items as CSV',
    ]);
    const click = (name: string) => {
      fireEvent.click(within(panel).getByRole('button', { name: `Download ${name} as CSV` }));
    };
    click('Menu groups by order type');
    click('Menu groups by size');
    click('Toppings by menu group and size');
    await waitFor(() => {
      expect(saved).toEqual([
        `menu-group-types-${DAY}-to-${DAY}.csv`,
        `menu-group-sizes-${DAY}-to-${DAY}.csv`,
        `ingredient-sizes-${DAY}-to-${DAY}.csv`,
      ]);
    });
    for (const file of ['menu-group-types', 'menu-group-sizes', 'ingredient-sizes']) {
      const call = hub.calls.find((c) => c.url.startsWith(`/v1/reports/summary/${file}.csv`));
      expect(call?.url).toBe(`/v1/reports/summary/${file}.csv?from=${DAY}&to=${DAY}`);
      expect(call?.headers['accept']).toBe('text/csv');
    }
    const choices = screen.getByRole('region', { name: 'Other choices' });
    fireEvent.click(within(choices).getByRole('button', { name: 'Download Other choices as CSV' }));
    expect((await within(choices).findByRole('alert')).textContent).toMatch(
      /Could not download: .*busy/,
    );
    expect(
      hub.calls.some((c) => c.url === `/v1/reports/summary/choices.csv?from=${DAY}&to=${DAY}`),
    ).toBe(true);
    expect(saved).toHaveLength(3);
  });
});

describe('an older hub (no RPT-S fields)', () => {
  it('still shows the tables as before: no average price, charge, breakdowns or other choices', async () => {
    // The tab tests' summary has none of the optional fields, as an older hub sends it.
    const old = SummaryReportSchema.parse(summary(DAY, DAY));
    expect(old.choices).toBeUndefined();
    expect(old.groups.every((g) => g.byType === undefined && g.sizes === undefined)).toBe(true);
    const groups = await openMenu(old);
    expect(mainRows(groups)).toEqual([
      ['Menu group', 'Units', 'Share of units', 'Net sales', 'Share of sales'],
      ['Specialty Pizzas', '2', '66.7%', '$118.31', '80.2%'],
      ['Other', '1', '33.3%', '$29.28', '19.8%'],
    ]);
    // The names are plain text, nothing opens.
    expect(within(groups).queryByRole('button', { name: 'Specialty Pizzas' })).toBeNull();
    expect(groups.querySelector('.summary-detail')).toBeNull();
    const toppings = screen.getByRole('region', { name: 'Toppings' });
    expect(mainRows(toppings)).toEqual([
      ['Topping', 'Times', 'In a recipe', 'Added by the customer', 'Extra', 'Light', 'Removed'],
      ['Pepperoni', '2', '2', '—', '—', '—', '—'],
    ]);
    expect(screen.queryByRole('region', { name: 'Other choices' })).toBeNull();
    // No buttons for files an older hub does not make.
    expect(
      [groups, toppings].map((panel) =>
        within(panel)
          .getAllByRole('button', { name: /^Download .* as CSV$/ })
          .map((b) => b.getAttribute('aria-label')),
      ),
    ).toEqual([['Download Menu groups as CSV'], ['Download Toppings as CSV']]);
  });
});

describe('on paper', () => {
  it('prints every breakdown, open or not, and each name as plain text', async () => {
    // Vitest hands CSS over empty, so the stylesheet is read from disk.
    const FS = 'node:fs';
    const URL_MODULE = 'node:url';
    const fs = (await import(FS)) as { readFileSync: (path: string, encoding: 'utf8') => string };
    const url = (await import(URL_MODULE)) as { fileURLToPath: (u: string) => string };
    const here = url.fileURLToPath(import.meta.url);
    const css = fs.readFileSync(
      here.replace(
        /test[\\/]report-summary-selbysoft\.test\.tsx$/,
        'src/components/reports/summary-detail.css',
      ),
      'utf8',
    );
    const print = css.slice(css.indexOf('@media print'));
    expect(print).toMatch(/tr\.summary-detail\[hidden\]\s*\{\s*display:\s*table-row !important;/);
    expect(print).toMatch(/button\.summary-open\s*\{[^}]*display:\s*inline !important;/);
    // A touch target as tall as the other report controls.
    expect(css).toMatch(/\.summary-open \{[^}]*min-height:\s*var\(--target-small\)/);
  });
});
