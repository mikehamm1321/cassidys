#!/usr/bin/env python3
"""Export one self-contained, secret-free project folder for Claude Code."""
import hashlib
import json
import re
import shutil
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "generated-artifacts"
STAGE = OUTPUT / "cassidys-pizza-website"
ARCHIVE = OUTPUT / "cassidys-pizza-website-claude-code.zip"

README = """# Cassidy's Pizza — complete website handoff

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

## Hand this to Claude Code

Open this folder with Claude Code. It will find `CLAUDE.md` automatically.
Suggested first prompt:

> Read CLAUDE.md and handoff/VALIDATION.md. Run this exact website locally.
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
"""

CLAUDE = """# Claude Code handoff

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
"""


def assemble():
    OUTPUT.mkdir(exist_ok=True)
    if STAGE.exists():
        raise SystemExit(f"Refusing to overwrite existing export folder: {STAGE}")
    STAGE.mkdir()
    for directory in ("client", "server", "shared", "scripts", "redesign", "dist"):
        shutil.copytree(
            ROOT / directory, STAGE / directory,
            ignore=shutil.ignore_patterns("node_modules", "__pycache__", "*.pyc", ".DS_Store", ".env", ".env.*"),
        )
    for filename in (
        "package.json", "package-lock.json", "tsconfig.json", "vite.config.ts",
        "tailwind.config.ts", "postcss.config.js", "components.json",
        "drizzle.config.ts", "replit.md", ".replit", ".gitignore", ".replitignore",
    ):
        shutil.copy2(ROOT / filename, STAGE / filename)

    # Match the actual quote delimiter so filenames containing apostrophes survive.
    references = set()
    for directory in ("client", "server", "shared", "scripts"):
        for path in (ROOT / directory).rglob("*"):
            if path.is_file() and path.suffix in (".ts", ".tsx", ".js", ".mjs", ".css", ".html"):
                references.update(match[1] for match in re.findall(
                    r"""(["'])@assets/(.*?)\1""", path.read_text(encoding="utf-8"),
                ))
    (STAGE / "attached_assets").mkdir()
    for relative in sorted(references):
        source = ROOT / "attached_assets" / relative
        if not source.is_file() or ".." in Path(relative).parts:
            raise SystemExit(f"Invalid or missing source asset: {relative}")
        destination = STAGE / "attached_assets" / relative
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(source, destination)

    (STAGE / "README.md").write_text(README, encoding="utf-8")
    (STAGE / "CLAUDE.md").write_text(CLAUDE, encoding="utf-8")
    server = STAGE / "server/index.ts"
    server.write_text(server.read_text().replace("    reusePort: true,\n", ""))
    handoff = STAGE / "handoff"
    handoff.mkdir()
    asset_paths = sorted(
        list((STAGE / "attached_assets").rglob("*"))
        + list((STAGE / "client/public").rglob("*")),
    )
    assets = [
        {"path": str(p.relative_to(STAGE)), "bytes": p.stat().st_size,
         "sha256": hashlib.sha256(p.read_bytes()).hexdigest()}
        for p in asset_paths if p.is_file()
    ]
    (handoff / "ASSET_MANIFEST.json").write_text(
        json.dumps({"source_referenced_asset_count": len(references), "files": assets}, indent=2) + "\n",
        encoding="utf-8",
    )
    return {"folder": str(STAGE.relative_to(ROOT)), "asset_count": len(assets)}


def archive():
    # Run after validation so its results and all checksums are in the ZIP.
    def included(path):
        return path.is_file() and not {"node_modules", "__pycache__", ".git"}.intersection(
            path.relative_to(STAGE).parts
        )
    files = sorted(p for p in STAGE.rglob("*") if p.is_file()
                   and included(p))
    checksums = {str(p.relative_to(STAGE)): hashlib.sha256(p.read_bytes()).hexdigest()
                 for p in files if p.name != "FILE_SHA256.json"}
    (STAGE / "handoff/FILE_SHA256.json").write_text(json.dumps(checksums, indent=2) + "\n")
    files = sorted(p for p in STAGE.rglob("*") if p.is_file()
                   and included(p))
    with zipfile.ZipFile(ARCHIVE, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as zipped:
        for path in files:
            zipped.write(path, str(Path(STAGE.name) / path.relative_to(STAGE)))
    if ARCHIVE.stat().st_size >= 100 * 1024 * 1024:
        raise SystemExit("Archive exceeds the download limit; do not present it.")
    with zipfile.ZipFile(ARCHIVE) as zipped:
        assert zipped.testzip() is None
        assert all(p.startswith(STAGE.name + "/") for p in zipped.namelist())
    return {"archive": str(ARCHIVE.relative_to(ROOT)), "bytes": ARCHIVE.stat().st_size, "files": len(files)}


if __name__ == "__main__":
    import sys
    print(json.dumps(archive() if "--archive" in sys.argv else assemble(), indent=2))
