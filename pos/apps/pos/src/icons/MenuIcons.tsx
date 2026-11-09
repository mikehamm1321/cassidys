import type { ReactNode } from 'react';

/**
 * Picture buttons (POS_LAYOUT.md, UX-4): a small authored icon set, one stroke weight,
 * drawn in the tile's text colour so a selected tile turns them white. Photos uploaded
 * in the admin replace them later.
 */
function Glyph({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.75}
      strokeLinecap="round"
      strokeLinejoin="round"
      focusable="false"
    >
      {children}
    </svg>
  );
}

const PizzaSlice = () => (
  <Glyph>
    <path d="M3.5 6.5c5.5-3 11.5-3 17 0L12 21z" />
    <path d="M5.2 8.9c4.6-2.1 9-2.1 13.6 0" />
    <circle cx="10" cy="11.5" r="1.2" />
    <circle cx="14.4" cy="11" r="1" />
    <circle cx="12" cy="15.4" r="1" />
  </Glyph>
);

const Drumstick = () => (
  <Glyph>
    <path d="M14.5 3.5c3.3 0 6 2.7 6 6 0 3.6-3.4 5.7-6.6 5.7-.8 0-1.6-.2-2.3-.5l-3.4 3.4" />
    <path d="M14.5 3.5c-3.3 0-6 2.7-6 6 0 .8.2 1.6.5 2.3l-3.4 3.4" />
    <path d="M8.2 18.1a1.9 1.9 0 1 1-2.6 2.6 1.9 1.9 0 1 1-2.6-2.6 1.9 1.9 0 1 1 2.6-2.6" />
  </Glyph>
);

const SaladBowl = () => (
  <Glyph>
    <path d="M3 12h18a9 8 0 0 1-18 0z" />
    <path d="M7 12c-.4-2.6 1.1-4.8 3.6-5.4" />
    <path d="M11.5 12c0-2.9 1.8-5.1 4.6-5.5" />
    <path d="M16.5 12c.2-1.6 1-2.8 2.4-3.4" />
  </Glyph>
);

const Sandwich = () => (
  <Glyph>
    <path d="M3 10.5c0-2.2 2-3.8 4.5-3.8h9c2.5 0 4.5 1.6 4.5 3.8z" />
    <path d="M3 13.2c1.5-1 3 1 4.5 0s3 1 4.5 0 3 1 4.5 0 3 1 4.5 0" />
    <path d="M4 15.8h16a1.2 1.2 0 0 1-1.2 1.6H5.2A1.2 1.2 0 0 1 4 15.8z" />
  </Glyph>
);

const Cup = () => (
  <Glyph>
    <path d="M5 8.5h14" />
    <path d="M6.2 8.5l1.1 11.6a1 1 0 0 0 1 .9h7.4a1 1 0 0 0 1-.9l1.1-11.6" />
    <path d="M12.5 8.5L14 3h3" />
    <path d="M6.8 13h10.4" />
  </Glyph>
);

const BeerMug = () => (
  <Glyph>
    <path d="M5 8h10v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2z" />
    <path d="M15 10.5h2.2a2 2 0 0 1 2 2v2.2a2 2 0 0 1-2 2H15" />
    <path d="M5 8c-.6-2 .8-3.6 2.6-3.4.6-1.3 2.4-1.8 3.6-1 1.4-.8 3.6 0 3.8 1.9.1.9-.2 1.8-.9 2.5" />
    <path d="M8.5 12v5.5M11.5 12v5.5" />
  </Glyph>
);

const WineGlass = () => (
  <Glyph>
    <path d="M7.8 3h8.4c.4 4.9-1.3 8.2-4.2 8.2S7.4 7.9 7.8 3z" />
    <path d="M8 6.5h8" />
    <path d="M12 11.2V20" />
    <path d="M8.5 20.5h7" />
  </Glyph>
);

const CoveredPlate = () => (
  <Glyph>
    <path d="M3.5 17.5h17" />
    <path d="M5 17.5a7 7 0 0 1 14 0" />
    <path d="M12 10.5V8.8" />
    <path d="M10.8 8.6h2.4" />
  </Glyph>
);

/** The picture for a menu group, chosen from its name (custom groups get a covered plate). */
export function groupIcon(name: string): ReactNode {
  const n = name.toLowerCase();
  if (/pizza|specialt/.test(n)) return <PizzaSlice />;
  if (/appet|wing|starter|side/.test(n)) return <Drumstick />;
  if (n.includes('salad')) return <SaladBowl />;
  if (/sandw|sub|sand\b|hoagie/.test(n)) return <Sandwich />;
  if (n.includes('beer')) return <BeerMug />;
  if (n.includes('wine')) return <WineGlass />;
  if (/bever|drink|soda|juice/.test(n)) return <Cup />;
  return <CoveredPlate />;
}

/**
 * A pizza drawn to scale for its size (smallest to largest), with a thick crust ring for
 * pan: the picture itself tells the size, as SP-1's size buttons do.
 */
export function PizzaSizeIcon({ rank, of, pan }: { rank: number; of: number; pan: boolean }) {
  const r = of <= 1 ? 9 : 4.5 + (6 * rank) / (of - 1);
  return (
    <Glyph>
      <circle cx="12" cy="12" r={r} strokeWidth={pan ? 3 : 1.75} />
      {r > 6 && <circle cx="12" cy="12" r={r - 2.6} strokeDasharray="1.5 2.2" />}
    </Glyph>
  );
}
