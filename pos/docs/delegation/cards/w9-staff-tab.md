# TASK CARD w9: a Staff tab in the back office (add people, roles, PINs, deactivate)

Worker id: `w9` · Worktree: `C:\Dev\cassidys-wt\w9` · Migration: none expected

## Objective

The hub can list staff, add an employee, set a PIN and deactivate someone
(`apps/api/src/routes/staff.ts`, owner only: STAFF_MANAGE), but no screen uses those routes.
On day one the owner could not add a cashier. Build the **Staff** tab. Needed for go-live.

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- `apps/api/src/routes/staff.ts`, the auth service behind it (`createEmployee`, `setPin`,
  `deactivate`, `listEmployees`: find them under `apps/api/src/auth/`), its tests, the
  contracts (`CreateEmployeeRequestSchema`, `SetPinRequestSchema`, the employee view, roles
  and `ROLE_NAMES` in `packages/domain/src/staff/roles.ts`)
- How another admin tab is built and tested: `apps/admin/src/components/PayRatesTab.tsx`,
  `apps/admin/src/api/labor.ts`, `apps/admin/test/labor.test.tsx`
- `.claude/skills/cassidys-ui-review/SKILL.md`

## You own

- `apps/admin/src/components/StaffTab.tsx`, `apps/admin/src/api/staff.ts` (new), tests
- `apps/admin/src/components/App.tsx`: only what one tab needs (import, `'staff'` in the
  `Tab` union, one entry shown with STAFF_MANAGE, one render line). You are the only worker
  editing this file in this wave.
- If, and only if, a route the screen truly needs is missing (see 4 below):
  `apps/api/src/routes/staff.ts` and the smallest change in the auth service, with tests in
  `apps/api/test/`. Say exactly what you added in your report. Do not change how PINs are
  hashed, checked, limited or logged.

## Build

1. The list: name, role, active or not, in a plain table. Deactivated people shown apart.
2. **Add a person:** name, role (the five roles by their names), a PIN typed twice. The
   PIN fields are `type="password"`, `inputMode="numeric"`, `autoComplete="new-password"`;
   the screen never shows a PIN, never keeps one after the request, and never puts one in a
   URL, a log, an error message or local storage. The hub's refusal (too short, already in
   use, whatever its rules are) is shown in its own words.
3. **Set a new PIN** for someone (typed twice, same rules), and **Deactivate** with a
   confirmation that names the person. A person cannot deactivate themselves, and the last
   active owner cannot be deactivated or demoted: if the hub does not already refuse these,
   that is a finding for your report and a server-side fix within "You own" (test first).
4. Check whether these exist on the hub; add only what is missing and needed: changing a
   person's name or role; reactivating someone. If they are missing, build "change role" and
   "reactivate" server-side with the same permission, audited like the existing actions.
5. Every write sends one request per press (button disabled while it runs); staff changes
   are already audited by the hub: confirm it and name the audit actions in your report.
6. Works at 1024 px wide, by keyboard, with labels on every field.

Out of scope: pay rates (their own tab), permissions per role, time clock, the POS.

## Done when

- Tests: only the owner sees the tab; add a person (the two PINs must match; the request
  carries the PIN once and the state is cleared after); the hub's refusal is shown; set PIN;
  deactivate asks first; a PIN never appears in the rendered text, in `localStorage` or in
  any URL (assert it); double press sends one request.
- For anything added server-side: permission, audit and the two "cannot" rules, against
  PostgreSQL.
- `node scripts/dev/check-pkg.mjs app-admin` (and `contracts app-api` if you touched them).
- Report written: what existed, what you added, the audit action names.
