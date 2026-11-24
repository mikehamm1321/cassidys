import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { cassidysMenu } from '@cassidys/testing';
import { ItemOptionsPanel } from '../src/order/ItemOptionsPanel';
import { menuView } from '../src/order/menuView';
import { REST_GRID_COLUMNS, restGridRows } from '../src/order/useItemOptions';

/**
 * N-10 (2026-11-24): the item options fit the shop's 1024 by 768 counter screens. jsdom has no
 * layout, so these pin the row rule, the class names the stylesheet sizes from, and that the
 * rules are there; the browser check is `pnpm --filter @cassidys/test-e2e options-fit`.
 */
const view = menuView(cassidysMenu('loc_hub'));
const noop = () => undefined;
const css = (path: string) => readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

/** The track count of a PagedGrid's `repeat(n, minmax(0, 1fr))` (jsdom writes `0px`). */
function tracks(template: string): number {
  const match = /^repeat\((\d+), minmax\(0(?:px)?, 1fr\)\)$/.exec(template);
  if (match === null) throw new Error(`unexpected template ${template}`);
  return Number(match[1]);
}

describe('the last page reserves only the rows its choices need beside "Comes with"', () => {
  it.each([
    [1, 1],
    [7, 1],
    [8, 2],
    [9, 2],
    [14, 2],
    [15, 3],
    [21, 3],
    [40, 3],
  ] as const)('%s choices beside a Comes with band: %s rows', (count, rows) => {
    expect(restGridRows(count, true)).toBe(rows);
  });

  it('alone on the page the choices keep their three rows', () => {
    for (const count of [1, 2, 9, 19, 40]) expect(restGridRows(count, false)).toBe(3);
  });

  it('never fewer cells than choices up to the three rows (past them the grid pages)', () => {
    for (let n = 1; n <= 3 * REST_GRID_COLUMNS; n += 1)
      expect(restGridRows(n, true) * REST_GRID_COLUMNS).toBeGreaterThanOrEqual(n);
  });
});

function lastPage(itemId: string, answers: string[]) {
  const item = view.item(itemId);
  if (item === undefined) throw new Error(itemId);
  render(<ItemOptionsPanel view={view} item={item} onAdd={noop} onClose={noop} />);
  const p = screen.getByRole('region', { name: item.name });
  for (const name of answers) fireEvent.click(within(p).getByRole('button', { name }));
  return p;
}

describe('a sandwich’s last page', () => {
  it('the extras grid has the rows its extras need and says so in its class', () => {
    const p = lastPage('sandwich_ham', ['American cheese', 'Chips']);
    const comes = within(p).getByRole('region', { name: 'Comes with' });
    expect(comes).toBeTruthy();
    const grid = p.querySelector('.pb-band-grow .ui-paged-grid');
    if (!(grid instanceof HTMLElement)) throw new Error('no extras grid');
    const extras = grid.querySelectorAll(':scope > button').length;
    const rows = restGridRows(extras, true);
    expect(tracks(grid.style.gridTemplateColumns)).toBe(REST_GRID_COLUMNS);
    expect(tracks(grid.style.gridTemplateRows)).toBe(rows);
    expect(rows).toBeLessThan(3);
    expect(grid.classList.contains('pos-rest-grid')).toBe(true);
    expect(grid.classList.contains(`pos-rest-rows-${String(rows)}`)).toBe(true);
    // Nothing pages: every extra is on the one page.
    expect(within(grid).queryByRole('button', { name: /^More/ })).toBeNull();
  });

  it('the order of the bands is unchanged: chips, extras, comes with, then the bar', () => {
    const p = lastPage('sandwich_ham', ['American cheese', 'Chips']);
    const order = [...p.children].map((el) =>
      el.classList.contains('pos-step-chips')
        ? 'chips'
        : el.classList.contains('pos-comes-with')
          ? 'comes'
          : el.classList.contains('pb-band-grow')
            ? 'extras'
            : el.classList.contains('pos-item-corner')
              ? 'bar'
              : el.tagName.toLowerCase(),
    );
    expect(order).toEqual(['header', 'chips', 'extras', 'comes', 'bar']);
  });
});

describe('the stylesheet (N-10 and the benchmark refinements)', () => {
  const look = css('../src/look.css');

  it('every grid of the options panel keeps a floor of at least 44 px a row', () => {
    for (const [rows, rule] of [
      [1, /\.pos-rest-rows-1 \{\s*min-height: (\d+)px;/],
      [2, /\.pos-rest-rows-2 \{\s*min-height: calc\(2 \* (\d+)px/],
      [3, /\.pos-rest-rows-3 \{\s*min-height: calc\(3 \* (\d+)px/],
    ] as const) {
      const floor = Number(rule.exec(look)?.[1]);
      expect(floor, `${String(rows)} rows`).toBeGreaterThanOrEqual(44);
    }
    expect(look).toMatch(/\.pos-comes-with-grid \{[^}]*min-height: 46px;[^}]*max-height: 150px;/);
  });

  it('the names on the dense tiles are 14 px', () => {
    expect(look).toMatch(
      /\.pos-rest-grid \.ui-tile-pictured \.ui-tile-label,\s*\.pos-app \.pos-sp1-options \.pos-comes-with-grid \.ui-tile-pictured \.ui-tile-label \{[^}]*font-size: 14px;/,
    );
  });

  it('the R-107 fallback stays: the panel scrolls and the bar is pinned', () => {
    expect(look).toMatch(/\.pos-app \.pos-sp1-options \{\s*overflow-y: auto;/);
    expect(look).toMatch(/> \.pos-item-corner \{\s*position: sticky;\s*bottom: 0;/);
  });

  it('a price chip is 14 px on a solid chip', () => {
    expect(look).toMatch(
      /\.pb-band \.ui-tile-pictured \.ui-tile-detail \{[^}]*background: var\(--pos-white\);[^}]*font-size: var\(--ui-text-xs\);/,
    );
  });

  it('a chosen tile carries an inner ring as well as its fill and bar', () => {
    const rules = [...look.matchAll(/\.pos-app \.ui-tile-selected \{([^}]*)\}/g)].map((m) => m[1]);
    expect(rules.at(-1)).toMatch(/inset 0 0 0 2px var\(--ui-gold\)/);
    expect(rules.at(-1)).toMatch(/inset 0 -4px 0 var\(--ui-gold\)/);
  });

  it('Finish & pay: the chosen method has the chosen-tile look and the Total is 28 px', () => {
    expect(look).toMatch(
      /\.pos-finish-pay-methods > \.ui-button\[aria-pressed='true'\]:not\(:disabled\) \{[^}]*background: var\(--ui-selected\);/,
    );
    expect(look).toMatch(/\.pos-finish-pay-total \{\s*font-size: var\(--ui-text-xl\);/);
    expect(look).toMatch(/\.pos-corner-main \.ui-button-label \{\s*white-space: nowrap;/);
  });

  it('the sold-out word is a filled tag, not outlined like a button', () => {
    expect(look).toMatch(
      /\.pos-soldout-row strong \{[^}]*border: 0;[^}]*border-radius: 999px;[^}]*background: var\(--ui-danger\);/,
    );
  });
});
