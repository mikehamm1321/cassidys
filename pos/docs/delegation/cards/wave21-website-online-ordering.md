# Wave 21: the website and online ordering (2026-11-29)

Owner's request: make cassidyspizza.com work with the POS's online ordering, and prepare the
ordering service to run on Replit so the phone agent can reach the hub. Three repositories stay
separate (decided 2026-11-29, reasons in the session entry): `cassidys-pos`,
`cassidys-phone-ordering`, `cassidyspizzasite`. They meet only through the ordering service's
address and keys.

## Decisions taken by the lead

- **Address:** ordering lives at `order.cassidyspizza.com`, its own Replit deployment of
  `apps/cloud-api` + `apps/ordering` (Q-58 recommendation). The website only links to it.
- **The website's link is a build setting** (`VITE_ORDER_URL`). Unset, the site shows no
  online-ordering button at all, so it can be merged and published before ordering is live
  without a dead link. Phone links stay exactly as they are (site CLAUDE.md).
- **No live "accepting orders" check on the website** in this wave: the storefront itself says
  when the shop is not taking orders and gives the phone number. A status check would need a
  CORS change on the ordering service or a proxy in the site's server; not worth it yet.
- **The site's demo `/api/menu` and `/api/orders` routes go.** Nothing calls them, and an
  order route that answers "success" and stores nothing must not exist next to real ordering.
- **The storefront takes the site's look** (colours, Fraunces/Barlow, logo, a link back), with
  self-hosted fonts: its content policy (`default-src 'self'`) blocks Google Fonts, and that
  policy is not loosened.
- **Node on Replit:** the root `engines` (`>=26`, `engine-strict=true`) stays for the hub. The
  ordering service starts on Node 22 (checked 2026-11-29, in memory). Replit gets Node 26 if it
  can; otherwise a tested, documented override for the ordering service only.
- **Nothing is deployed, bought, published or pointed at a domain** in this wave (H-SPEND,
  H-PROD; site CLAUDE.md). Everything ends on branches `claude/nifty-brahmagupta-pviju8`.

## Cards

| Card | Tier / model | Why that tier | Owns | Repo |
|---|---|---|---|---|
| W21-A1 site order links | 3 Sonnet | buttons following the site's own components; no money, no personal data | `client/src/**` (order links), `client/src/lib/ordering.ts`, `server/routes.ts`, `scripts/verify-order-links.mjs`, `README.md`, `.env.example` | cassidyspizzasite (no worktree: only agent in that repo) |
| W21-B1 storefront look | 3 Sonnet | styles, assets, header markup only; any change to ordering logic is out of scope and would be redone at tier 4 | `apps/ordering/**` | cassidys-pos, worktree |
| W21-R1 Replit facts | 3 Sonnet (researcher) | vendor docs that decide a paid hosting setup | `.agent-drafts/W21-R1/` | read-only |
| W21-B2 Replit readiness | 3 Sonnet | deployment config and runbook; tests decide, no code logic | `.replit`, `replit.nix`, `scripts/ordering/**`, `docs/runbooks/online-ordering-deploy.md`, `.agent-drafts/W21-B2/` | cassidys-pos, worktree; two phases (research answer in between) |
| W21-V1 click-through | 2 Haiku | clicking through screens, 10-line report | nothing | after A1 and B1 are integrated |
| W21-RV review | 4 Opus | the online ordering path, a content policy, deployment secrets | nothing | after integration, given the diffs not the lead's conclusions |
| Lead | | plan, cards, merges, PROGRESS, owner | `docs/PROGRESS.md`, this file | both |

Order: A1, B1, R1 and B2 phase 1 run together. B2 phase 2 starts when R1 is back. V1 and RV run
once A1 and B1 are merged. Merges one at a time, scoped checks first, the POS full gate last.
