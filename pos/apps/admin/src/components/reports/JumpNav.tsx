import { useEffect, useState, type RefObject } from 'react';

/**
 * "Jump to" for the long Reports view: one link per panel on the page, found from the
 * panels' own headings (every panel is a section labelled by an h3 with an id), so a new
 * report section appears here without being listed anywhere. It stays at the top of the
 * view while the page scrolls.
 */
export function JumpNav({ within }: { within: RefObject<HTMLElement | null> }) {
  const [links, setLinks] = useState<{ id: string; label: string }[]>([]);
  useEffect(() => {
    const root = within.current;
    if (root === null) return;
    const read = () => {
      const found = [
        ...root.querySelectorAll<HTMLElement>('section > .reports-section-head > h3[id]'),
      ]
        .map((h) => ({ id: h.id, label: h.textContent.trim() }))
        .filter((l) => l.label !== '');
      setLinks((before) =>
        before.length === found.length && before.every((b, i) => b.id === found[i]?.id)
          ? before
          : found,
      );
    };
    read();
    // Sections arrive as their reports load.
    const observer = new MutationObserver(read);
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
    };
  }, [within]);
  if (links.length < 4) return null;
  return (
    <nav className="reports-jump" aria-label="Jump to a report">
      {links.map((l) => (
        <a
          key={l.id}
          href={`#${l.id}`}
          onClick={(event) => {
            event.preventDefault();
            const target = document.getElementById(l.id);
            if (target === null) return;
            target.scrollIntoView({ behavior: 'smooth', block: 'start' });
            // Keyboard and screen-reader users land in the panel, not back at the top.
            target.closest('section')?.setAttribute('tabindex', '-1');
            target.closest<HTMLElement>('section')?.focus({ preventScroll: true });
          }}
        >
          {l.label}
        </a>
      ))}
    </nav>
  );
}
