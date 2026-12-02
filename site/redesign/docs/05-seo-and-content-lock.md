# 05 · SEO & content lock

**Rule: no copy, image, alt text, link destination, route, or head tag changes.** The redesign is layout, style and
behavior only. The prototype passes the automated check:

```bash
python3 tools/check_parity.py --candidate-dir prototype
# [OK ] /           39 strings, 9 alts, 8 links checked
# [OK ] /menu       128 strings, 22 alts, 9 links checked
# [OK ] /about      39 strings, 5 alts, 8 links checked
# [OK ] /full-menu  103 strings, 5 alts, 8 links checked
# Parity: PASS
```

Run the same command against the **prerendered production build** after porting (e.g. `--candidate-dir dist/public`).
The baseline is the live prerendered HTML captured 2026-10-04 (`tools/baseline/`).

## Locked: head tags (copy verbatim, already in the prototype `<head>`s)

| Route | `<title>` | Canonical |
|---|---|---|
| `/` | Cassidy's Pizza \| Watsonville, CA — Est. 1975 | https://cassidyspizza.com/ |
| `/menu` | Pizza & Sandwich Menu \| Cassidy's Pizza — Watsonville, CA | https://cassidyspizza.com/menu |
| `/about` | Our Story \| Cassidy's Pizza — Watsonville, CA | https://cassidyspizza.com/about |
| `/full-menu` | Full Pizza Menu \| Cassidy's Pizza — Watsonville, CA | https://cassidyspizza.com/full-menu |

These also stay identical: the meta descriptions, `og:title / og:description / og:url / og:image / og:type`,
`geo.region` / `geo.placename`, `google-site-verification`, the **Restaurant JSON-LD** (same on every page), `sitemap.xml`
and `robots.txt`.

## Locked: H1s

| Route | H1 text |
|---|---|
| `/` | Welcome to Cassidy's Pizza *(now styled as a small "WELCOME TO" label + big name, still one `<h1>`)* |
| `/menu` | Our Menu |
| `/about` | Our Story |
| `/full-menu` | Full Menu |

## Must-fix SEO bug (do this in the port)

- **Delete the client-side `document.title = …` effects** in the Menu and About page components. They overwrite
  the prerendered titles after load (`"Menu | Cassidy's Pizza — Watsonville, CA"` and `"Our Story | …"`). The
  route-level SEO component already sets the correct titles above, so keep that and remove the stray effects.
  (Search the code for `document.title =`.)

## Intentional changes (non-copy)

| Change | Why |
|---|---|
| Viewport meta: removed `maximum-scale=1` | it blocked pinch-zoom (accessibility) |
| Heading levels: menu categories (`Pizzas`, `Appetizers`, `Sandwiches`, `Salads`) are now `<h2>` (they were `<span>`); "Create Your Own" is `<h3>`, "Fresh Toppings" is `<h4>`; "Find Us" is `<h2>` | a cleaner outline, same text |
| Phone, Contact, Order Now and Shop Merch are now real `<a href>` links instead of `<button onClick>` | crawlable, long-press works, middle-click works |
| Google Maps embed URL replaced with `https://maps.google.com/maps?q=Cassidy%27s%20Pizza%2C%201400%20Freedom%20Blvd%2C%20Watsonville%2C%20CA%2095076&z=15&output=embed` | the old URL had placeholder IDs; this one resolves to the real listing |
| "Est. 1975" on About is now part of the seal (with the text kept in the DOM as screen-reader text) | same words, new presentation |
| Per-item "Order Now" buttons on the menu (×20) consolidated | every one dialed the same number; "Order Now" stays in the hero and Build-your-own, and calling is always one tap away |
| The bullet characters in "• Personal", "Pacifico • Coors • …" are drawn by CSS markers | they're formatting, not copy (the parity check treats them that way) |

## New UI strings (not copy; approve or tweak)

These labels are new interface text, kept to a minimum and reusing existing words where possible:

- Live status (top bar + Find Us): `Open now · Closes 10pm` / `Closes 11pm`, `Closed now · Opens 11am`, `Closed now · Opens 11am tomorrow`. The prerendered/no-JS fallback is the existing hours copy.
- `Skip to content` (keyboard users)
- Footer nav link `Full Menu`
- Top bar address `1400 Freedom Blvd., Watsonville, CA` (joins the two existing footer lines)
- Phone action bar: `(831) 724-2271` · `Menu` · `Find Us` (all existing words)
- Screen-reader-only labels: `Cassidy's Pizza on Facebook`, `Cassidy's Pizza on Instagram`, and nav landmarks `Main`, `Footer`, `Quick actions`, `Menu categories`
- Decorative (hidden from screen readers): the seal ring `CASSIDY'S PIZZA • WATSONVILLE, CA • EST. 1975`, tile numbers `01 02 03`, tap numbers

## Pre-existing content issues, left exactly as they are (owner's call)

| Where | Issue |
|---|---|
| Full Menu, Veggie Delight / Pesto Lovers Delight | "zuccini" (the /menu page spells it "zucchini") |
| Full Menu, Mexican Combo | "Jalepeno", and Title Case that differs from the other descriptions |
| About, Good Times award image | `alt="Cassidy's Pizza Logo"`, but it's the Good Times "Best of Santa Cruz" badge |
| Home, merch photos | `alt=""`, though they could be described (hoodie, t-shirt, trucker hat) |
| Home | "Every Pizza" has a capital P |
| Footer | "Serving authentic Italian cuisine…" vs. the parlor positioning everywhere else |

If the owner approves, fixing the first four is a quick SEO/accessibility win. Update `tools/baseline/` afterwards
so the parity check reflects the new truth.
