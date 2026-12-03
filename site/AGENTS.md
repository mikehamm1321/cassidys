# Coding agent handoff

(This file is the source for Codex and Claude Code; `CLAUDE.md` points to it.)

## Start here

Read README.md and handoff/VALIDATION.md, then inspect the current source.
This folder is the complete current runnable website, not a redesign proposal.

Use npm ci, npm run dev, npm run build and npm start. Install dev dependencies too.
Node.js 20.19+ is recommended. Express serves the frontend and API on port 5000.
There is no secret or database setup needed for the visible restaurant website.
The export omits the Replit server's optional reusePort listen flag for portability.

## Current design decisions

- Preserve the current React implementation, not the static reference homepage.
- Home has three looping, auto-advancing photo carousels: Our Commitment,
  beer/pizza photos, and merchandise.
- No numbered photo captions and no pause/play buttons.
- Keep swipe, arrow keys, previous/next buttons, and dot navigation.
- Automatic rotation pauses on hover/focus, when offscreen, and for reduced motion.
- The beer section has only the exact heading "Premium beer selection".
  Do not reintroduce the Pacifico/Coors/Hazy IPA/Modelo list.
- Keep the current photos, alt text, public copy, destinations and route-specific
  SEO unless the owner explicitly requests changes.
- Keep phone links as tel:+18317242271; Contact targets #contact.
  Merchandise links open the existing Shopify store in a new tab safely.
- Original redesign files in redesign/ are historical design references.
  Their static image grids and old beer-name list are NOT the current homepage.

## Architecture

React 18 + TypeScript + wouter + Vite, served by Express.
Aliases: @ → client/src; @shared → shared; @assets → attached_assets.
CSS order: index.css, styles/cassidys.css, then styles/home-carousel.css.
Do not flatten or rename asset paths; some filenames contain spaces/apostrophes.

Public routes: /, /menu, /about, /full-menu.
Route metadata lives in client/src/seo.ts and is applied both on the server and
on browser navigation. client/src/entry-server.tsx renders markup; the build's
scripts/prerender.ts writes each page. Keep hydrateRoot and deterministic first
renders: live Pacific-time hours appear only after mounting.

## Verification

- npm run build
- npm run check (known existing storage.ts errors; see validation notes)
- npx tsx scripts/verify-redesign-status.ts
- python3 redesign/tools/check_parity.py --candidate-dir dist/public
  (five intentional homepage copy differences are documented)
- Optional browser tests use an already-installed Chromium and existing ws.
  See scripts/verify-home-carousels.mjs; start Chromium with remote debugging on
  port 9222 first. These tests are not required just to start the app.

Do not change the parity checker or historical baseline to hide discrepancies.
Do not publish, change DNS, connect production data, or add credentials without
the owner's direction.
