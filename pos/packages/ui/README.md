# @cassidys/ui

Shared touch-first React components for the POS terminal, kitchen display and admin console
(BLUEPRINT §13.1, §13.4; task M3-T05).

- Plain CSS with custom properties (`src/tokens/tokens.css`, mirrored in `src/tokens/tokens.ts`).
- Every interactive element carries `ui-target` (56 px) or `ui-target-lg` (72 px); grids use 8 px gaps.
- Components take plain props; the only global state is `ToastProvider`.
- No money math here: numeric entry components work on digit strings and hand them to the caller.

Gallery (every component in every state): `pnpm --filter @cassidys/ui dev`, which opens
http://localhost:5175/gallery/.

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.
