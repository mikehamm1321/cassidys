# Handoff verification

## Checks completed on this exported copy

- Dependency manifest/lockfile consistency: `npm ls --package-lock-only --depth=0` passed.
- `npm run build` passed from this exported folder and regenerated its included
  production build and pre-rendered pages.
- Started the exported production server and fetched `/`, `/menu`, `/about`,
  and `/full-menu`: all returned full page content and matching current SEO tags.
- All 40 production resources referenced by those pages returned HTTP 200.
- The 49 source-referenced/public assets in `ASSET_MANIFEST.json` match the
  workspace originals byte-for-byte. Images were not compressed or altered.
- The home page includes all three carousels in its initial HTML, no numbered
  image captions, no pause/play controls, and the exact current beer heading.
- Opening-hours tests passed at ten boundary times and both Pacific-time DST
  fall-back times.
- Visually checked the exported production home page at 1440 pixels wide.
- Current homepage browser behavior was also verified before packaging at
  375/768/1440 pixels: arrows, dots, keyboard control, touch swiping, automatic
  rotation, reduced-motion behavior, and no hydration/console errors.

The export build used the workspace's existing installed dependencies through
Node's normal parent-directory lookup. A fresh online `npm ci` in an unrelated
machine was not performed here. The ZIP excludes all dependency folders and Vite
dependency caches; install from the included lockfile on the receiving machine.

## Known pre-existing TypeScript errors

`npm run check` currently reports:

```text
server/storage.ts(1,10): error TS2305: Module '"@shared/schema"' has no exported member 'users'.
server/storage.ts(1,22): error TS2305: Module '"@shared/schema"' has no exported member 'User'.
server/storage.ts(1,33): error TS2305: Module '"@shared/schema"' has no exported member 'InsertUser'.
```

These are in legacy storage scaffolding, not the current public-page components.
They do not prevent the tested build/server from running. Do not invent a user
database or authentication system merely to silence these imports.

## Historical content-parity baseline

The original unmodified checker remains in `redesign/tools/check_parity.py`.
It reports these five intentional homepage differences:

```text
copy missing: 'Premium Beer Selection'
copy missing: 'Pacifico'
copy missing: 'Coors'
copy missing: 'Hazy IPA'
copy missing: 'Modelo'
```

The owner explicitly replaced the capitalized old heading and the beer-name
list with only **Premium beer selection**. Those differences are expected.
Menu, About and Full Menu still pass their original checks. No missing alt text,
links or SEO changes were reported. Do not revert the homepage to silence the
historical baseline.

## Portability and scope

- The only export-time runtime adaptation removes `reusePort: true` from
  `server/index.ts` and rebuilds `dist/`. This avoids an unnecessary
  platform-specific listen option; the live workspace is unchanged.
- No packages were added or upgraded.
- No secrets or environment-file contents were copied.
- The public website does not need a database or credentials to preview.
- Existing backend ordering/contact/business-information endpoints contain
  legacy placeholders; they are not a production commerce or email service.
- Keep all npm dependencies installed because the server currently imports
  Vite tooling even in its production bundle.
- Check `handoff/FILE_SHA256.json` for the complete archive file inventory.
