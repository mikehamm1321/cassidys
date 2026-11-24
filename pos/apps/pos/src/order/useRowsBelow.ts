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
  /** True while the draw in progress was caused by this hook's own new count. */
  const ownRedraw = useRef(false);
  const count = (): number | undefined => {
    const el = ref.current;
    if (el === null) return undefined;
    const viewBottom = el.getBoundingClientRect().bottom;
    return rowsBelow(
      [...el.querySelectorAll(rows)].map((row) => row.getBoundingClientRect().bottom),
      viewBottom,
    );
  };
  const measure = () => {
    const now = count();
    if (now !== undefined) setBelow(now);
  };
  // No dependency list on purpose: lines come and go without the ticket itself changing.
  // The redraw that a new count causes is not measured again. The "more below" line it shows
  // or hides can itself move a row across the edge; measuring that too made two counts chase
  // each other until React stopped the screen ("Maximum update depth exceeded": the order
  // screen crashed on a second computer, 2026-11-23). The next scroll, resize or draw of the
  // ticket measures afresh.
  useLayoutEffect(() => {
    if (ownRedraw.current) {
      ownRedraw.current = false;
      return;
    }
    const now = count();
    if (now === undefined || now === below) return;
    ownRedraw.current = true;
    setBelow(now);
  });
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
