import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/**
 * How many rows are not wholly in view: a row counts when its foot is under the foot of the
 * scrolling part (one pixel of slack for rounding). Exported for tests.
 */
export function rowsBelow(rowBottoms: readonly number[], viewBottom: number): number {
  return rowBottoms.filter((bottom) => bottom > viewBottom + 1).length;
}

/**
 * D-5: a long ticket gave no sign that more lines were under the last one in view (it was
 * cut in half). The scrolling part counts the rows under its foot, after every draw, on
 * scroll and when the window changes size.
 */
export function useRowsBelow<T extends HTMLElement>(rows: string): [RefObject<T | null>, number] {
  const ref = useRef<T>(null);
  const [below, setBelow] = useState(0);
  const measure = () => {
    const el = ref.current;
    if (el === null) return;
    const viewBottom = el.getBoundingClientRect().bottom;
    setBelow(
      rowsBelow(
        [...el.querySelectorAll(rows)].map((row) => row.getBoundingClientRect().bottom),
        viewBottom,
      ),
    );
  };
  // No dependency list on purpose: lines come and go without the ticket itself changing.
  useLayoutEffect(measure);
  useEffect(() => {
    const el = ref.current;
    el?.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    return () => {
      el?.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
    };
  }, []);
  return [ref, below];
}
