# Prompt for Replit Agent

**How to use:** upload `cassidys-pizza-redesign.zip` to the root of the Cassidy's Pizza Replit project, then paste
everything below the line into Replit Agent as one message.

---

Implement the Cassidy's Pizza redesign that is packaged in `cassidys-pizza-redesign.zip`.

**Step 0.** Unzip it to `./redesign` at the project root (`unzip -q cassidys-pizza-redesign.zip -d redesign_tmp && mv redesign_tmp/cassidys-pizza-redesign ./redesign && rmdir redesign_tmp`). Then read, in order:
`redesign/README.md`, `redesign/docs/03-page-blueprints.md`, `redesign/docs/04-design-system.md`,
`redesign/docs/05-seo-and-content-lock.md`, `redesign/docs/06-image-map.md`.

The four files in `redesign/prototype/` (`index.html`, `menu.html`, `about.html`, `full-menu.html`) are a finished,
tested, static build of the new design. **They are the source of truth.** Your job is to port them 1:1 into this
existing React + Vite + wouter app. Screenshots of the target are in `redesign/screenshots/after/`.

## Hard rules
1. **Do not change any visible text, image alt text, link destination, route, or `<head>` tag** (title, meta
   description, canonical, og:*, geo, google-site-verification, JSON-LD). Copy text from the prototype HTML exactly,
   including apostrophes, em dashes and existing spellings.
2. **Use the existing images.** Use the current imports/paths (`@assets/...` and `/images/...`; see `06-image-map.md`).
   Do not add, rename, regenerate, compress, or re-crop image files. All cropping is done by the CSS.
3. **Keep the prototype's class names exactly** (`class` → `className`). Do not convert them to Tailwind utilities.
   `cassidys.css` is the design system, and it has been tested to render identically with this app's Tailwind/shadcn
   CSS loaded first.
4. **No new npm packages.** No carousels, framer-motion, scroll-reveal/fade-in wrappers, or `hover:scale` effects on
   these pages.
5. **Prerendering must keep working.** Each route's built HTML must contain the full page content. Nothing may start
   at `opacity-0` waiting for JS, and nothing time-based may render differently on the server vs. the first client
   render (the app hydrates with `hydrateRoot`).
6. **Real links, not buttons:** phone = `<a href="tel:+18317242271">`, Order Now = `tel:` link, Contact =
   `<a href="#contact">`, Shop Merch = `<a href="https://fb1bgw-0t.myshopify.com" target="_blank" rel="noopener noreferrer">`,
   Find Us / address = `https://g.co/kgs/v9bqfdJ`. Internal routes use wouter `<Link href="/menu">` etc.
   (prototype `index.html` → `/`, `menu.html` → `/menu`, `about.html` → `/about`, `full-menu.html` → `/full-menu`).

## Phase 1: global setup
1. Copy `redesign/prototype/css/cassidys.css` to `client/src/styles/cassidys.css` and import it in
   `client/src/main.tsx` **after** `./index.css`.
2. Copy `redesign/react/*` (`hours.ts`, `useOpenStatus.ts`, `useScrollSpy.ts`, `Stamp.tsx`, `Icons.tsx`) to
   `client/src/components/redesign/`. These were written for this app but not compiled outside it, so fix any
   TypeScript or lint errors in place.
3. In `client/index.html`:
   - add `class="cp-site"` to `<body>`
   - add the three font `<link>` tags from `04-design-system.md` → "Fonts"
   - change the viewport meta to `width=device-width, initial-scale=1.0` (remove `maximum-scale=1`)
   - remove the `replit-dev-banner.js` `<script>` if it's there
4. In `client/src/index.css`, remove the `@import` for Playfair Display / Source Sans Pro / Dancing Script. Leave the
   Tailwind directives and shadcn variables alone.

## Phase 2: shared layout (used by all four pages)
Build these from the prototype markup, in this order inside one `SiteLayout` component:

1. `<a class="cp-skip" href="#main">Skip to content</a>`
2. **TopBar** (`.cp-topbar`): `const status = useOpenStatus()`. While `status` is `null` (prerender and first
   render), show the existing hours text `Sun-Thurs 11am-10pm · Fri-Sat 11am-11pm`. Once it's set, show
   `status.text` and put `data-state={status.state}` on the `.cp-status` element.
3. **SiteHeader** (`.cp-header`): set `aria-current="page"` on the active nav link using wouter's `useLocation()`
   (`/full-menu` marks **Menu**). Contact is `<a href="#contact">`.
4. `<main id="main">{children}</main>`
5. **VisitSection** (`.cp-visit`, `id="contact"`): render the hours rows from `HOURS_ROWS`. Add `className="is-today"`
   to the row whose `days` include `status.today` (only when `status` is set). The status line is
   `<p className="cp-hours__status" data-state={status?.state} hidden={!status}>`. Use the map iframe URL from the
   prototype; it replaces the old one, which had placeholder IDs.
6. **SiteFooter** (`.cp-footer`): keep the existing © year logic.
7. **MobileActionBar** (`.cp-actionbar`).

Use `SiteLayout` on `/`, `/menu`, `/about` and `/full-menu` in place of the old Navbar/Footer. You can leave the
shadcn `<Toaster />` mounted.

## Phase 3: pages
Port the `<main>` content of each prototype page exactly: same element order, nesting, classes and text.
- **Home** ← `prototype/index.html`. Use `<Stamp className="cp-hero__stamp" />` for the seal.
- **Menu** ← `prototype/menu.html`. Category bar: `const active = useScrollSpy(["pizzas","appetizers","sandwiches","salads"])`.
  Give the active link `className="is-active"` and `aria-current="true"`. You may render the items from the existing
  menu data array, but the output must match the prototype: the Combination tile gets `cp-pie--feature`,
  appetizers split into **Wings** and **Bread**, Sandwiches and Salads sit side by side, and there are no per-item
  Order Now buttons.
- **About** ← `prototype/about.html`. Use `<Stamp className="cp-quality__stamp" />`.
- **Full Menu** ← `prototype/full-menu.html`.

JSX conversion notes: `style="object-position: 42% center"` → `style={{ objectPosition: "42% center" }}`;
`referrerpolicy` → `referrerPolicy`; `allowfullscreen` → `allowFullScreen`; keep `width`, `height`,
`loading="lazy"` and `decoding="async"` on images. Give the hero image high fetch priority in whatever way this
React version accepts without warnings, or drop it if it warns. Inline SVG icons → `Icons.tsx`.

## Phase 4: clean-up and SEO fixes
1. **Delete the client-side `document.title = ...` effects** in the Menu and About page components (search for
   `document.title =`). They overwrite the prerendered SEO titles. Keep the SEO component that sets the per-route
   titles and descriptions.
2. Remove the old carousels, merch slideshow and scroll-reveal wrappers from these pages. Delete component files only
   if nothing else imports them.
3. Make sure no element on these pages still uses `gold-border`, `vintage-texture`, `font-dancing` or `font-playfair`.

## Phase 5: verify (all must pass before you report back)
1. `npm run build`, plus whatever prerender step this project uses.
2. `python3 redesign/tools/check_parity.py --candidate-dir <folder with the prerendered HTML, e.g. dist/public>`
   must print **Parity: PASS**. If it lists a missing string, alt, link or head tag, fix the port, not the checker
   or the baseline.
3. Visual check at 375, 768 and 1440 px against the prototype and `redesign/screenshots/after/`:
   - no horizontal scrolling
   - the action bar shows only below 900 px and doesn't cover content
   - the header is sticky only at 900 px and up
   - the menu category bar sticks and highlights the section in view
4. Behavior check:
   - phone links dial and Contact jumps to Find Us
   - Shop Merch opens Shopify in a new tab, and Find Us opens Google Maps
   - the open/closed status appears right after load
   - **no hydration warnings or console errors**
5. Report back with: the files you changed, the full parity output, and any place you deviated from the prototype
   and why.
