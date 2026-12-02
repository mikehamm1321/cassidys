# 04 · Design system

Everything lives in **`prototype/css/cassidys.css`**: one file, framework-agnostic, every class prefixed `cp-`.
It was tested with the live site's Tailwind + shadcn CSS loaded first and rendered **pixel-identical**
(same geometry, fonts and colors) on all 4 pages at 375 / 1024 / 1440 px. Import it after `index.css`.

## Fonts

One `<link>` in `<head>` (replaces the old `@import` of Playfair / Source Sans / Dancing Script):

```html
<link rel="preconnect" href="https://fonts.googleapis.com" />
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Barlow+Condensed:wght@500;600;700&family=Barlow:ital,wght@0,400;0,500;0,600;1,400&family=Fraunces:ital,opsz,wght,SOFT@0,9..144,400..900,0..100;1,9..144,400..900,0..100&display=swap" />
```

Fraunces is always used with `font-variation-settings: "SOFT" 100` (the CSS handles it).

## Tokens (`:root`)

| Token | Value | Use |
|---|---|---|
| `--cp-paper` | `#f6efe3` | page background |
| `--cp-paper-2` | `#ede3d1` | alternate bands (Commitment, Find Us, press wall) |
| `--cp-card` | `#fbf7f0` | Full Menu sheet |
| `--cp-line` | `#d6c6ac` | hairlines, dashed rules |
| `--cp-ink` | `#22170f` | text, strong rules, outline buttons |
| `--cp-ink-2` | `#5a4a3f` | secondary text (7.4:1 on paper) |
| `--cp-sauce` | `#7c1631` | brand burgundy: primary buttons, accents, focus ring on light |
| `--cp-sauce-deep` | `#5c0f23` | primary hover |
| `--cp-mustard` | `#e3a83a` | accent: seal, order-band button, focus ring on dark |
| `--cp-mustard-deep` | `#b97f17` | list dots |
| `--cp-night` / `--cp-night-2` | `#1c1512` / `#2a211c` | parlor section, footer, top bar, action bar |
| `--cp-on-night` / `--cp-on-night-2` | `#f3eadb` / `#c2b29f` | text on night |
| `--cp-font-display` | Fraunces | voice |
| `--cp-font-body` | Barlow | body |
| `--cp-font-label` | Barlow Condensed | nav, labels, buttons |
| `--cp-gutter` | `clamp(16px, 4vw, 40px)` | side padding (16 px on phones) |
| `--cp-max` | `1240px` | content width |
| `--cp-radius` | `6px` | photos, buttons |
| `--cp-header-h` | `0` / `80px` ≥ 900 | sticky offsets |
| `--cp-section-y` | `clamp(56px, 8vw, 112px)` | section padding |

## Type scale

| Class | Font | Size | Used for |
|---|---|---|---|
| `.cp-hero__name` | Fraunces 900 | 58 → 136 px | "Cassidy's Pizza" |
| `.cp-h1` | Fraunces 900 | 52 → 116 px | page titles |
| `.cp-h2` | Fraunces 850 | 36 → 68 px | section titles |
| `.cp-h3` | Fraunces 750 | 24 → 34 px | sub-sections |
| `.cp-h4` | Fraunces 700 | 21 px | menu item names |
| `.cp-statement` / `.cp-italic` | Fraunces 500 (italic) | 22 → 34 px | statements, taglines |
| `.cp-label` | Barlow Condensed 600, caps, +.13em | 15 px | labels, nav |
| body | Barlow 400 | 17 px / 1.6 | paragraphs |

## Components

| Component | Classes |
|---|---|
| Buttons | `.cp-btn` + `--sauce` (primary) · `--outline` · `--mustard` (on burgundy) · `--sm` |
| Text link with arrow | `.cp-link` |
| Est. 1975 seal | `.cp-stamp` (SVG) inside a positioning wrapper (`.cp-hero__stamp`, `.cp-quality__stamp`), with React component `react/Stamp.tsx` |
| Status pill | `.cp-status[data-state=open|closed]` with `.cp-status__dot`, `[data-cp-status-text]` |
| Hours list | `.cp-hours li[data-days]` with `.is-today` |
| Section heading (menu) | `.cp-menu-head` (h2 + italic note + 2 px rule) |
| Group heading | `.cp-group-title` (condensed caps + hairline) |
| Lists | `.cp-toppings` (dotted, multi-column), `.cp-taplist` (numbered), `.cp-dots` (Full Menu) |
| Menu items | `.cp-pie` / `.cp-pie--feature`, `.cp-item` / `.cp-item--lg` |
| Bands | `.cp-orderband` (burgundy CTA), `.cp-visit` (Find Us), `.cp-night` |
| Photo treatments | `.cp-tile` (labelled photo), `.cp-print` (white-border print), `.cp-family` + `.cp-award` (clipping + sticker) |

## Rules

- **Motion**: hover color changes, a 2.5% image zoom on Commitment tiles, a small arrow nudge. No scroll-triggered
  animation, no carousels, no autoplay. `prefers-reduced-motion` disables transitions and smooth scrolling.
- **Focus**: 3 px burgundy outline on light, mustard on dark, always visible with `:focus-visible`.
- **Images**: always set `width`/`height` (intrinsic size) and `loading="lazy"`, except the hero photo
  (`fetchpriority="high"`) and the About storefront. Crops are done with `aspect-ratio` + `object-fit: cover`
  in CSS, never by editing the files.
- **Tap targets**: ≥ 44 px (buttons are 50 px, the action bar is 60 px).
- **No new colors** outside the tokens. **No shadows** except the seal, the photo print and the award sticker,
  which represent physical objects.
- **JS is optional**: every page is complete without it. JS only adds the live status, the today highlight,
  scrollspy and the footer year.
