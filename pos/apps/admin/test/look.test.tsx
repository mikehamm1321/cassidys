import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { ColumnChart, HeatGrid, tipEnd } from '../src/components/reports/charts';
import { CsvButton } from '../src/components/reports/CsvButton';

/**
 * Wave 16 (w54), the back-office look: the markup the layout rules rely on. A hover tip on the
 * right half of a chart opens leftward (`rc-tip-end`) so it never widens the page; the busy
 * grid is not a scroll box (it used to scroll sideways); every CSV download is the quiet
 * `btn-csv` with its accessible name unchanged.
 */
afterEach(() => {
  cleanup();
});

const tipEnds = (nodes: NodeListOf<Element>) =>
  [...nodes].map((n) => n.classList.contains('rc-tip-end'));

describe('the look (w54)', () => {
  it('splits a chart into a left half and a right half for its hover tips', () => {
    expect([0, 1, 2, 3].map((i) => tipEnd(i, 4))).toEqual([false, false, true, true]);
    expect([0, 1, 2].map((i) => tipEnd(i, 3))).toEqual([false, false, true]);
    expect(tipEnd(0, 1)).toBe(false);
  });

  it('opens the tips of the right-hand columns leftward', () => {
    const { container } = render(
      <ColumnChart
        points={['Mon', 'Tue', 'Wed', 'Thu'].map((label, i) => ({
          label,
          value: i + 1,
          tip: `${label} tip`,
        }))}
      />,
    );
    expect(tipEnds(container.querySelectorAll('.rc-column'))).toEqual([false, false, true, true]);
  });

  it('keeps the busy grid in its panel, its right-hand tips opening leftward', () => {
    const { container } = render(
      <HeatGrid
        caption="Orders by weekday and hour"
        columns={['5 PM', '6 PM', '7 PM', '8 PM']}
        rows={[
          {
            label: 'Mon',
            cells: [1, 2, 0, 4].map((value) => ({ value, tip: `Mon · ${String(value)}` })),
          },
        ]}
      />,
    );
    const table = container.querySelector('table.rc-heat');
    expect(table?.parentElement?.className).toBe('rc-heat-wrap');
    expect(container.querySelector('.table-scroll')).toBeNull();
    expect(tipEnds(container.querySelectorAll('td[data-tip]'))).toEqual([false, false, true, true]);
  });

  it('draws every CSV download as the quiet button, with the same name', () => {
    render(
      <CsvButton report="trend" file="busy" title="Busy times" from="2026-11-09" to="2026-11-09" />,
    );
    const button = screen.getByRole('button', { name: 'Download Busy times as CSV' });
    expect(button.className).toBe('btn btn-small btn-csv');
    expect(button.textContent).toBe('Download CSV');
  });
});
