# Cassidy's

Everything for the restaurant, contained in one place.

| Part | Where it lives now |
|---|---|
| POS (in-shop) | `pos/` here (moved Dec 2, 2026 with its history; CI in `.github/workflows/pos-ci.yml`). The old `cassidys-pos` repo is archived once the PC works from here |
| Phone ordering voice agent | `phone-ordering/` here (moved Dec 2, 2026; 420 tests pass). Vercel project `cassidys-phone-ordering`, Root Directory `phone-ordering` |
| Pizza site (cassidyspizza.com) | `site/` here (moved Dec 2, 2026 from the `cassidyspizzasite` branch claude/nifty-brahmagupta-pviju8, with its history; that repo's `main` held only a README). Runs on Replit; its Order Online buttons appear once `VITE_ORDER_URL` is set. The live copy on Replit still runs from Replit's own files until it is pointed here |
| Old POS reference files | none (the `cassidys-private` repo was emptied Nov 19, 2026; archived) |

Online ordering is one chain across this repo: `site/` links to the ordering service (`pos/apps/cloud-api`, the storefront
`pos/apps/ordering`), which the shop's hub (`pos/`) and the phone agent (`phone-ordering/`) talk to. Where it stands:
`pos/docs/PROGRESS.md`, M8.

Production keys (LiveKit, ElevenLabs, the phone agent's Claude key) belong to this workspace only. Code moves in here only when we decide to.
