import { Children, useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import { cx } from '../internal/cx';
import { Tile } from './Tile';
import './tile.css';

export interface PageSlice {
  /** Index of the first child on this page. */
  start: number;
  count: number;
  /** The first cell is an arrow back to the previous page. */
  back: boolean;
  /** The last cell is an arrow to the next page. */
  more: boolean;
}

/**
 * How `total` buttons fall into pages of `capacity` cells (SP-1 order screen): the first
 * page keeps its last cell for More, later pages their first for Back. Exported for tests.
 */
export function pageLayout(total: number, capacity: number): PageSlice[] {
  if (total <= capacity) return [{ start: 0, count: total, back: false, more: false }];
  if (capacity < 3) throw new Error('A paged grid needs at least three cells');
  const pages: PageSlice[] = [{ start: 0, count: capacity - 1, back: false, more: true }];
  let start = capacity - 1;
  while (start < total) {
    const left = total - start;
    // The last page: everything left after Back.
    if (left <= capacity - 1) {
      pages.push({ start, count: left, back: true, more: false });
      break;
    }
    pages.push({ start, count: capacity - 2, back: true, more: true });
    start += capacity - 2;
  }
  return pages;
}

export interface PagedGridProps {
  /** Accessible name, e.g. "Toppings"; also names the arrows ("More toppings"). */
  label: string;
  columns: number;
  rows?: number | undefined;
  /** The buttons, in order. */
  children: ReactNode;
  /** When it changes (a new size, another pizza), the grid returns to its first page. */
  resetKey?: string | undefined;
  className?: string | undefined;
}

function Arrow({ back }: { back: boolean }) {
  return (
    <svg viewBox="0 0 24 24" width="28" height="28" aria-hidden="true" focusable="false">
      <path
        d={back ? 'M15 5l-7 7 7 7' : 'M9 5l7 7-7 7'}
        fill="none"
        stroke="currentColor"
        strokeWidth="3"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * A fixed grid of buttons that pages instead of scrolling (owner direction 2026-11-09,
 * after SP-1): every button keeps its place, the last cell turns the page, the next page
 * starts with the way back. Short pages are padded so nothing shifts.
 */
export function PagedGrid({
  label,
  columns,
  rows = 1,
  children,
  resetKey,
  className,
}: PagedGridProps) {
  const items = Children.toArray(children);
  const capacity = columns * rows;
  const pages = pageLayout(items.length, capacity);
  const [page, setPage] = useState(0);
  useEffect(() => {
    setPage(0);
  }, [resetKey]);
  const current = pages[Math.min(page, pages.length - 1)] ?? pages[0];
  if (current === undefined) return null;
  const at = Math.min(page, pages.length - 1);
  const name = label.toLowerCase();
  const where = (n: number) => `page ${String(n + 1)} of ${String(pages.length)}`;
  const cells: ReactNode[] = [];
  if (current.back)
    cells.push(
      <Tile
        key="back"
        label="Back"
        icon={<Arrow back />}
        aria-label={`Back to ${name}, ${where(at - 1)}`}
        className="ui-paged-arrow"
        onPress={() => {
          setPage(at - 1);
        }}
      />,
    );
  cells.push(...items.slice(current.start, current.start + current.count));
  if (current.more)
    cells.push(
      <Tile
        key="more"
        label="More"
        icon={<Arrow back={false} />}
        aria-label={`More ${name}, ${where(at + 1)}`}
        className="ui-paged-arrow"
        onPress={() => {
          setPage(at + 1);
        }}
      />,
    );
  while (cells.length < capacity)
    cells.push(
      <span key={`empty-${String(cells.length)}`} className="ui-paged-empty" aria-hidden="true" />,
    );
  const style = {
    gridTemplateColumns: `repeat(${String(columns)}, minmax(0, 1fr))`,
    gridTemplateRows: `repeat(${String(rows)}, minmax(0, 1fr))`,
  } as CSSProperties;
  return (
    <div role="group" aria-label={label} className={cx('ui-paged-grid', className)} style={style}>
      {cells}
    </div>
  );
}
