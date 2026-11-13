---
name: Cassidy's Back Office
description: The owner's and managers' console for one pizza shop; reports first, then menu, staff, customers, settings.
colors:
  side: "#2a1215"
  accent: "#7b1d27"
  accent-hover: "#651720"
  accent-soft: "#f7eced"
  gold: "#d8be72"
  bg: "#f4f3f1"
  panel: "#ffffff"
  sunken: "#f8f7f5"
  ink: "#1c1819"
  ink-2: "#5c5455"
  ink-3: "#6f6667"
  line: "#e4e0dd"
  control-line: "#9a908d"
  focus: "#1f5fbf"
  ok: "#1d6b3a"
  warn: "#7a5200"
  error: "#a3192b"
  chart-before: "#cfc7c2"
typography:
  family: "Public Sans Variable, Segoe UI Variable Text, Segoe UI, system-ui, sans-serif"
  page-title: { fontSize: "1.5rem", fontWeight: 650, letterSpacing: "-0.015em" }
  section-title: { fontSize: "1.0625rem", fontWeight: 620 }
  figure: { fontSize: "1.625rem", fontWeight: 600, fontFeature: "tnum" }
  body: { fontSize: "1rem", lineHeight: 1.5 }
  table: { fontSize: "0.9375rem", fontFeature: "tnum" }
  label: { fontSize: "0.8125rem", fontWeight: 600 }
rounded: { sm: "6px", md: "8px", lg: "12px" }
spacing: { 1: "4px", 2: "8px", 3: "12px", 4: "16px", 5: "20px", 6: "24px", 8: "32px", 10: "40px" }
---

# Design System: Cassidy's Back Office

## Overview
Operate mode. The owner and managers of one pizza shop use it at a desk PC or a tablet, by day,
under shop-office light: a light theme. The look is calm, precise business software, like a
statement from a good bank: a dark maroon side menu (the owner's choice, 2026-11-11) frames a
quiet warm-grey page of white panels; numbers do the talking in tabular figures; maroon marks
only what is chosen or the one main action. **Signature move:** the report figures read as a
ledger: a small label, a large tabular figure, and its change against the days before as a
worded chip, never colour alone. Anti-references: toy dashboards, gradients, glass, neon.

## Colors
Restrained. All values are tokens in `src/tokens.css`; no stylesheet writes a raw colour.
- **Shell:** `--side` maroon-black menu, `--side-ink` text; the chosen view is a maroon pill
  with white text. Gold (`--gold`) only on dark: the brand mark's rule, the chosen view's icon,
  the menu's focus ring.
- **Page:** `--bg` ground, `--panel` white surfaces, `--sunken` for table heads, code, info.
- **Ink:** `--ink` (17.6:1), `--ink-2` secondary (7.4:1), `--ink-3` meta (5.6:1). Gold text on
  a light ground is forbidden (fails contrast).
- **Action and state:** `--accent` maroon for the primary button, the chosen tab, segment and
  sort; `--focus` blue for keyboard focus (distinct from selection, and the map's area colour).
- **Status:** ok, warn, error each with a tinted `-bg`, always beside words or an arrow.
- **Charts:** `--chart-now` (maroon) for the chosen dates, `--chart-before` (warm grey) for the
  dates before, `--chart-track` behind bars, the heat grid is maroon from faint to full.

## Typography
One family: **Public Sans** (variable, OFL, bundled from npm so the hub serves it offline;
`font-src 'self'`). A neutral, sturdy workhorse with a large x-height and true tabular and
slashed-zero figures: money columns line up, and it is not a display face. Fallback: Segoe UI.
Fixed rem scale, ratio about 1.2: label 13, small 14, table 15, body 16, section 17, figure 26
(22 under 1100 px, so four figures fit a row at 1024), page title 24. Weight steps: 400 body, 600 labels and buttons, 620–650 titles. Every number in a
table or figure uses `tabular-nums`. Headings `text-wrap: balance`; notes cap at 75ch.

## Layout
4 px base: 4, 8, 12, 16, 20, 24, 32, 40. Side menu 232 px; page padding 32 px (24 under
1100 px); content up to 1240 px. Panels 20 px inside; 16 px between panels in a stack, 24 px
before a new group. Under 1100 px the menu editor's section list becomes a wrapping row; under
860 px the side menu becomes a top strip. Paired panels need 500 px each, else they stack.
Figure rows: 3 or 6 figures in threes, 4 or 8 in fours. Nothing may make the page scroll sideways: wide
tables scroll inside their panel (`.table-scroll`), hover tips open toward the chart's middle.

## Elevation & Depth
Flat. Panels have a 1 px `--line` border and no shadow. Only things that float get
`--shadow-pop`: hover tips. Sticky bars use the page colour and a hairline.

## Shapes
Controls 8 px radius, panels 12 px, chips and switches pill. No coloured side borders, no
dashed boxes except the empty state.

## Components
- **Buttons:** 56 px (touch) by default, 44 px small; primary maroon, secondary white with a
  3:1 border, danger red text. Quiet CSV buttons (`btn-csv`): text plus a drawn download
  icon, no border, always the last thing in a panel head.
- **Fields:** label above (13 px, 600, `--ink-2`), 56 px control with a 3:1 border, hint under,
  problem in error red with the word. Focus is a 2 px blue ring with 2 px offset.
- **Tables:** sunken sticky header in small labels, hairline rows (no zebra), numbers right
  aligned in tabular figures, a total row on a 1 px ink rule. An empty table shows one plain
  line, never a header alone.
- **Figures:** label, figure, then the change chip and the earlier figure in `--ink-3`.
- **Banners:** tinted ground, 1 px border, words first; no icon fonts.
- **Empty, loading, error:** empty is a sentence in a dashed panel; loading a quiet line in
  the place the content will take; errors say what failed and offer "Try again".

## Do's and Don'ts
Do: one vocabulary across every view; accent only for action and state; numbers aligned.
Don't: gradients, glass, emoji icons, thick coloured borders, maroon fills for decoration,
any font or script from another site, motion over 200 ms or without `prefers-reduced-motion`.
