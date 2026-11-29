# 03 · Page blueprints (old → new, section by section)

The **prototype HTML is the source of truth** for markup, class names and text (`../prototype/*.html`).
This doc explains the intent behind each section so the React port keeps it. Routes are unchanged:
`/` · `/menu` · `/about` · `/full-menu`.

Breakpoints used by the CSS: **< 900 px = phone/tablet layout**, **≥ 900 px = desktop layout**
(plus a few component tweaks at 480 / 560 / 640 / 760 / 1024 / 1100).

---

## Shared on every page

| Order | Component | Classes | Notes |
|---|---|---|---|
| 0 | Skip link | `.cp-skip` | "Skip to content" → `#main` |
| 1 | **Top bar** | `.cp-topbar` | Left: live status (`[data-cp-status]`). The prerendered text is the hours copy *"Sun-Thurs 11am-10pm · Fri-Sat 11am-11pm"*, and after mount it becomes *"Open now · Closes 10pm"*. Right: address (hidden < 700 px) → Google Maps, phone → `tel:`. |
| 2 | **Header** | `.cp-header` | Chef line-art logo + *"Best Pizza in Town"* → `/`. Nav: Home · Menu · About · Contact (`#contact`). Desktop: sticky, 80 px, phone button on the right. Phone: **not sticky**; nav becomes a full-width row under the logo (4 short links fit, so no hamburger). `aria-current="page"` on the active link. |
| 3 | `<main id="main">` | | page content |
| 4 | **Find Us** band | `.cp-visit#contact` | Replaces the footer's info column. H2 "Find Us"; address (→ Maps), phone, hours list with today highlighted + live status; "Get social! Follow us on here" + Facebook/Instagram; **working map embed** on the right (stacks below on phones). |
| 5 | **Footer** | `.cp-footer` | Full-color chef badge, "Cassidy's Pizza", "Best Pizza in Town", the brand paragraph, footer nav (adds a Full Menu link), © line, "Website by Michael Hammill Consulting". The bouncing arrow is removed. |
| 6 | **Phone action bar** | `.cp-actionbar` | Fixed bottom, phones only (< 900 px): **(831) 724-2271** (burgundy) · **Menu** · **Find Us** (→ Maps). `body.cp-site` gets bottom padding so it never covers content. |

---

## Home `/`

| Old | New | Classes |
|---|---|---|
| Full-screen photo, dark overlay, centered "Welcome to Cassidy's Pizza", script tagline, 2 glowing buttons | **Split hero.** Left: small tracked label "WELCOME TO" + giant Fraunces "Cassidy's Pizza" (one `<h1>`, same text), italic burgundy tagline, lead paragraph, buttons **View Our Menu** (→ `/menu`) and **Order Now** (→ `tel:`). Right: the CP2 portrait photo at its native 4:5 (it was a portrait photo cropped to landscape before) with the **Est. 1975 seal** overlapping. Phone: text first, photo below at 5:4. | `.cp-hero`, `.cp-hero__welcome`, `.cp-hero__name`, `.cp-hero__tagline`, `.cp-hero__lead`, `.cp-hero__actions`, `.cp-hero__photo`, `.cp-hero__stamp` |
| "Our Commitment" script title + 3-slide carousel | **Intro row** (H2 left, statement right, in Fraunces) + an **asymmetric photo grid** with all 3 photos visible: tall "Fresh Ingredients" left, "Local Favorite" and "Spacious Dining" stacked right. Captions are paper labels (01/02/03). Phone: stacked. | `.cp-intro`, `.cp-statement`, `.cp-bento`, `.cp-tile` |
| Beer carousel + arcade banner | **"The parlor," a dark section.** Beer taps + Modelo pizza as a side-by-side pair, "Premium Beer Selection" and a **numbered tap list** (Pacifico · Coors · Hazy IPA · Modelo, same words). Arcade photo offset lower on the right with the arcade line in large italic. | `.cp-night`, `.cp-parlor__grid`, `.cp-diptych`, `.cp-taplist`, `.cp-arcade` |
| Full-screen merch carousel + "Shop Merch" button | **One big link** to the Shopify store: "Shop Merch" as a heading-size label with an arrow, then hoodie / tee / hat side by side. The whole block is clickable and opens in a new tab. | `.cp-merch`, `.cp-merch__head`, `.cp-merch__grid` |

## Menu `/menu`

| Old | New | Classes |
|---|---|---|
| Sticky photo header with script "Our Menu", 4 pill tabs and a call button (≈35% of a phone screen) | **Page head** (big "Our Menu" + "Call to Order: (831) 724-2271" button) that scrolls away, then a **slim sticky category bar** (Pizzas · Appetizers · Sandwiches · Salads) with anchor links `#pizzas` etc. and **scrollspy**. On phones it scrolls horizontally and keeps the active tab in view. | `.cp-pagehead`, `.cp-catnav` |
| "Pizzas" (a `<span>`) + intro | `<h2>` "Pizzas" with the intro right-aligned, over a 2 px ink rule (menu-board header) | `.cp-menu-section#pizzas`, `.cp-menu-head` |
| "Create Your Own" card + separate toppings card | **Build-your-own block**: photo left, then "Create Your Own", description, **Order Now**, and "Fresh Toppings" as a 2/3/4-column dotted list (meats then veggies, column order). | `.cp-byo`, `.cp-toppings` |
| 10 specialty cards, each with an "Order Now" button | **Menu grid**: 3 columns on desktop, using the photographer's 3:2 framing. *Combination* (the house pie) spans the full row. Phones get a compact list with 96 px thumbnails. **The per-item buttons are removed** because every one dialed the same number; ordering stays one tap away (header, action bar, order band). | `.cp-pies`, `.cp-pie`, `.cp-pie--feature` |
| Appetizers cards | Two columns, **Wings** and **Bread**, as compact rows with 88 px thumbnails | `.cp-cols`, `.cp-item` |
| Sandwiches, Salads (one item each, full-width sections) | Side by side on desktop, each with its own `<section id>` so the anchors still work | `.cp-cols`, `.cp-item--lg` |
| "Looking for pizza sizes…" + link | Dashed callout with "See the full menu →" | `.cp-callout`, `.cp-link` |
| "Ready to Order?" band | Burgundy band: heading + line left, mustard phone button + address right | `.cp-orderband` |

## Full Menu `/full-menu`

A **printable menu sheet**: cream card, double-rule border, centered "Full **Menu**".
- CREATE YOUR OWN PIZZA: Sizes · Crust options · Fresh toppings (2 columns)
- the combination pizza photo as a wide band
- SPECIALTY COMBINATIONS: 10 items in 2 columns
- a row of three: APPETIZERS (garlic bread photo), SANDWICHES (sandwich photo + note), and **LUNCH SPECIALS as a dark specials card** with a mustard "MON-FRI 11-4" tag
- sheet footer: CASSIDY'S PIZZA, address, phone (now a `tel:` link), "WE DELIVER • NOW OPEN AT 11:00AM EVERY DAY"
- `@media print` hides site chrome and photos, so it prints as a clean one-pager

Classes: `.cp-sheet-page`, `.cp-sheet`, `.cp-sheet-h2`, `.cp-sheet-h3`, `.cp-dots`, `.cp-combos`, `.cp-sheet-trio`, `.cp-lunch`, `.cp-sheet__foot`, `.cp-backlink`.

## About `/about`

| Old | New | Classes |
|---|---|---|
| Full-bleed storefront photo with script "Our Story" (the source photo is only 480 px wide, so it was blurry) | **Story hero**: "Our Story" (H1) + "A Watsonville Tradition" + both paragraphs + **50 / 3** stats as big Fraunces numerals on a rule. Right: the storefront shown at its **native size as a photo print** (white border, slight tilt), so it's sharp. | `.cp-story`, `.cp-prose`, `.cp-stats`, `.cp-print` |
| Family photo + "logo" + serving photo in a grid | **Press wall**: the family photo is actually a **newspaper clipping of the ribbon cutting**, so it's shown whole like a clipping, with the **Good Times "Best of" badge** as a sticker on the corner. | `.cp-press`, `.cp-family`, `.cp-award` |
| "Quality You Can Taste" text | Serving photo (4:5) with the **Est. 1975 seal** + H2 + 2 paragraphs + the closing line as a pull quote | `.cp-quality`, `.cp-pull` |
| "Come Visit Us" | Burgundy band (same as Menu's order band): heading, address, "Call (831) 724-2271" | `.cp-orderband` |
