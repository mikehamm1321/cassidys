import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

/**
 * Whether an element's content is taller than the element (it scrolls). Measured after every
 * draw and again when the window changes size: a kitchen ticket says "scroll" only when
 * there is something to scroll to (D-11).
 */
export function useScrolls<T extends HTMLElement>(): [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [scrolls, setScrolls] = useState(false);
  const measure = () => {
    const el = ref.current;
    // One pixel of slack: a rounded height is not something to scroll to.
    setScrolls(el !== null && el.scrollHeight > el.clientHeight + 1);
  };
  // No dependency list on purpose: the lines of a ticket change without the ticket changing.
  useLayoutEffect(measure);
  useEffect(() => {
    window.addEventListener('resize', measure);
    return () => {
      window.removeEventListener('resize', measure);
    };
  }, []);
  return [ref, scrolls];
}
