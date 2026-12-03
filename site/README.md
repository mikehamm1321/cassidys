# Cassidy's Pizza — complete website handoff

This is the current website, including the latest homepage carousel changes.
Extract this ZIP once. Everything needed lives inside this single project folder.
No image recompression, new design, or source-code migration was performed.

## Run locally

Use Node.js 20.19+ (Node 22 LTS also works) and npm. In this folder:

```sh
npm ci
npm run dev
```

Open http://localhost:5000. Keep all dependencies installed; do not use
`npm ci --omit=dev`. The server's current build imports Vite tooling at runtime.
On Windows use WSL, macOS, or Linux: the existing npm scripts use POSIX environment
variable syntax. If port 5000 is busy, `PORT=5001 npm run dev` changes it.

## Production build

```sh
npm run build
npm start
```

The included `dist/` is a production snapshot. After installing dependencies, you
can use `npm start` without rebuilding; rebuild after editing source files.
The four public pages are fully pre-rendered, then hydrated by React.
Do not open index.html with file:// or use a Vite-only server instead of Express.
For portability the export removes `reusePort: true` from the server's listen
options. This changes no website behavior and does not alter the live project.

## Online ordering link

The "Order Online" buttons (header, home hero, menu page, about page, mobile bar) appear only when the build setting `VITE_ORDER_URL` is set to the ordering site's address, for example `https://order.cassidyspizza.com`. It must start with `https://` (`http://localhost` is allowed for testing). If it is empty or invalid, the site builds exactly as before with no ordering buttons. Phone links are never changed.

The value is read at build time and baked into the pages, so changing it needs a rebuild. On Replit, add `VITE_ORDER_URL` in the deployment's Secrets/environment settings, then rebuild and redeploy. Locally: `VITE_ORDER_URL=https://order.cassidyspizza.com npm run build`.

Check a build with `node scripts/verify-order-links.mjs --expect <url>` or `--expect none`.

## Hand this to a coding agent

Open this folder with Codex or Claude Code. Codex loads `AGENTS.md` automatically; Claude Code loads `CLAUDE.md`,
which points to it. Suggested first prompt:

> Read AGENTS.md and handoff/VALIDATION.md. Run this exact website locally.
> Preserve its current design, copy, images, SEO and homepage carousel behavior.
> Do not restore the old static homepage prototype. Report any setup issues
> before changing unrelated code. Then wait for my next editing request.

## Folder guide

| Folder/file | Purpose |
|---|---|
| client/src/pages/ | Home, Menu, About, Full Menu and the existing not-found page |
| client/src/components/redesign/ | Shared layout, carousels, hours, icons and seals |
| client/src/styles/ | Approved design system plus homepage carousel overrides |
| client/public/ | Public images, favicon, social image, sitemap and robots.txt |
| attached_assets/ | Every asset referenced by current source, at original bytes |
| server/ | Express server, local development rendering and production serving |
| shared/ | Existing shared types and schema definitions |
| scripts/ | Pre-rendering, checks and this export utility |
| dist/ | Ready-built production snapshot |
| redesign/ | Original design reference, helper files, screenshots and parity tools |
| handoff/ | Verification notes, asset inventory and file checksum manifest |
| package.json, package-lock.json | Exact dependency definitions |

## Important limits and known issues

- No credentials, environment secrets, database dumps, Git history,
  node_modules, previous exports or private agent/profile files are included.
- The public website does not need a database or API keys to run. Do not run
  `npm run db:push` to preview it. Database configuration and old API placeholders
  remain in source, but are not a working ordering or email-sending system.
- Google Fonts and Google Maps require internet access; phone, social and
  Shopify links retain their existing destinations.
- npm run check currently reports three pre-existing errors in server/storage.ts.
  They are documented in handoff/VALIDATION.md; the website still builds and runs.
- The original parity check deliberately flags five homepage copy changes
  explicitly requested by the owner. Do not restore the removed beer list just
  to make that original baseline pass.
- Unused original-photo libraries, uploaded ZIPs/text instructions and previous
  export archives are excluded. Every source-referenced asset and every public
  website asset is included. The website requires no supplemental download.
