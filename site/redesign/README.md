# Cassidy's Pizza: redesign handoff package

A design, layout and functionality overhaul of **cassidyspizza.com**, packaged for Replit Agent to implement in
the existing React + Vite + wouter project. **All copy, images, and SEO tags are unchanged.** The automated parity
check confirms every live text string, alt text, link and head tag is present.

## What's inside

```
cassidys-pizza-redesign/
├── README.md                 ← you are here
├── REPLIT_PROMPT.md          ← paste this into Replit Agent
├── docs/
│   ├── 01-audit.md           ← why the current site reads as AI-generated (with evidence)
│   ├── 02-research-and-direction.md  ← what top pizzeria sites do + the new direction
│   ├── 03-page-blueprints.md ← every section, old → new, desktop + phone
│   ├── 04-design-system.md   ← fonts, tokens, type scale, components, rules
│   ├── 05-seo-and-content-lock.md    ← what must not change, intentional changes, SEO bug to fix
│   └── 06-image-map.md       ← every image: where it goes, its source path, alt, crop
├── prototype/                ← the finished redesign as static HTML (source of truth)
│   ├── index.html  menu.html  about.html  full-menu.html
│   ├── css/cassidys.css      ← the whole design system (drop-in for the React app)
│   ├── js/cassidys.js        ← open-now status, today's hours, menu scrollspy (optional JS)
│   └── images/               ← the live site's own images (same files)
├── react/                    ← drop-in helpers for the React port
│   ├── hours.ts  useOpenStatus.ts  useScrollSpy.ts  Stamp.tsx  Icons.tsx
├── tools/
│   ├── check_parity.py       ← fails if any copy / alt / link / head tag goes missing
│   └── baseline/             ← live prerendered HTML captured 2026-10-04
└── screenshots/
    ├── before/               ← live site
    └── after/                ← prototype, desktop + phone
```

## Preview the redesign locally

```bash
cd ~/Desktop/cassidys-pizza-redesign/prototype && python3 -m http.server 8792
```

Then open http://localhost:8792. Add `?cpnow=Fri-22:30` (any `Day-HH:MM`) to any page to preview the open/closed
status at another time.

## Hand off to Replit
1. Upload `cassidys-pizza-redesign.zip` (on your Desktop) to the root of the Replit project.
2. Paste the prompt from `REPLIT_PROMPT.md` into Replit Agent.
3. When it reports back, check that the parity output says **Parity: PASS**, then compare the pages against
   `screenshots/after/`.

## The redesign in one paragraph
The old site used the stock "AI Italian restaurant" kit: a Playfair + Dancing Script font pair, a gold-glow burgundy
palette, a centered full-screen hero, three carousels, fade-in sections and a 20-card menu. The new site treats
Cassidy's as what it is, a **1975 California pizza parlor**. It uses a soft, heavy 70s serif (Fraunces) with
California-signage condensed type (Barlow), colors sampled from the logo, an "Est. 1975" seal and printed-menu
typography. Everything is visible with no carousels. A live **Open now · Closes 10pm** status, a phone action bar
(Call · Menu · Find Us), a **Find Us** block on every page with a working map, a slim sticky menu category bar, a
printable full menu, and real links for every phone/contact/shop action round it out.

## Verified
- **Content parity:** `python3 tools/check_parity.py --candidate-dir prototype` → PASS (309 strings, 41 alts and
  every link and head tag across 4 pages). Negative-tested: it catches removed copy, changed alts, changed titles
  and dropped links.
- **Tailwind/shadcn coexistence:** with the live site's compiled CSS loaded first, all 4 pages render identically
  (geometry, fonts, colors) at 375 / 1024 / 1440 px.
- **Responsive:** no horizontal overflow on any page at 300–1920 px.
- **Open/closed logic:** correct at 10 edge times (opening minute, closing minute, after midnight, Fri/Sat late close).
- **Contrast:** every text color pair is ≥ 6.6:1 (WCAG AA; most are AAA).
- **No-JS:** all content renders without JavaScript (JS only adds the live status, today highlight, scrollspy and year).

Not verified here: the React port itself (the project source wasn't on this machine; see below), Lighthouse scores,
and a TypeScript compile of `react/*.tsx` (no Node.js on this Mac). Replit Agent's Phase 5 covers those.

## Note on the source code
The Desktop folder `cassidys-pizza-website/` holds only **part 3 of 3** of the original-image archives. The main
archive with the source (`cassidys-pizza-ai-handoff.zip`) wasn't downloaded, so this package was built from the live
site instead. That's fine for the handoff, because Replit Agent edits the source in Replit. If you download the main
zip later, the redesign can also be applied directly to the code here.
