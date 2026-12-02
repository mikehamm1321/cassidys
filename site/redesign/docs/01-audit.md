# 01 · Audit: why cassidyspizza.com reads as AI-generated

Audited 2026-10-04 against the live site (Home, Menu, Full Menu, About) at 1440 px desktop and 375 px phone.
Before screenshots: `../screenshots/before/`.

The site's raw material is strong. It has a real 1975 story, a professional food shoot (the `DMP_CassidysPizza-*` photos),
a shingled storefront with a pole sign, an arcade room, a ribbon-cutting clipping and a Good Times "Best of" award.
None of that comes through, because everything is poured into the default Replit Agent template
(React + Tailwind + shadcn/ui + lucide icons) and dressed in the most common "Italian restaurant" styling. The giveaways
fall into four groups.

---

## A. Visual tells (the look)

| # | What's on the site | Why it reads as AI / template |
|---|---|---|
| A1 | **Playfair Display + Dancing Script + Source Sans Pro** | This is the stock "Italian restaurant" font trio generators reach for. The script face shows up on section titles, captions, the tagline and the menu header, so nothing feels chosen. |
| A2 | **Burgundy + gold with a "gold-border" glow on every button** (3 px gold border, inner ring, 20 px gold glow) | Glow borders and `hover:scale-105` on buttons are classic generated-UI decoration. They signal "premium" without any reference to the brand. |
| A3 | **Full-screen hero photo, 30% black overlay, centered white headline, two centered buttons** | This is the single most common AI landing-page hero. The H1 "Welcome to Cassidy's Pizza" set as a centered 72 px serif over a darkened photo is the template default. |
| A4 | **Everything centered, every section the same** (`py-20 max-w-7xl mx-auto px-4`) | Uniform rhythm and no grid variation. Every block has the same weight, so nothing leads. |
| A5 | **"Vintage texture"** is an SVG of three white dots at 3–5% opacity on cream | It's invisible. It's a token "vintage" gesture rather than an actual texture or material. |
| A6 | **Three different logos** (chef line art in the header, full-color badge in the footer, and the Good Times award badge labelled "Logo" on About) | There's no single brand mark, which reads as assembled rather than designed. |
| A7 | **Gradient-to-black caption overlays** on photos with centered script captions | A stock carousel-slide treatment. |

## B. Layout tells (the structure)

| # | What's on the site | Problem |
|---|---|---|
| B1 | **Three carousels on the homepage** (Commitment, Beer, Merch), each with chevrons and dots | Carousels hide two-thirds of the content behind clicks. On phones the slides are tiny and the controls overlap the photos. They're also the most recognizable generated-site pattern. |
| B2 | **Merch carousel is a full-viewport (`h-screen`) slideshow** of product shots on grey, with no heading | A hoodie fills an entire screen. It's the biggest block on the page and has the least to say. |
| B3 | **Feature captions with no explanation** ("Fresh Ingredients", "Local Favorite", "Spacious Dining") floating on slides | These read like placeholder feature cards. |
| B4 | **Menu = 20 identical shadcn cards** (photo, title, description, full-width "Order Now" button) | Every card has the same weight and the same CTA, and it reads as a product grid rather than a pizzeria menu. All 20 buttons do the same thing (dial the phone). |
| B5 | **Menu page sticky header covers ~35% of the phone screen** (title + 4 pill tabs + call button, all sticky) | See `before/menu-mobile-sticky-header-covers-35pct.jpg`. You read the menu through a slot. |
| B6 | **The information visitors come for (hours, address, open now?) is only in the footer** | People open a pizzeria's site to check hours, call, find the menu, or get directions. None of that is above the fold except the phone button. |
| B7 | **"50 Years Strong / 3 Generations" stat counters** and an "Est. 1975" pill badge | Stat counters are a template trope. Here they were styled like a SaaS metric strip. |

## C. Interaction tells

| # | What's on the site | Problem |
|---|---|---|
| C1 | **Scroll-reveal fade-ins** (`opacity-0 translate-y-10` until in view) | Sections are blank until JS runs and the observer fires (see `before/home-desktop-blank-while-scrolling.jpg`). The prerendered HTML ships them invisible. |
| C2 | **Phone numbers and "Order Now" are `<button>`s** that call `window.open("tel:…")` | You can't long-press to copy, crawlers see no tel link, and on desktop it throws a protocol prompt. |
| C3 | **"Contact" in the nav is a button** that scrolls to the footer | It isn't a link, so there's no URL, no middle-click, and screen readers announce it as a button. |
| C4 | **"Shop Merch" is a button** with `window.open()` | Same issue: there's no real link to the Shopify store. |
| C5 | **Footer "Get social! Follow us on here" with an `animate-bounce` arrow** | A generated-UI gimmick. |
| C6 | **`maximum-scale=1` in the viewport meta** | It blocks pinch-zoom, which is an accessibility failure flagged by Lighthouse. |

## D. Technical / SEO bugs found along the way

| # | Finding | Impact |
|---|---|---|
| D1 | **Client-side title overrides.** Menu and About run `document.title = "Menu \| Cassidy's Pizza — Watsonville, CA"` / `"Our Story \| …"` after load, overwriting the prerendered SEO titles "Pizza & Sandwich Menu \| …" / "Our Story \| …". | Google renders JS, so it can index the weaker title. Visible in the browser tab after load. **Fix: delete those `document.title =` effects.** |
| D2 | **Google Maps embed uses placeholder IDs** (`!1s0x808e40c2c2c2c2c2%3A0x1234567890abcdef`, `!4v1234567890123`) | It's a fabricated embed URL, a strong "generated" tell. It happens to land near the right spot but doesn't reference the real place. Replaced with a query embed that resolves to the actual listing (4.5★, 702 reviews). |
| D3 | **Footer logo is a 4186×3453 PNG (638 KB) shown at 160 px**; hero is 929 KB; arcade photo 745 KB | Slow first paint on phones. (Images stay the same, but resized exports are recommended in `06-image-map.md`.) |
| D4 | **No `width`/`height` on images** | Layout shift while images load. |
| D5 | **Replit dev-banner script in production HTML** (`replit-dev-banner.js`) | An extra request and a "built on Replit" tell in the source. |
| D6 | **Merch images have `alt=""`** and the Good Times award badge has `alt="Cassidy's Pizza Logo"` | Left unchanged (alt text is locked), but flagged for the owner in `05-seo-and-content-lock.md`. |

---

## Summary

The copy and photos aren't the problem. The site looks generated because:

1. it uses the default **font trio, color glow and centered hero** of AI restaurant templates,
2. it hides content in **carousels and fade-ins**,
3. it treats a pizzeria menu like a **product card grid**, and
4. it buries what a hungry person needs (**open now? where? call**) in the footer.

The redesign (docs 02–04) fixes all four without changing a word of copy, any image, or any SEO tag.
