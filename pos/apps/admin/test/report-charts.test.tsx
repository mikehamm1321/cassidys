import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ColumnChart, HeatGrid, Stat, axisText, niceAxis } from '../src/components/reports/charts';
import { DEFINITIONS } from '../src/components/reports/definitions';
import { FakeHub } from './fake-hub';
import { OWNER, withEveryReport } from './report-fixtures';
import { renderReports, setAddress } from './report-render';

/** The nth element of a query result (it must be there). */
function nth(list: NodeListOf<Element>, index: number): Element {
  const found = list[index];
  if (found === undefined) throw new Error(`No element at ${String(index)}`);
  return found;
}

describe('the y-axis', () => {
  it('rounds to about four steps of a round size, never below the unit', () => {
    // $113.35 a day: steps of $30, so the top is $120.
    expect(niceAxis(11_335, 100)).toEqual({ ticks: [0, 3000, 6000, 9000, 12_000], top: 12_000 });
    expect(niceAxis(950, 100)).toEqual({ ticks: [0, 300, 600, 900, 1200], top: 1200 });
    // A few orders: whole numbers only.
    expect(niceAxis(3, 1)).toEqual({ ticks: [0, 1, 2, 3], top: 3 });
    expect(niceAxis(7, 1)).toEqual({ ticks: [0, 2, 4, 6, 8], top: 8 });
    // Nothing yet: a zero line and one step.
    expect(niceAxis(0, 1)).toEqual({ ticks: [0, 1], top: 1 });
    for (const max of [1, 5, 13, 99, 1234, 56_789])
      expect(niceAxis(max, 1).top).toBeGreaterThanOrEqual(max);
  });

  it('writes money in dollars, counts as they are and minutes with the unit', () => {
    expect(axisText(0, 'money')).toBe('$0');
    expect(axisText(120_000, 'money')).toBe('$1,200');
    expect(axisText(12, 'count')).toBe('12');
    expect(axisText(7.5, 'minutes')).toBe('7.5 min');
  });

  it('draws the values beside the columns, and the columns against the same top', () => {
    const { container } = render(
      <ColumnChart
        format="money"
        label="Net sales by day"
        points={[
          { label: 'Mon 9', value: 11_335, before: 10_000, tip: 'Mon · $113.35' },
          { label: 'Tue 10', value: 5000, tip: 'Tue · $50.00' },
        ]}
      />,
    );
    expect([...container.querySelectorAll('.rc-axis-tick')].map((t) => t.textContent)).toEqual([
      '$0',
      '$30',
      '$60',
      '$90',
      '$120',
    ]);
    const heights = [...container.querySelectorAll<HTMLElement>('.rc-column-now')].map(
      (c) => c.style.height,
    );
    expect(Number((heights[0] ?? '').replace('%', ''))).toBeCloseTo((11_335 / 12_000) * 100, 2);
    // The gridlines are the same ticks.
    expect(container.querySelectorAll('.rc-grid-line')).toHaveLength(5);
  });
});

describe('chart tips: hover, tap and keyboard', () => {
  const points = [
    { label: 'Mon', value: 3, tip: 'Monday · 3 orders' },
    { label: 'Tue', value: 5, tip: 'Tuesday · 5 orders' },
    { label: 'Wed', value: 1, tip: 'Wednesday · 1 order' },
  ];
  const active = (container: HTMLElement) =>
    [...container.querySelectorAll('.rc-column')].map((c) => c.getAttribute('data-active'));

  it('opens a column’s tip on a tap, and says it for screen readers', () => {
    const { container } = render(<ColumnChart label="Orders by day" points={points} />);
    const columns = container.querySelectorAll('.rc-column');
    fireEvent.click(nth(columns, 1));
    expect(active(container)).toEqual([null, 'true', null]);
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe('Tuesday · 5 orders');
    // Another tap moves it.
    fireEvent.click(nth(columns, 2));
    expect(active(container)).toEqual([null, null, 'true']);
  });

  it('is one tab stop: focus opens the first tip, arrows step, Escape and leaving close it', () => {
    const { container } = render(<ColumnChart label="Orders by day" points={points} />);
    const group = screen.getByRole('group', { name: /Orders by day/ });
    expect(group.getAttribute('tabindex')).toBe('0');
    // The columns themselves are not tab stops.
    expect(container.querySelectorAll('.rc-column[tabindex]')).toHaveLength(0);
    fireEvent.focus(group);
    expect(active(container)).toEqual(['true', null, null]);
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(active(container)).toEqual([null, null, 'true']);
    // The end of the row stops there.
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(active(container)).toEqual([null, null, 'true']);
    fireEvent.keyDown(group, { key: 'Home' });
    expect(active(container)).toEqual(['true', null, null]);
    fireEvent.keyDown(group, { key: 'End' });
    expect(active(container)).toEqual([null, null, 'true']);
    fireEvent.keyDown(group, { key: 'Escape' });
    expect(active(container)).toEqual([null, null, null]);
    fireEvent.focus(group);
    fireEvent.blur(group);
    expect(active(container)).toEqual([null, null, null]);
  });

  it('steps through the busy-times grid by cell, and prints each cell’s count', () => {
    const cell = (value: number, tip: string) => ({ value, tip });
    const { container } = render(
      <HeatGrid
        caption="Orders by weekday and hour"
        columns={['5 PM', '6 PM']}
        rows={[
          {
            label: 'Mon',
            cells: [cell(0, 'Mon 5 PM · no orders'), cell(4, 'Mon 6 PM · 4 orders')],
          },
          { label: 'Tue', cells: [cell(2, 'Tue 5 PM · 2 orders'), cell(8, 'Tue 6 PM · 8 orders')] },
        ]}
      />,
    );
    const group = screen.getByRole('group', { name: /Orders by weekday and hour/ });
    const state = () =>
      [...container.querySelectorAll('td[data-tip]')].map((c) => c.getAttribute('data-active'));
    fireEvent.focus(group);
    expect(state()).toEqual(['true', null, null, null]);
    fireEvent.keyDown(group, { key: 'ArrowDown' });
    expect(state()).toEqual([null, null, 'true', null]);
    fireEvent.keyDown(group, { key: 'ArrowRight' });
    expect(state()).toEqual([null, null, null, 'true']);
    fireEvent.keyDown(group, { key: 'ArrowUp' });
    expect(state()).toEqual([null, 'true', null, null]);
    fireEvent.click(nth(container.querySelectorAll('td[data-tip]'), 2));
    expect(state()).toEqual([null, null, 'true', null]);
    // For paper: a count in each busy cell (none for an empty one), hidden on screen by the CSS.
    expect([...container.querySelectorAll('.rc-heat-figure')].map((f) => f.textContent)).toEqual([
      '4',
      '2',
      '8',
    ]);
  });
});

describe('the (i) beside a heading', () => {
  it('opens on a press with the definition, closes on Escape, and leaves the heading’s text alone', () => {
    render(
      <dl>
        <Stat label="Net sales" define="netSales" value="$147.59" />
      </dl>,
    );
    expect(screen.getByRole('term').textContent).toBe('Net sales');
    const info = screen.getByRole('button', { name: 'What Net sales means' });
    expect(info.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.click(info);
    expect(info.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('tooltip').textContent).toBe(DEFINITIONS.netSales);
    expect(info.getAttribute('aria-describedby')).toBe(screen.getByRole('tooltip').id);
    fireEvent.keyDown(info, { key: 'Escape' });
    expect(screen.queryByRole('tooltip')).toBeNull();
    fireEvent.click(info);
    fireEvent.click(info);
    expect(screen.queryByRole('tooltip')).toBeNull();
  });

  it('keeps every definition short and plain', () => {
    for (const [key, text] of Object.entries(DEFINITIONS)) {
      expect(text.length, key).toBeGreaterThan(10);
      expect(text.length, key).toBeLessThanOrEqual(200);
      expect(text, key).not.toMatch(/\b(bps|cents)\b/i);
    }
  });
});

describe('on the Reports tabs', () => {
  let hub: FakeHub;
  beforeEach(() => {
    hub = new FakeHub();
    setAddress('');
  });
  afterEach(() => {
    delete (globalThis as { fetch?: unknown }).fetch;
    vi.restoreAllMocks();
  });

  it('puts an (i) on each headline figure and the larger first row on the three that matter', async () => {
    withEveryReport(hub, OWNER).install();
    renderReports();
    const figures = await screen.findByLabelText("The day's sales");
    for (const label of [
      'Net sales',
      'Gross sales',
      'Discounts',
      'Tax',
      'Delivery fees',
      'Orders',
      'Average ticket',
      'Items per order',
    ])
      expect(
        within(figures).getByRole('button', { name: `What ${label} means` }),
        label,
      ).toBeTruthy();
    const lead = [...figures.querySelectorAll('.rc-stat-lead dt')].map((dt) => dt.textContent);
    expect(lead).toEqual(['Net sales', 'Orders', 'Average ticket']);
  });

  it('puts an (i) on a panel’s title, outside the heading, so the panel keeps its name', async () => {
    setAddress('tab=sales');
    withEveryReport(hub, OWNER).install();
    renderReports();
    const panel = await screen.findByRole('region', { name: 'Sales by channel' });
    fireEvent.click(within(panel).getByRole('button', { name: 'What Sales by channel means' }));
    expect(within(panel).getByRole('tooltip').textContent).toBe(DEFINITIONS.byChannel);
  });

  it('sorts a number column biggest first, then smallest first, and leaves the total at the foot', async () => {
    setAddress('tab=sales');
    withEveryReport(hub, OWNER).install();
    renderReports();
    const channels = await screen.findByRole('region', { name: 'Sales by channel' });
    const order = () =>
      within(channels)
        .getAllByRole('row')
        .map((r) => r.querySelector('th, td')?.textContent);
    expect(order()).toEqual(['Channel', 'Counter', 'Web', 'Total']);
    const head = within(channels).getByRole('columnheader', { name: 'Net sales' });
    expect(head.getAttribute('aria-sort')).toBe('none');
    fireEvent.click(within(head).getByRole('button', { name: 'Net sales' }));
    expect(head.getAttribute('aria-sort')).toBe('descending');
    expect(order()).toEqual(['Channel', 'Counter', 'Web', 'Total']);
    fireEvent.click(within(head).getByRole('button', { name: 'Net sales' }));
    expect(head.getAttribute('aria-sort')).toBe('ascending');
    expect(order()).toEqual(['Channel', 'Web', 'Counter', 'Total']);
    // Another column takes over.
    fireEvent.click(
      within(within(channels).getByRole('columnheader', { name: 'Orders' })).getByRole('button'),
    );
    expect(head.getAttribute('aria-sort')).toBe('none');
    expect(order()).toEqual(['Channel', 'Counter', 'Web', 'Total']);
  });

  it('draws the sales by day with its y-axis on a week', async () => {
    setAddress('tab=sales&from=2026-11-09&to=2026-11-15');
    withEveryReport(hub, OWNER).install();
    renderReports();
    const byDay = await screen.findByRole('region', { name: 'Sales by day' });
    await waitFor(() => {
      expect(byDay.querySelectorAll('.rc-axis-tick').length).toBeGreaterThan(2);
    });
    expect([...byDay.querySelectorAll('.rc-axis-tick')].map((t) => t.textContent)).toEqual([
      '$0',
      '$30',
      '$60',
      '$90',
      '$120',
    ]);
    // Tap the third day: its tip opens.
    fireEvent.click(nth(byDay.querySelectorAll('.rc-column'), 2));
    expect(
      byDay.querySelector('.rc-column[data-active="true"]')?.getAttribute('data-tip'),
    ).toContain('$113.35');
  });
});

describe('printing the charts', () => {
  async function printRules() {
    const FS = 'node:fs';
    const URL_MODULE = 'node:url';
    const fs = (await import(FS)) as { readFileSync: (path: string, encoding: 'utf8') => string };
    const url = (await import(URL_MODULE)) as { fileURLToPath: (u: string) => string };
    const here = url.fileURLToPath(import.meta.url);
    const css = fs.readFileSync(
      here.replace(/test[\\/]report-charts\.test\.tsx$/, 'src/print.css'),
      'utf8',
    );
    const print = css.slice(css.indexOf('@media print')).replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = new Map<string, string>();
    for (const m of print.matchAll(/([^{}]+)\{([^{}]*)\}/g))
      for (const selector of (m[1] ?? '').split(',')) {
        const key = selector.trim();
        rules.set(key, `${rules.get(key) ?? ''} ${m[2] ?? ''}`);
      }
    return rules;
  }

  it('outlines and hatches the columns and the legend keys, which are fills on screen', async () => {
    const rules = await printRules();
    for (const selector of ['.rc-column-now', '.reports-bar-fill', '.rc-key-now']) {
      const body = rules.get(selector) ?? '';
      expect(body, selector).toMatch(/border:\s*1px solid #000 !important/);
      expect(body, selector).toMatch(/repeating-linear-gradient/);
      expect(body, selector).toMatch(/print-color-adjust:\s*exact/);
    }
    // The dates before: a dashed empty outline, so the two series differ without colour.
    for (const selector of ['.rc-column-before', '.rc-key-before'])
      expect(rules.get(selector), selector).toMatch(/border:\s*1px dashed #000 !important/);
  });

  it('prints a drill-down figure and a sortable heading as text, not hidden with the buttons', async () => {
    const rules = await printRules();
    expect(rules.get('button')).toMatch(/display:\s*none !important/);
    for (const selector of ['button.rc-drill', 'button.summary-sort'])
      expect(rules.get(selector), selector).toMatch(/display:\s*inline !important/);
  });

  it('lets the report page shrink to the screen: one column that may be narrower than a table', async () => {
    const FS = 'node:fs';
    const URL_MODULE = 'node:url';
    const fs = (await import(FS)) as { readFileSync: (path: string, encoding: 'utf8') => string };
    const url = (await import(URL_MODULE)) as { fileURLToPath: (u: string) => string };
    const here = url.fileURLToPath(import.meta.url);
    const css = fs.readFileSync(
      here.replace(/test[\\/]report-charts\.test\.tsx$/, 'src/dashboard.css'),
      'utf8',
    );
    const block = /\n\.reports \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(block).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\)/);
  });

  it('gives each busy-times cell a border and its count, and hides the tabs, the bar and the tips', async () => {
    const rules = await printRules();
    expect(rules.get('.rc-heat td')).toMatch(/border:\s*1px solid #000 !important/);
    expect(rules.get('.rc-heat-figure')).toMatch(/display:\s*block !important/);
    for (const selector of ['.reports-sticky', '.reports-tabs', '.rc-info'])
      expect(rules.get(selector), selector).toMatch(/display:\s*none !important/);
    for (const selector of ['.rc-column::after', '.rc-heat td::after', '.reports-bar::after'])
      expect(rules.get(selector), selector).toMatch(/display:\s*none !important/);
  });
});
