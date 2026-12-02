import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { PagedGrid, pageLayout } from '../src/tile/PagedGrid';
import { Tile } from '../src/tile/Tile';

/**
 * Owner direction 2026-11-09 (SP-1 order screen): buttons sit in a fixed grid, never a
 * scrolling list. When there are more than fit, the last cell is an arrow to the next page;
 * the next page starts with an arrow back. Every button keeps its place, page after page.
 */
describe('pageLayout', () => {
  it('fits everything on one page when it can', () => {
    expect(pageLayout(6, 7)).toEqual([{ start: 0, count: 6, back: false, more: false }]);
    expect(pageLayout(7, 7)).toEqual([{ start: 0, count: 7, back: false, more: false }]);
  });

  it('keeps the last cell for More and the first for Back', () => {
    expect(pageLayout(10, 7)).toEqual([
      { start: 0, count: 6, back: false, more: true },
      { start: 6, count: 4, back: true, more: false },
    ]);
    expect(pageLayout(17, 7)).toEqual([
      { start: 0, count: 6, back: false, more: true },
      { start: 6, count: 5, back: true, more: true },
      { start: 11, count: 6, back: true, more: false },
    ]);
  });

  it('needs room for Back and More', () => {
    expect(() => pageLayout(5, 2)).toThrow();
  });
});

const tiles = (n: number) =>
  Array.from({ length: n }, (_, i) => <Tile key={i} label={`T${String(i + 1)}`} />);

describe('PagedGrid', () => {
  it('shows the first page with a More arrow, then Back on the next page', () => {
    render(
      <PagedGrid label="Toppings" columns={3} rows={2}>
        {tiles(8)}
      </PagedGrid>,
    );
    const group = screen.getByRole('group', { name: 'Toppings' });
    expect(group.style.gridTemplateColumns).toMatch(/^repeat\(3, minmax\(0(px)?, 1fr\)\)$/);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'T1',
      'T2',
      'T3',
      'T4',
      'T5',
      'More',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'More toppings, page 2 of 2' }));
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([
      'Back',
      'T6',
      'T7',
      'T8',
    ]);
    // Empty cells keep every button in its place.
    expect(group.querySelectorAll('.ui-paged-empty')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'Back to toppings, page 1 of 2' }));
    expect(screen.getByRole('button', { name: 'T1' })).toBeTruthy();
  });

  it('returns to the first page when its reset key changes', () => {
    const { rerender } = render(
      <PagedGrid label="Specialties" columns={3} resetKey="large">
        {tiles(5)}
      </PagedGrid>,
    );
    fireEvent.click(screen.getByRole('button', { name: /^More specialties/ }));
    expect(screen.queryByRole('button', { name: 'T1' })).toBeNull();
    rerender(
      <PagedGrid label="Specialties" columns={3} resetKey="medium">
        {tiles(5)}
      </PagedGrid>,
    );
    expect(screen.getByRole('button', { name: 'T1' })).toBeTruthy();
  });

  it('pads a short single page so the grid keeps its shape', () => {
    render(
      <PagedGrid label="Sizes" columns={4}>
        {tiles(2)}
      </PagedGrid>,
    );
    const group = screen.getByRole('group', { name: 'Sizes' });
    expect(group.querySelectorAll('.ui-paged-empty')).toHaveLength(2);
  });
});
