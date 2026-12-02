import type { ReactNode } from 'react';
import { isAddOnId, photoFor, type Photo } from '../pictures';

/**
 * Authored illustrations for the picture buttons (docs/specifications/POS_LAYOUT.md, UX-4).
 * One flat, colourful style for every order button, in the spirit of the SP-1 picture
 * buttons but crisp at any size. The owner's own photos uploaded in the admin replace
 * them later.
 *
 * Rules that keep the set consistent: a 48 x 48 view box, flat fills of two to four tones
 * per object, no text, ids, gradients, filters or masks (many pictures are on screen at
 * once and ids would collide), and a darker edge on pale foods so they still read on a
 * white tile or the white circle behind a selected tile.
 */

export type PictureHint = 'size' | 'specialty' | 'topping' | 'option' | 'item' | 'group';

/** Real food colours, shared so every picture uses the same palette. */
const C = {
  crust: '#e2a857',
  crustDark: '#c98a3a',
  bread: '#dfae6b',
  breadLight: '#efc98e',
  cheese: '#f6c94a',
  cheeseLight: '#fbe08a',
  cheeseDark: '#d99a22',
  pep: '#c8372d',
  pepDark: '#8f2018',
  greens: '#5aa245',
  greensDark: '#3f8a32',
  herb: '#5b8c3a',
  pan: '#2f2a2a',
  panLight: '#5a5252',
  steel: '#c4ccd4',
  steelDark: '#98a2ad',
  steelLight: '#dde3e8',
  slash: '#d0312d',
  badge: '#2f8f4a',
  white: '#ffffff',
} as const;

interface Sauce {
  base: string;
  shade: string;
  light: string;
  fleck?: string;
}

const SAUCE = {
  red: { base: '#c8372d', shade: '#8f2018', light: '#e0675c' },
  pesto: { base: '#5b8c3a', shade: '#3f6a26', light: '#86b35f' },
  creamy: { base: '#f3ead8', shade: '#d9ccb2', light: '#ffffff' },
  bbq: { base: '#6b3a22', shade: '#4a2614', light: '#93583a' },
  buffalo: { base: '#d4512a', shade: '#a33a1a', light: '#ee8a5a' },
  ranch: { base: '#f3ead8', shade: '#d9ccb2', light: '#ffffff', fleck: '#5b8c3a' },
  thousand: { base: '#ef9a6e', shade: '#c9744c', light: '#f8c2a2', fleck: '#4c9a3d' },
  italian: { base: '#e0b23c', shade: '#b88a1f', light: '#f3d27a', fleck: '#c8372d' },
  blueCheese: { base: '#eef0e6', shade: '#c9cdbf', light: '#ffffff', fleck: '#5a78b0' },
  // Wave 19: what a sandwich comes with, drawn when its photo is missing.
  mayo: { base: '#f6f0dc', shade: '#ddd3b4', light: '#ffffff' },
  mustard: { base: '#e8b923', shade: '#b98f12', light: '#f6d66a' },
} as const satisfies Record<string, Sauce>;

type Amount = 'none' | 'light' | 'normal' | 'extra';

function Svg({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 0 48 48" focusable="false" aria-hidden="true">
      {children}
    </svg>
  );
}

/** A red "not this" circle and bar, drawn over the thing being left off. */
function Slash() {
  return (
    <>
      <circle cx={24} cy={24} r={19.5} fill="none" stroke={C.slash} strokeWidth={3.5} />
      <path d="M10.2 10.2 L37.8 37.8" stroke={C.slash} strokeWidth={3.5} strokeLinecap="round" />
    </>
  );
}

/** A green "more" badge in the corner; the white ring keeps it apart from the food. */
function Plus() {
  return (
    <>
      <circle cx={38.5} cy={38.5} r={8.2} fill={C.white} />
      <circle cx={38.5} cy={38.5} r={7} fill={C.badge} />
      <rect x={37.1} y={34} width={2.8} height={9} rx={1} fill={C.white} />
      <rect x={34} y={37.1} width={9} height={2.8} rx={1} fill={C.white} />
    </>
  );
}

// ---------------------------------------------------------------------------
// Ingredient pieces, drawn once around (0, 0) at about radius 3 so the same shape
// serves as a topping on a whole pizza and, scaled up, as the topping's own picture.

type BitKind =
  | 'pepperoni'
  | 'salami'
  | 'linguica'
  | 'sausage'
  | 'beef'
  | 'chorizo'
  | 'chicken'
  | 'ham'
  | 'pastrami'
  | 'turkey'
  | 'bacon'
  | 'anchovy'
  | 'mushroom'
  | 'olive'
  | 'bellPepper'
  | 'onion'
  | 'redOnion'
  | 'greenOnion'
  | 'tomato'
  | 'jalapeno'
  | 'artichoke'
  | 'pineapple'
  | 'spinach'
  | 'zucchini'
  | 'garlic'
  | 'beans'
  | 'seasoning'
  | 'strawberry'
  | 'creamCheese';

/** Three overlapping crumbs: ground meats read as crumbles rather than slices. */
function crumbs(dark: string, base: string, light: string): ReactNode {
  return (
    <>
      <circle cx={-1.3} cy={0.7} r={1.6} fill={dark} />
      <circle cx={1.3} cy={1} r={1.5} fill={dark} />
      <circle cx={0} cy={-1.2} r={1.6} fill={dark} />
      <circle cx={-1.3} cy={0.4} r={1.25} fill={base} />
      <circle cx={1.3} cy={0.7} r={1.15} fill={base} />
      <circle cx={0} cy={-1.5} r={1.25} fill={base} />
      <circle cx={-0.4} cy={-1.9} r={0.5} fill={light} />
    </>
  );
}

const leaf = 'M0 -3.2 C2.8 -1.6 2.8 1.9 0 3.2 C-2.8 1.9 -2.8 -1.6 0 -3.2 Z';
const leafInner = 'M0 -1.8 C1.5 -0.7 1.5 1.2 0 2.1 C-1.5 1.2 -1.5 -0.7 0 -1.8 Z';
const ringArc = 'M-2.8 1.4 A3 3 0 0 1 2.8 1.4';
const onionArc = 'M-3 -0.8 A3.2 3.2 0 0 0 3 -0.8';

const BITS: Record<BitKind, ReactNode> = {
  pepperoni: (
    <>
      <circle r={3.1} fill={C.pep} />
      <circle cx={-1} cy={-0.9} r={0.8} fill={C.pepDark} />
      <circle cx={1.2} cy={0.4} r={0.8} fill={C.pepDark} />
      <circle cx={-0.4} cy={1.6} r={0.7} fill={C.pepDark} />
    </>
  ),
  // Salami: a deeper rim and pale fat flecks, so it differs from pepperoni beside it.
  salami: (
    <>
      <circle r={3.2} fill="#8f2a32" />
      <circle r={2.6} fill="#c24a52" />
      <circle cx={-1} cy={-0.6} r={0.6} fill="#f0c9b0" />
      <circle cx={0.9} cy={-1} r={0.5} fill="#f0c9b0" />
      <circle cx={0.5} cy={1.1} r={0.6} fill="#f0c9b0" />
      <circle cx={-0.9} cy={1.2} r={0.45} fill="#f0c9b0" />
    </>
  ),
  linguica: (
    <>
      <circle r={2.7} fill="#7a2e1e" />
      <circle r={1.95} fill="#b5553a" />
      <circle cx={-0.5} cy={-0.4} r={0.55} fill="#e59a7a" />
      <circle cx={0.7} cy={0.6} r={0.5} fill="#e59a7a" />
    </>
  ),
  sausage: (
    <>
      <circle cx={-0.6} cy={0.3} r={2.3} fill="#6f4630" />
      <circle cx={1.3} cy={-0.6} r={1.7} fill="#6f4630" />
      <circle cx={-0.6} cy={0} r={1.9} fill="#8a5a3c" />
      <circle cx={1.3} cy={-0.9} r={1.3} fill="#8a5a3c" />
      <circle cx={-1.2} cy={-0.7} r={0.7} fill="#b07c57" />
    </>
  ),
  beef: crumbs('#4f3426', '#6e4a37', '#8d6650'),
  chorizo: crumbs('#8a3a1c', '#b5502a', '#d9774a'),
  chicken: (
    <>
      <rect x={-3} y={-1.9} width={6} height={4.2} rx={1.6} fill="#c9a274" />
      <rect x={-3} y={-2.2} width={6} height={3.6} rx={1.5} fill="#e8c79a" />
      <rect x={-1.8} y={-1.4} width={2.4} height={0.9} rx={0.45} fill="#f5dfbd" />
    </>
  ),
  ham: (
    <>
      <rect x={-2.7} y={-2.5} width={5.4} height={5.2} rx={1.1} fill="#c97a84" />
      <rect x={-2.7} y={-2.7} width={5.4} height={4.4} rx={1.1} fill="#e79aa2" />
      <rect x={-1.7} y={-1.8} width={2} height={0.9} rx={0.45} fill="#f6c6cb" />
    </>
  ),
  // Pastrami: a deep red slice with the dark pepper crust along its edge and pepper flecks.
  pastrami: (
    <>
      <rect x={-2.8} y={-2.5} width={5.6} height={5.2} rx={1.1} fill="#5a2a22" />
      <rect x={-2.5} y={-2.3} width={5} height={4.4} rx={1} fill="#b0483f" />
      <circle cx={-1.1} cy={-0.9} r={0.3} fill="#3b1c17" />
      <circle cx={0.9} cy={0.3} r={0.3} fill="#3b1c17" />
      <circle cx={-0.3} cy={1.2} r={0.25} fill="#3b1c17" />
    </>
  ),
  // Turkey: a pale beige slice, lighter than ham, with a golden edge.
  turkey: (
    <>
      <rect x={-2.7} y={-2.5} width={5.4} height={5.2} rx={1.1} fill="#c9a77a" />
      <rect x={-2.7} y={-2.7} width={5.4} height={4.4} rx={1.1} fill="#efe0c8" />
      <rect x={-1.7} y={-1.8} width={2} height={0.9} rx={0.45} fill="#fbf3e6" />
    </>
  ),
  bacon: (
    <>
      <rect x={-3.5} y={-1.7} width={7} height={3.4} rx={1.2} fill="#b5452f" />
      <rect x={-3} y={-0.45} width={6} height={0.9} rx={0.4} fill="#f0c9b0" />
    </>
  ),
  anchovy: (
    <>
      <ellipse rx={3.5} ry={1.3} fill="#5b6b80" />
      <ellipse cx={-0.2} cy={-0.25} rx={3} ry={0.8} fill="#7d8ea3" />
      <path d="M3 0 L4.4 -1.3 L4.4 1.3 Z" fill="#5b6b80" />
    </>
  ),
  // Mushroom slice: cap and stem with a darker edge so the pale flesh reads on white.
  mushroom: (
    <>
      <path d="M-3.2 0.8 A3.2 3.2 0 0 1 3.2 0.8 Z" fill="#a88f76" />
      <path d="M-2.5 0.4 A2.5 2.5 0 0 1 2.5 0.4 Z" fill="#d9c9b4" />
      <rect x={-1.1} y={0.3} width={2.2} height={2.9} rx={0.8} fill="#a88f76" />
      <rect x={-0.55} y={0.3} width={1.1} height={2.3} rx={0.5} fill="#d9c9b4" />
    </>
  ),
  olive: (
    <>
      <circle r={2.5} fill="#2f2a2a" />
      <circle r={1} fill="#5a5252" />
      <circle cx={-1.2} cy={-1.1} r={0.45} fill="#6d6464" />
    </>
  ),
  bellPepper: (
    <>
      <path d={ringArc} fill="none" stroke="#2f6e27" strokeWidth={2.2} strokeLinecap="round" />
      <path d={ringArc} fill="none" stroke="#4c9a3d" strokeWidth={1.3} strokeLinecap="round" />
    </>
  ),
  onion: (
    <>
      <path d={onionArc} fill="none" stroke="#b684b0" strokeWidth={2} strokeLinecap="round" />
      <path d={onionArc} fill="none" stroke="#e9d7e6" strokeWidth={1} strokeLinecap="round" />
    </>
  ),
  redOnion: (
    <>
      <path d={onionArc} fill="none" stroke="#a13a78" strokeWidth={2} strokeLinecap="round" />
      <path d={onionArc} fill="none" stroke="#d98cbb" strokeWidth={0.8} strokeLinecap="round" />
    </>
  ),
  greenOnion: (
    <>
      <circle cx={-1.6} cy={0.6} r={1.35} fill="#3f8a32" />
      <circle cx={1.5} cy={0.9} r={1.35} fill="#3f8a32" />
      <circle cx={0} cy={-1.4} r={1.35} fill="#3f8a32" />
      <circle cx={-1.6} cy={0.6} r={0.6} fill="#c6e3a8" />
      <circle cx={1.5} cy={0.9} r={0.6} fill="#c6e3a8" />
      <circle cx={0} cy={-1.4} r={0.6} fill="#c6e3a8" />
    </>
  ),
  // Tomato slice: pale seeds where pepperoni has dark spots, so the two never look alike.
  tomato: (
    <>
      <circle r={3} fill="#a8281e" />
      <circle r={2.45} fill="#de4a36" />
      <circle cx={-0.9} cy={-0.5} r={0.6} fill="#f6b28f" />
      <circle cx={0.9} cy={-0.5} r={0.6} fill="#f6b28f" />
      <circle cx={0} cy={1.1} r={0.6} fill="#f6b28f" />
    </>
  ),
  jalapeno: (
    <>
      <circle r={2.7} fill="#2b6b28" />
      <circle r={2.2} fill="#3f8f3a" />
      <circle r={1.3} fill="#c7e3a0" />
      <circle cx={-0.4} cy={-0.3} r={0.4} fill="#f1ead9" />
      <circle cx={0.5} cy={0.4} r={0.4} fill="#f1ead9" />
    </>
  ),
  artichoke: (
    <>
      <path d={leaf} fill="#5f7f3a" />
      <path d={leafInner} fill="#9fb86a" />
      <circle cx={0} cy={0.6} r={0.6} fill="#d6e0a8" />
    </>
  ),
  pineapple: (
    <>
      <path
        d="M-2.8 2.2 L0 -2.8 L2.8 2.2 Z"
        fill="#f2c230"
        stroke="#d9a51c"
        strokeWidth={1.2}
        strokeLinejoin="round"
      />
      <path d="M-1.2 1.2 L0 -1 L1.2 1.2 Z" fill="#f8dc72" />
    </>
  ),
  spinach: (
    <>
      <ellipse rx={3.3} ry={2} transform="rotate(-30)" fill="#225e2c" />
      <ellipse rx={2.8} ry={1.5} transform="rotate(-30)" fill="#2f7a3b" />
      <path d="M-2.2 1.3 L2.2 -1.3" stroke="#4f9a57" strokeWidth={0.6} strokeLinecap="round" />
    </>
  ),
  zucchini: (
    <>
      <circle r={2.9} fill="#2f6b2a" />
      <circle r={2.3} fill="#e3eab0" />
      <circle r={1.1} fill="#c4d07e" />
    </>
  ),
  // Garlic is nearly white, so each chunk gets a beige edge to read on a white tile.
  garlic: (
    <>
      <circle cx={-1.3} cy={0.7} r={1.5} fill="#c9bda4" />
      <circle cx={1.3} cy={0.9} r={1.5} fill="#c9bda4" />
      <circle cx={0} cy={-1.2} r={1.5} fill="#c9bda4" />
      <circle cx={-1.5} cy={0.5} r={1.05} fill="#f1ead9" />
      <circle cx={1.1} cy={0.7} r={1.05} fill="#f1ead9" />
      <circle cx={-0.2} cy={-1.4} r={1.05} fill="#f1ead9" />
    </>
  ),
  beans: (
    <>
      <ellipse cx={-1.4} cy={0.8} rx={1.4} ry={1} fill="#2b2422" />
      <ellipse cx={1.4} cy={0.9} rx={1.4} ry={1} fill="#2b2422" />
      <ellipse cx={0} cy={-1.2} rx={1.4} ry={1} fill="#2b2422" />
      <circle cx={-1.8} cy={0.5} r={0.35} fill="#6a5a52" />
      <circle cx={1} cy={0.6} r={0.35} fill="#6a5a52" />
      <circle cx={-0.4} cy={-1.5} r={0.35} fill="#6a5a52" />
    </>
  ),
  seasoning: (
    <>
      <circle cx={-1.8} cy={-1} r={0.7} fill="#5b7f2e" />
      <circle cx={1.5} cy={-1.6} r={0.7} fill="#5b7f2e" />
      <circle cx={0.3} cy={0.4} r={0.7} fill="#5b7f2e" />
      <circle cx={-1} cy={1.8} r={0.7} fill="#5b7f2e" />
      <circle cx={1.9} cy={1.4} r={0.7} fill="#5b7f2e" />
      <circle cx={-0.2} cy={-2.2} r={0.6} fill="#b5452f" />
      <circle cx={2.3} cy={-0.1} r={0.6} fill="#b5452f" />
      <circle cx={-2.2} cy={0.8} r={0.6} fill="#b5452f" />
    </>
  ),
  strawberry: (
    <>
      <path d="M0 3.1 C-3.6 0.6 -3.2 -2.6 0 -2 C3.2 -2.6 3.6 0.6 0 3.1 Z" fill="#d6324a" />
      <path d="M-1.6 -2.3 L0 -1.4 L1.6 -2.3 L0 -3.2 Z" fill="#3f8f3a" />
      <circle cx={-1} cy={-0.5} r={0.35} fill="#f6d36a" />
      <circle cx={1} cy={-0.5} r={0.35} fill="#f6d36a" />
      <circle cx={0} cy={0.9} r={0.35} fill="#f6d36a" />
    </>
  ),
  creamCheese: (
    <>
      <circle cx={0} cy={0.3} r={2.7} fill="#d9ccb2" />
      <circle r={2.3} fill="#f7f2e6" />
      <circle cx={-0.8} cy={-0.8} r={0.7} fill={C.white} />
    </>
  ),
};

/** Where toppings sit on a whole pizza: a ring of six plus the centre, each turned a little. */
const SPOTS: readonly (readonly [number, number, number])[] = [
  [24, 14.5, 0],
  [32.5, 19.5, 50],
  [32, 29, -30],
  [24, 33.5, 110],
  [15.5, 29, 20],
  [15.5, 19.5, -70],
  [24, 24, 80],
];

/** A whole pizza from above; `bits` cycle around the spots, `null` leaves a spot bare. */
function Pizza({
  sauce = SAUCE.red.base,
  pan = false,
  cheese = true,
  bits = [],
}: {
  sauce?: string;
  pan?: boolean;
  cheese?: boolean;
  bits?: readonly (BitKind | null)[];
}) {
  // A white, green or brown base is the point of those pizzas, so less cheese hides it.
  const cheeseR = pan || sauce !== SAUCE.red.base ? 12.5 : 14.5;
  return (
    <>
      {pan && <circle cx={24} cy={24} r={23.5} fill={C.pan} />}
      {pan && <circle cx={24} cy={24} r={22} fill={C.panLight} />}
      <circle cx={24} cy={24} r={pan ? 20.6 : 22} fill={C.crustDark} />
      <circle cx={24} cy={24} r={pan ? 19 : 20.3} fill={C.crust} />
      <circle cx={24} cy={24} r={pan ? 14.5 : 17} fill={sauce} />
      {cheese && (
        <>
          <circle cx={24} cy={24} r={cheeseR} fill={C.cheese} />
          <ellipse
            cx={19.5}
            cy={18.5}
            rx={4.4}
            ry={2}
            transform="rotate(-35 19.5 18.5)"
            fill={C.cheeseLight}
          />
          <circle cx={29} cy={29.5} r={1.6} fill={C.cheeseLight} />
        </>
      )}
      {bits.length > 0 &&
        SPOTS.map(([x, y, turn], i) => {
          const kind = bits[i % bits.length] ?? null;
          return kind === null ? null : (
            <g key={i} transform={`translate(${x} ${y}) rotate(${turn}) scale(1.05)`}>
              {BITS[kind]}
            </g>
          );
        })}
    </>
  );
}

const PIECES: readonly (readonly [number, number, number])[] = [
  [15.5, 17, -15],
  [32.5, 17.5, 35],
  [24, 31.5, 10],
];

/** A topping's own picture: three big pieces of it. */
function Pieces({ kind }: { kind: BitKind }) {
  return (
    <>
      {PIECES.map(([x, y, turn], i) => (
        <g key={i} transform={`translate(${x} ${y}) rotate(${turn}) scale(2.4)`}>
          {BITS[kind]}
        </g>
      ))}
    </>
  );
}

// ---------------------------------------------------------------------------
// Sauces, cheeses and other choices.

/** A steel ramekin of sauce: a low pool for light, a heaped dome for extra, empty for none. */
function SauceCup({ sauce, amount }: { sauce: Sauce; amount: Amount }) {
  const flecks = sauce.fleck;
  return (
    <>
      <path d="M8 19 L12.5 37 Q24 42.5 35.5 37 L40 19 Z" fill={C.steel} />
      <path d="M31 19 H40 L35.5 37 Q33 38.4 29.5 39.3 Z" fill={C.steelDark} />
      <ellipse cx={24} cy={19} rx={16} ry={5.5} fill={C.steelLight} />
      <ellipse cx={24} cy={19.2} rx={14} ry={4.3} fill="#6f7883" />
      {amount === 'light' && <ellipse cx={24} cy={20.6} rx={8} ry={2.2} fill={sauce.base} />}
      {amount === 'normal' && (
        <>
          <ellipse cx={24} cy={19.6} rx={13.2} ry={3.8} fill={sauce.base} />
          <ellipse cx={19} cy={18.6} rx={3.5} ry={1} fill={sauce.light} />
        </>
      )}
      {amount === 'extra' && (
        <>
          <path
            d="M33 18 q2.5 0 2.5 3.5 v5 a2.5 2.5 0 0 1 -5 0 v-5 q0 -3.5 2.5 -3.5 z"
            fill={sauce.shade}
          />
          <path d="M9 20.5 C11.5 6 36.5 6 39 20.5 Z" fill={sauce.shade} />
          <path d="M10 20 C12.5 8 35.5 8 38 20 Z" fill={sauce.base} />
          <ellipse cx={19} cy={13.5} rx={3.5} ry={1.6} fill={sauce.light} />
        </>
      )}
      {flecks !== undefined && amount !== 'none' && (
        <>
          <circle cx={27} cy={amount === 'extra' ? 13 : 19.8} r={0.9} fill={flecks} />
          <circle cx={22} cy={amount === 'extra' ? 17 : 20.6} r={0.9} fill={flecks} />
          <circle cx={31} cy={amount === 'extra' ? 17 : 19.4} r={0.9} fill={flecks} />
        </>
      )}
    </>
  );
}

interface CheesePalette {
  face: string;
  top: string;
  shade: string;
  hole: string;
}
const YELLOW: CheesePalette = {
  face: C.cheese,
  top: C.cheeseLight,
  shade: '#e3ad2f',
  hole: C.cheeseDark,
};
const SWISS: CheesePalette = { face: '#f3df9a', top: '#fbefc8', shade: '#dcc47a', hole: '#c9a94e' };

/** A cheese wedge; "light" draws it smaller so the button reads as less cheese. */
function Wedge({ palette = YELLOW, small = false }: { palette?: CheesePalette; small?: boolean }) {
  return (
    <g transform={small ? 'translate(9.1 14.1) scale(0.62)' : undefined}>
      <path d="M6 24 H42 V35 Q42 37 40 37 H8 Q6 37 6 35 Z" fill={palette.face} />
      <path d="M34 24 H42 V35 Q42 37 40 37 H34 Z" fill={palette.shade} />
      <path d="M6 24 L30 11 Q31.5 10.3 32.5 11.5 L42 24 Z" fill={palette.top} />
      <circle cx={14} cy={30} r={2.4} fill={palette.hole} />
      <circle cx={24} cy={32.5} r={1.8} fill={palette.hole} />
      <circle cx={27} cy={27.6} r={1.4} fill={palette.hole} />
      <ellipse cx={26} cy={19} rx={2} ry={1.1} fill={palette.shade} />
    </g>
  );
}

/** Two square slices of American cheese, the back one darker for depth. */
function CheeseSlices() {
  return (
    <>
      <rect
        x={13}
        y={8}
        width={26}
        height={26}
        rx={3}
        transform="rotate(10 26 21)"
        fill="#d98a1f"
      />
      <rect
        x={9}
        y={14}
        width={26}
        height={26}
        rx={3}
        transform="rotate(-8 22 27)"
        fill="#f2a93b"
      />
      <path d="M30 15 L35 15 L35 20 Z" transform="rotate(-8 22 27)" fill="#f7c46c" />
    </>
  );
}

// ---------------------------------------------------------------------------
// Other menu items and groups.

function Drumstick() {
  return (
    <>
      <ellipse cx={-4} cy={0} rx={9.5} ry={7} fill="#b8471f" />
      <ellipse cx={-4.6} cy={-0.8} rx={8.5} ry={6} fill="#d4612f" />
      <ellipse cx={-7} cy={-3} rx={3} ry={1.4} fill="#ee8a5a" />
      <rect x={3} y={-2.2} width={10.5} height={4.4} rx={2} fill="#c9bda4" />
      <circle cx={13.5} cy={-2.2} r={2.8} fill="#c9bda4" />
      <circle cx={13.5} cy={2.2} r={2.8} fill="#c9bda4" />
      <rect x={3} y={-1.5} width={10.5} height={3} rx={1.5} fill="#f1ead9" />
      <circle cx={13.5} cy={-2.2} r={2.1} fill="#f1ead9" />
      <circle cx={13.5} cy={2.2} r={2.1} fill="#f1ead9" />
    </>
  );
}

function Wings() {
  return (
    <>
      <g transform="translate(19 18) rotate(-35)">
        <Drumstick />
      </g>
      <g transform="translate(23 32) rotate(-10)">
        <Drumstick />
      </g>
    </>
  );
}

function BreadSlice() {
  return (
    <>
      <ellipse rx={10} ry={7} fill={C.crustDark} />
      <ellipse rx={8.3} ry={5.5} fill={C.bread} />
      <ellipse rx={5.5} ry={3.2} fill={C.cheese} />
      <circle cx={-2.4} cy={-0.8} r={0.9} fill={C.herb} />
      <circle cx={1.8} cy={-1.2} r={0.9} fill={C.herb} />
      <circle cx={0.4} cy={1.4} r={0.9} fill={C.herb} />
    </>
  );
}

function GarlicBread() {
  return (
    <>
      <g transform="translate(17 19) rotate(-20)">
        <BreadSlice />
      </g>
      <g transform="translate(31 30) rotate(-20)">
        <BreadSlice />
      </g>
    </>
  );
}

const twistPath = 'M9 31 C9 13 27 13 24 24 C21 35 39 35 39 17';
function Twists() {
  return (
    <>
      <path d={twistPath} fill="none" stroke={C.crustDark} strokeWidth={8} strokeLinecap="round" />
      <path d={twistPath} fill="none" stroke={C.bread} strokeWidth={5.2} strokeLinecap="round" />
      <circle cx={13} cy={20} r={1} fill={C.herb} />
      <circle cx={24} cy={24} r={1} fill={C.herb} />
      <circle cx={33} cy={31.5} r={1} fill={C.herb} />
      <circle cx={38.5} cy={21} r={1} fill={C.herb} />
    </>
  );
}

function BreadSticks() {
  return (
    <>
      {[15, 24, 33].map((y) => (
        <g key={y} transform={`translate(24 ${y}) rotate(-25)`}>
          <rect x={-16} y={-2.8} width={32} height={5.6} rx={2.8} fill={C.crustDark} />
          <rect x={-15} y={-2.6} width={30} height={3.8} rx={1.9} fill={C.breadLight} />
        </g>
      ))}
    </>
  );
}

function Salad() {
  return (
    <>
      {(
        [
          [14, 23, 6.5],
          [24, 18, 7.2],
          [34, 23, 6.5],
        ] as const
      ).map(([x, y, r]) => (
        <circle key={x} cx={x} cy={y} r={r} fill={C.greensDark} />
      ))}
      <circle cx={19} cy={21} r={5} fill={C.greens} />
      <circle cx={29.5} cy={20.5} r={5} fill={C.greens} />
      <circle cx={17} cy={17.5} r={2.6} fill={C.pep} />
      <circle cx={31} cy={16} r={2.6} fill={C.pep} />
      <path d="M24 13 a3 3 0 0 1 0 6 a3 3 0 0 1 0 -6 z" fill="#a13a78" />
      <circle cx={24} cy={16} r={1.4} fill="#e9d7e6" />
      <path d="M5 24 H43 C43 34 35 41 24 41 C13 41 5 34 5 24 Z" fill="#2f7fb0" />
      <path d="M33 24 H43 C43 31 39 37 33.5 39.5 Z" fill="#25668f" />
      <rect x={5} y={23} width={38} height={3} rx={1.5} fill="#5aa9d6" />
    </>
  );
}

/** A French-roll sandwich; `layers` are the filling colours from top to bottom. */
function Sandwich({ layers, lettuce = true }: { layers: readonly string[]; lettuce?: boolean }) {
  const h = 8 / layers.length;
  return (
    <>
      <path d="M4 30 H44 V33 Q44 38 39 38 H9 Q4 38 4 33 Z" fill={C.crustDark} />
      {layers.map((colour, i) => (
        <rect key={i} x={4.5} y={22 + i * h} width={39} height={h + 0.4} rx={1.5} fill={colour} />
      ))}
      {lettuce && (
        <>
          <rect x={3} y={22} width={42} height={3} rx={1.5} fill={C.greens} />
          {[6, 11, 16, 21, 26, 31, 36, 41].map((x) => (
            <circle key={x} cx={x} cy={25} r={2.2} fill={C.greens} />
          ))}
        </>
      )}
      <path d="M4 23 C4 9 44 9 44 23 Z" fill={C.crustDark} />
      <path d="M6 21.5 C6 11 42 11 42 21.5 Z" fill={C.bread} />
      <ellipse cx={14} cy={17} rx={3.2} ry={1.1} transform="rotate(-25 14 17)" fill={C.crustDark} />
      <ellipse
        cx={24}
        cy={14.6}
        rx={3.2}
        ry={1.1}
        transform="rotate(-25 24 14.6)"
        fill={C.crustDark}
      />
      <ellipse cx={34} cy={17} rx={3.2} ry={1.1} transform="rotate(-25 34 17)" fill={C.crustDark} />
    </>
  );
}

function Chips() {
  return (
    <>
      {(
        [
          [15, 20, -40],
          [33, 19, 40],
          [17, 31, -20],
          [31, 31, 25],
          [24, 23, 5],
        ] as const
      ).map(([x, y, turn]) => (
        <g key={`${x}-${y}`} transform={`translate(${x} ${y}) rotate(${turn})`}>
          <ellipse rx={8} ry={6} fill="#d9a51c" />
          <ellipse cy={-0.5} rx={7} ry={5} fill="#f2c84b" />
          <ellipse cx={-2.5} cy={-2} rx={2} ry={1} fill="#f8de8a" />
        </g>
      ))}
    </>
  );
}

function Fries() {
  return (
    <>
      {[15, 19.5, 24, 28.5, 33].map((x, i) => (
        <g key={x} transform={`rotate(${(i - 2) * 6} ${x} 30)`}>
          <rect x={x - 2} y={6 + (i % 2) * 3} width={4} height={22} rx={1.2} fill="#d9a51c" />
          <rect x={x - 2} y={6 + (i % 2) * 3} width={2.6} height={22} rx={1.2} fill="#f2c84b" />
        </g>
      ))}
      <path d="M11 21 H37 L33.5 44 H14.5 Z" fill={C.pep} />
      <path d="M30 21 H37 L33.5 44 H28.5 Z" fill={C.pepDark} />
    </>
  );
}

interface Drink {
  liquid: string;
  label: string;
  cap: string;
  swoosh: string;
}
const DRINKS = {
  cola: { liquid: '#3b1d14', label: '#c8372d', cap: '#c8372d', swoosh: C.white },
  diet: { liquid: '#3b1d14', label: '#b8bec6', cap: '#9aa3ad', swoosh: '#c8372d' },
  lemonLime: { liquid: '#7cc47a', label: '#2e7d3a', cap: '#2e7d3a', swoosh: '#f2c230' },
  rootBeer: { liquid: '#3b1d14', label: '#6b3a22', cap: '#6b3a22', swoosh: '#f1ead9' },
  orange: { liquid: '#f08a24', label: '#1f5fa8', cap: '#f08a24', swoosh: C.white },
  water: { liquid: '#6bb7e6', label: '#2f6fa8', cap: '#2f6fa8', swoosh: C.white },
} as const satisfies Record<string, Drink>;

function drinkFor(n: string): Drink {
  if (/diet|zero/.test(n)) return DRINKS.diet;
  if (/sprite|7.?up|lemon|lime|mist/.test(n)) return DRINKS.lemonLime;
  if (n.includes('root beer')) return DRINKS.rootBeer;
  if (/orange|fanta/.test(n)) return DRINKS.orange;
  if (n.includes('water')) return DRINKS.water;
  return DRINKS.cola;
}

/** A soda bottle; the 2 litre is wider and squatter in the neck so the two differ. */
function Bottle({ drink, big = false }: { drink: Drink; big?: boolean }) {
  const body = big
    ? 'M20 6 H28 V10 C28 13 38 14 38 19 V40 Q38 45 33 45 H15 Q10 45 10 40 V19 C10 14 20 13 20 10 Z'
    : 'M21 7 H27 V12 C27 15 34 17 34 22 V40 Q34 44 30 44 H18 Q14 44 14 40 V22 C14 17 21 15 21 12 Z';
  const left = big ? 10 : 14;
  const width = big ? 28 : 20;
  return (
    <>
      <path d={body} fill={drink.liquid} />
      <rect x={big ? 19 : 20} y={3} width={big ? 10 : 8} height={4.5} rx={1.2} fill={drink.cap} />
      <rect x={left} y={26} width={width} height={10} fill={drink.label} />
      <path
        d={`M${left} 32.5 C${left + width * 0.3} 28 ${left + width * 0.6} 35 ${left + width} 29.5`}
        fill="none"
        stroke={drink.swoosh}
        strokeWidth={1.6}
      />
      <rect
        x={left + 3}
        y={19}
        width={2.2}
        height={20}
        rx={1.1}
        fill={C.white}
        fillOpacity={0.35}
      />
    </>
  );
}

function FountainCup() {
  return (
    <>
      <rect
        x={27}
        y={1.5}
        width={3.4}
        height={13}
        rx={1.2}
        transform="rotate(12 28.7 8)"
        fill="#f2c230"
      />
      <path d="M11 14 H37 L34 43 Q33.6 44.5 32 44.5 H16 Q14.4 44.5 14 43 Z" fill={C.pep} />
      <path d="M30 14 H37 L34 43 Q33.6 44.5 32 44.5 H29 Z" fill="#9c271f" />
      <path d="M13 28 C20 24 28 32 35.6 27" fill="none" stroke={C.white} strokeWidth={2} />
      <rect x={8.5} y={10} width={31} height={6} rx={2.5} fill="#b8c2ca" />
      <rect x={9.5} y={10.5} width={29} height={4.2} rx={2} fill="#e9edf0" />
    </>
  );
}

function BeerMug() {
  return (
    <>
      <path
        d="M32 20 H35 Q41 20 41 26 V31 Q41 37 35 37 H32"
        fill="none"
        stroke="#aab6bf"
        strokeWidth={4.2}
      />
      <rect x={9} y={14} width={24} height={30} rx={3} fill="#e6a92e" />
      <rect x={26} y={14} width={7} height={30} rx={3} fill="#c98a1c" />
      <circle cx={16} cy={30} r={1.2} fill="#f6cf6e" />
      <circle cx={20} cy={36} r={1} fill="#f6cf6e" />
      <circle cx={15} cy={39} r={1.1} fill="#f6cf6e" />
      {(
        [
          [13, 14.5, 4.8],
          [20, 12, 5.3],
          [27.5, 13, 4.8],
          [31.5, 16, 3.3],
        ] as const
      ).map(([x, y, r]) => (
        <circle key={x} cx={x} cy={y} r={r} fill="#e3d6b8" />
      ))}
      {(
        [
          [13, 14, 3.9],
          [20, 11.5, 4.4],
          [27.5, 12.5, 3.9],
        ] as const
      ).map(([x, y, r]) => (
        <circle key={x} cx={x} cy={y} r={r} fill="#fbf3df" />
      ))}
    </>
  );
}

function WineGlass() {
  return (
    <>
      <path d="M13 6 H35 C36 20 32 28 24 28 C16 28 12 20 13 6 Z" fill="#c9d3da" />
      <path
        d="M14.4 7.2 H33.6 C34.3 19.5 30.8 26.6 24 26.6 C17.2 26.6 13.7 19.5 14.4 7.2 Z"
        fill="#eef2f5"
      />
      <path
        d="M14.6 14 H33.4 C33 22.5 29.5 26.6 24 26.6 C18.5 26.6 15 22.5 14.6 14 Z"
        fill="#7b1d27"
      />
      <ellipse cx={19.5} cy={17} rx={2.6} ry={1.2} fill="#a3303d" />
      <rect x={22.6} y={27} width={2.8} height={12.5} fill="#b8c4ce" />
      <ellipse cx={24} cy={41} rx={9} ry={2.8} fill="#b8c4ce" />
    </>
  );
}

function Cookie() {
  return (
    <>
      <circle cx={24} cy={24} r={17} fill={C.crustDark} />
      <circle cx={23.4} cy={23.2} r={15.4} fill={C.bread} />
      {(
        [
          [17, 18],
          [28, 16],
          [22, 27],
          [31, 26],
          [16, 30],
        ] as const
      ).map(([x, y]) => (
        <circle key={x} cx={x} cy={y} r={1.9} fill="#5a3a26" />
      ))}
    </>
  );
}

function Plate() {
  return (
    <>
      <circle cx={24} cy={24} r={20} fill="#b8c2ca" />
      <circle cx={24} cy={24} r={18.6} fill="#e3e8ec" />
      <circle cx={24} cy={24} r={13.5} fill="#f4f6f8" />
      <ellipse cx={18} cy={15} rx={4} ry={1.5} transform="rotate(-35 18 15)" fill={C.white} />
    </>
  );
}

function Cloche() {
  return (
    <>
      <ellipse cx={24} cy={38} rx={20} ry={4.2} fill="#98a2ad" />
      <path d="M7 37 C7 18 41 18 41 37 Z" fill="#c9d1d8" />
      <path d="M31 22 C37 25 41 30 41 37 H33 C33 31 32.5 26 31 22 Z" fill="#aeb8c1" />
      <ellipse cx={16} cy={29} rx={2.2} ry={4.5} transform="rotate(30 16 29)" fill="#eef2f5" />
      <circle cx={24} cy={19} r={3} fill="#98a2ad" />
    </>
  );
}

/** The topping fallback: a wooden bowl heaped with a neutral mix. */
function IngredientBowl() {
  return (
    <>
      <circle cx={17} cy={24} r={6} fill="#a88f76" />
      <circle cx={31} cy={24} r={6} fill="#a88f76" />
      <circle cx={24} cy={20} r={7} fill="#a88f76" />
      <circle cx={23.5} cy={19.4} r={5.6} fill="#d9c9b4" />
      <circle cx={16.6} cy={23.6} r={4.4} fill="#d9c9b4" />
      <circle cx={30.6} cy={23.6} r={4.4} fill="#d9c9b4" />
      <path d="M5 25 H43 C43 35 35 42 24 42 C13 42 5 35 5 25 Z" fill="#b0763a" />
      <path d="M33 25 H43 C43 32 39 38 33.5 40.5 Z" fill="#8c5a28" />
      <rect x={5} y={24} width={38} height={3} rx={1.5} fill={C.crustDark} />
    </>
  );
}

/** The option fallback: a small empty blue bowl. */
function SmallBowl() {
  return (
    <>
      <path d="M11 25 H37 C37 34 31.5 39 24 39 C16.5 39 11 34 11 25 Z" fill="#3a8fb7" />
      <ellipse cx={24} cy={25} rx={13} ry={3.4} fill="#6fb3d6" />
      <ellipse cx={24} cy={25.3} rx={10.8} ry={2.4} fill="#2b6f8f" />
    </>
  );
}

// ---------------------------------------------------------------------------
// Name matching. Names are lower-cased and stripped of accents ("Jalapeño" -> "jalapeno"),
// then the first rule whose pattern matches wins, so more specific words come first.

type Rule = readonly [RegExp, () => ReactNode];

function firstMatch(n: string, rules: readonly Rule[]): ReactNode | undefined {
  for (const [pattern, draw] of rules) if (pattern.test(n)) return draw();
  return undefined;
}

function normalise(name: string): string {
  return name.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '');
}

function amountOf(n: string): Amount {
  if (/^(no|without|hold)\b|\bno\b/.test(n)) return 'none';
  if (/\b(light|lite|easy|less)\b/.test(n)) return 'light';
  if (/\b(extra|xtra|double|add|more|heavy)\b/.test(n)) return 'extra';
  return 'normal';
}

const pieces = (kind: BitKind) => () => <Pieces kind={kind} />;

// Order matters: "pepperoni" before "pepper", "jalapeno" before "pepper",
// "red onion" and "green onion" before "onion", "cream cheese" before any cheese rule.
const TOPPINGS: readonly Rule[] = [
  [/cream cheese|ricotta/, pieces('creamCheese')],
  [/pepperoni/, pieces('pepperoni')],
  [/salami/, pieces('salami')],
  [/linguica|kielbasa|andouille/, pieces('linguica')],
  [/chorizo/, pieces('chorizo')],
  [/sausage/, pieces('sausage')],
  [/bacon/, pieces('bacon')],
  [/\bham\b|canadian/, pieces('ham')],
  [/pastrami/, pieces('pastrami')],
  [/turkey/, pieces('turkey')],
  [/beef|hamburger|meatball|ground/, pieces('beef')],
  [/chicken/, pieces('chicken')],
  [/anchov/, pieces('anchovy')],
  [/mushroom/, pieces('mushroom')],
  [/olive/, pieces('olive')],
  [/jalapeno/, pieces('jalapeno')],
  [/pepper/, pieces('bellPepper')],
  [/red onion/, pieces('redOnion')],
  [/green onion|scallion|chive/, pieces('greenOnion')],
  [/onion/, pieces('onion')],
  [/tomato/, pieces('tomato')],
  [/pineapple/, pieces('pineapple')],
  [/garlic/, pieces('garlic')],
  [/artichoke/, pieces('artichoke')],
  [/spinach|basil/, pieces('spinach')],
  [/zucchini|cucumber/, pieces('zucchini')],
  [/bean/, pieces('beans')],
  [/season|oregano|herb|spice|chili flake/, pieces('seasoning')],
  [/strawberr/, pieces('strawberry')],
];

const PEPPERONI_PIZZA: readonly BitKind[] = ['pepperoni'];

// Order matters: "pesto" and "bbq" before "chicken", "veg" and "meat" before "combo".
const SPECIALTIES: readonly Rule[] = [
  [
    /pesto/,
    () => (
      <Pizza
        sauce={SAUCE.pesto.base}
        bits={['chicken', 'tomato', 'redOnion', 'chicken', 'garlic', 'tomato', 'chicken']}
      />
    ),
  ],
  [
    /bbq|barbecue/,
    () => <Pizza sauce={SAUCE.bbq.base} bits={['chicken', 'redOnion', 'tomato', 'beans']} />,
  ],
  [/hawaii/, () => <Pizza bits={['ham', 'pineapple']} />],
  [
    /strawberr|dessert/,
    () => <Pizza sauce="#f7f2e6" cheese={false} bits={['strawberry', 'creamCheese']} />,
  ],
  [
    /mexic|taco/,
    () => (
      <Pizza
        bits={['chorizo', 'jalapeno', 'olive', 'bellPepper', 'onion', 'chorizo', 'jalapeno']}
      />
    ),
  ],
  [/bacon/, () => <Pizza sauce={SAUCE.creamy.base} bits={['bacon', 'ham', 'sausage', 'tomato']} />],
  [
    /veg/,
    () => (
      <Pizza
        bits={['mushroom', 'bellPepper', 'olive', 'tomato', 'onion', 'artichoke', 'mushroom']}
      />
    ),
  ],
  [
    /meat/,
    () => (
      <Pizza bits={['pepperoni', 'sausage', 'salami', 'linguica', 'bacon', 'pepperoni', 'beef']} />
    ),
  ],
  [
    /chicken/,
    () => (
      <Pizza
        sauce={SAUCE.creamy.base}
        bits={['chicken', 'mushroom', 'redOnion', 'tomato', 'garlic']}
      />
    ),
  ],
  [
    /italian|creamy/,
    () => (
      <Pizza
        sauce={SAUCE.creamy.base}
        bits={['pepperoni', 'mushroom', 'sausage', 'tomato', 'garlic']}
      />
    ),
  ],
  [/white|alfredo/, () => <Pizza sauce={SAUCE.creamy.base} bits={['garlic', null]} />],
  [/margherita/, () => <Pizza bits={['tomato', 'spinach']} />],
  [
    /combo|combination|supreme|deluxe|works/,
    () => (
      <Pizza
        bits={['pepperoni', 'mushroom', 'bellPepper', 'salami', 'olive', 'sausage', 'onion']}
      />
    ),
  ],
  [/pepperoni/, () => <Pizza bits={PEPPERONI_PIZZA} />],
];

/** Pesto and veggie "delight" pizzas use their own recipes rather than the generic rule. */
function specialtyFor(n: string): ReactNode | undefined {
  if (n.includes('pesto') && !n.includes('chicken'))
    return (
      <Pizza
        sauce={SAUCE.pesto.base}
        bits={['mushroom', 'olive', 'tomato', 'onion', 'zucchini', 'garlic', 'mushroom']}
      />
    );
  if (n.includes('veg') && /delight|creamy|white/.test(n))
    return (
      <Pizza
        sauce={SAUCE.creamy.base}
        bits={['garlic', 'artichoke', 'tomato', 'redOnion', 'mushroom', 'zucchini', 'tomato']}
      />
    );
  return firstMatch(n, SPECIALTIES);
}

function sauceOf(n: string): Sauce {
  if (n.includes('pesto')) return SAUCE.pesto;
  if (/creamy|alfredo|white|garlic/.test(n)) return SAUCE.creamy;
  if (/bbq|barbecue/.test(n)) return SAUCE.bbq;
  if (/buffalo|wing|hot/.test(n)) return SAUCE.buffalo;
  return SAUCE.red;
}

// Order matters: dressings (including "blue cheese") before cheese, "cream cheese" defers
// to the toppings, "swiss" and "american" before plain cheese.
function optionFor(n: string, amount: Amount): ReactNode | undefined {
  if (/crust|\bpan\b/.test(n)) return <Pizza pan={/\bpan\b/.test(n)} bits={['pepperoni', null]} />;
  if (n.includes('cream cheese')) return undefined;
  if (/blue cheese|bleu/.test(n)) return <SauceCup sauce={SAUCE.blueCheese} amount="normal" />;
  if (n.includes('ranch')) return <SauceCup sauce={SAUCE.ranch} amount="normal" />;
  if (n.includes('thousand')) return <SauceCup sauce={SAUCE.thousand} amount="normal" />;
  if (/italian|vinaigrette|dressing/.test(n))
    return <SauceCup sauce={SAUCE.italian} amount="normal" />;
  // Sauce and cheese show "light" in the drawing itself; "no" and "extra" add the slash or badge.
  if (/sauce|marinara|pesto|bbq|barbecue|alfredo/.test(n))
    return withAmount(<SauceCup sauce={sauceOf(n)} amount={amount} />, amount);
  if (n.includes('american')) return withAmount(<CheeseSlices />, amount);
  if (/cheese|mozzarella|cheddar|swiss|provolone/.test(n))
    return withAmount(
      <Wedge palette={n.includes('swiss') ? SWISS : YELLOW} small={amount === 'light'} />,
      amount,
    );
  if (n.includes('mayo'))
    return withAmount(<SauceCup sauce={SAUCE.mayo} amount="normal" />, amount);
  if (n.includes('mustard'))
    return withAmount(<SauceCup sauce={SAUCE.mustard} amount="normal" />, amount);
  // Lettuce reads as the greens of a salad bowl.
  if (n.includes('salad') || n.includes('lettuce')) return <Salad />;
  if (n.includes('chip')) return <Chips />;
  if (n.includes('fries')) return <Fries />;
  if (/coke|cola|pepsi|sprite|7.?up|root beer|orange|fanta|lemon|soda|water|dr\.? pepper/.test(n))
    return <Bottle drink={drinkFor(n)} />;
  return undefined;
}

// Order matters: sandwiches first ("Pizza Sandwich", "Ham Sandwich"), twists and sticks
// before garlic bread, fountain before soda, root beer before beer.
const ITEMS: readonly Rule[] = [
  [/fountain|refill|all-you-can/, () => <FountainCup />],
  [/wing/, () => <Wings />],
  [/twist|knot/, () => <Twists />],
  [/stick/, () => <BreadSticks />],
  [/bread/, () => <GarlicBread />],
  [/salad/, () => <Salad />],
  [/fries/, () => <Fries />],
  [/chip/, () => <Chips />],
  [/root beer/, () => <Bottle drink={DRINKS.rootBeer} />],
  [/beer|\bale\b|lager|\bipa\b/, () => <BeerMug />],
  [/wine|merlot|chardonnay|cabernet|pinot/, () => <WineGlass />],
  [/liter|litre|\b2l\b/, () => <Bottle drink={DRINKS.cola} big />],
  [/water/, () => <Bottle drink={DRINKS.water} />],
  [
    /soda|coke|cola|pepsi|sprite|bottle|lemonade|orange|juice/,
    () => <Bottle drink={DRINKS.cola} />,
  ],
  [/ranch|dressing|\bdip\b/, () => <SauceCup sauce={SAUCE.ranch} amount="normal" />],
  [/cookie|brownie|dessert|cinnamon/, () => <Cookie />],
];

const SANDWICH_FILLINGS: readonly (readonly [RegExp, readonly string[]])[] = [
  [/pizza/, [C.cheese, C.pep]],
  [/combo|club|italian/, ['#e79aa2', '#c24a52', '#ead7b8']],
  [/pastrami/, [C.pep, '#9c3f36', '#6e2a24']],
  [/salami/, [C.pep, '#c24a52', '#8f2a32']],
  [/\bham\b/, [C.pep, '#e79aa2', '#c97a84']],
  [/turkey/, [C.pep, '#ead7b8', '#c9b08a']],
  [/meatball/, [C.pep, '#6e4a37']],
];

function sandwichFor(n: string): ReactNode {
  for (const [pattern, layers] of SANDWICH_FILLINGS)
    if (pattern.test(n)) return <Sandwich layers={layers} lettuce={!/pizza|meatball/.test(n)} />;
  return <Sandwich layers={[C.pep, '#e79aa2', '#c97a84']} />;
}

function itemFor(n: string): ReactNode | undefined {
  if (/sandwich|\bsub\b|hoagie|hero|panini/.test(n)) return sandwichFor(n);
  if (/liter|litre|\b2l\b/.test(n)) return <Bottle drink={drinkFor(n)} big />;
  if (/bottle|coke|sprite|soda/.test(n) && !/fountain|all-you-can/.test(n))
    return <Bottle drink={drinkFor(n)} />;
  return (
    firstMatch(n, ITEMS) ??
    specialtyFor(n) ??
    (/pizza|calzone|slice/.test(n) ? <Pizza /> : undefined)
  );
}

// Order matters: beer and wine before the general drinks word.
const GROUPS: readonly Rule[] = [
  [/pizza/, () => <Pizza bits={PEPPERONI_PIZZA} />],
  [/appetizer|starter|snack|wing/, () => <Wings />],
  [/salad/, () => <Salad />],
  [/sandwich|\bsub/, () => <Sandwich layers={[C.pep, '#e79aa2', '#c97a84']} />],
  [/beer/, () => <BeerMug />],
  [/wine/, () => <WineGlass />],
  [/beverage|drink|soda/, () => <FountainCup />],
  // Chips, not fries: the shop does not sell fries (owner, 2026-11-14).
  [/side/, () => <Chips />],
  [/dessert|sweet/, () => <Cookie />],
];

/** The ingredient itself, with a slash for "no" and a plus badge for "extra". */
function withAmount(art: ReactNode, amount: Amount): ReactNode {
  if (amount === 'none')
    return (
      <>
        {art}
        <Slash />
      </>
    );
  if (amount === 'extra')
    return (
      <>
        {art}
        <Plus />
      </>
    );
  return art;
}

function toppingFor(n: string, amount: Amount): ReactNode | undefined {
  const art = firstMatch(n, TOPPINGS);
  return art === undefined ? undefined : withAmount(art, amount);
}

/** A small colour illustration for a menu name; always returns a picture (a sensible fallback per hint). */
export function drawingFor(name: string, hint: PictureHint): ReactNode {
  const n = normalise(name);
  const amount = amountOf(n);
  let art: ReactNode | undefined;
  switch (hint) {
    case 'size':
      // Every size is the same pizza (the caller scales it); only pan changes the drawing.
      art = <Pizza pan={/\bpan\b/.test(n)} bits={['pepperoni', null]} />;
      break;
    case 'specialty':
      art = specialtyFor(n) ?? <Pizza />;
      break;
    case 'topping':
      art = toppingFor(n, amount) ?? <IngredientBowl />;
      break;
    case 'option':
      // A choice can be a sauce, a topping or a side (a sandwich's chips or side salad).
      art = optionFor(n, amount) ?? toppingFor(n, amount) ?? itemFor(n) ?? <SmallBowl />;
      break;
    case 'item':
      // The Sides (jalapeños, anchovies, BBQ sauce) are drawn like the choice of the same name.
      art = itemFor(n) ?? optionFor(n, amount) ?? toppingFor(n, amount) ?? <Cloche />;
      break;
    case 'group':
      art = firstMatch(n, GROUPS) ?? <Plate />;
      break;
  }
  return <Svg>{art}</Svg>;
}

/**
 * A real photo (or a drink's wordmark) in a fixed square. The tile already says the name, so
 * the image is decoration (empty alt). No and Extra keep the drawn meaning as a mark on top.
 */
function PhotoPicture({ photo, amount }: { photo: Photo; amount: Amount }) {
  const mark =
    amount === 'none' ? ' food-photo-none' : amount === 'extra' ? ' food-photo-extra' : '';
  return (
    <span className={`food-photo food-photo-${photo.kind}${mark}`} data-photo={photo.key}>
      <img
        src={photo.src}
        width={256}
        height={256}
        alt=""
        loading="eager"
        decoding="async"
        draggable={false}
      />
    </span>
  );
}

/**
 * The picture for a menu button. With the entry's menu id, a bundled photo when there is one
 * (src/pictures: by id, then by a keyword in the name); otherwise, and always for sizes and
 * the category tabs, the drawing. Never returns nothing.
 */
export function pictureFor(name: string, hint: PictureHint, id?: string): ReactNode {
  if (id !== undefined && hint !== 'size' && hint !== 'group') {
    const target = hint === 'specialty' || hint === 'item' ? 'item' : 'modifier';
    const photo = photoFor(target, id, name);
    // A sandwich add-on is named for the meat alone; it still wears the Extra plus.
    const amount = isAddOnId(id) ? 'extra' : amountOf(normalise(name));
    if (photo !== undefined) return <PhotoPicture photo={photo} amount={amount} />;
  }
  return drawingFor(name, hint);
}
