# @cassidys/app-pos

Employee touchscreen POS (React PWA)

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.

## Shell (M3-T06)

`src/shell/Shell.tsx` is a small state machine, not a router: `pairing → login → orderType →
order`. Every screen sits under the kit's `StatusHeader` (location from `GET /v1/menu`, signed-in
employee, hub light from `GET /v1/health` every 10 s, Sign out).

- `src/api/`: token storage (`cassidys.pos.deviceToken` in localStorage,
  `cassidys.pos.staffToken` in sessionStorage), the `request()` helper (both auth headers, error
  envelope → `ApiError`, 401 → signed out, `Idempotency-Key` via `crypto.randomUUID()`).
- `src/login/`: pairing (six digits on the kit `Numpad`) and PIN sign-in (`PinPad` with an optional
  staff picker).
- `src/orderType/`: Delivery / Pickup / Dine-in / Future tiles with F5–F8; Dine-in asks for a table,
  Future for a date/time. Disabled behind a banner while the hub is `down` (outbox: M3-T13).
- Idle lock after `idleTimeoutSeconds` from the login response; any 401 returns to the PIN screen.
- `src/shell/OrderScreen.tsx` is a placeholder until M3-T07; Discard cancels the draft.

Dev: `pnpm --filter @cassidys/app-pos dev` (proxies `/v1` to the hub on :4000). Tests use the
scripted fetch in `test/fake-hub.ts`.
