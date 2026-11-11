# Developer setup (from zero)

Target: a fresh Windows 11 machine reaches green `pnpm check` and a running hub API. Unix notes
are marked **(macOS/Linux)**. Commands are for PowerShell unless stated; Git Bash works too.

## 1. Install the tools

1. **Git.** `winget install Git.Git` (or the installer from git-scm.com). Defaults are fine; keep
   "Git Bash" selected, it is what runs our commit hook. Open a new terminal, then `git --version`.
2. **Node.** The required major version is in `.node-version` at the repo root (currently 26).
   Either install that major from nodejs.org (the Windows `.msi`), or use a version manager that
   reads `.node-version`: `winget install Schniz.fnm`, then `fnm install` inside the clone.
   Check: `node --version` prints `v26.x`.
   **(macOS/Linux)** `fnm`, `nvm`, or Homebrew/apt all work; `fnm use` picks up `.node-version`.
3. **pnpm.** `npm i -g pnpm@10`, then open a **new terminal** and run `pnpm --version` (10.x).
   `package.json` pins the exact version in `packageManager`; pnpm 10 switches to it by itself.
4. **Docker or PostgreSQL is needed for the hub and the test suites.** The database tests run
   against PostgreSQL. Section 7 covers installing it.

## 2. Clone and install

```powershell
git clone <repo-url> cassidys-pos
cd cassidys-pos
pnpm install
```

`pnpm install` takes a minute the first time (it fills pnpm's shared store); later installs and
other worktrees reuse it.

## 3. Environment

```powershell
copy .env.example .env          # (macOS/Linux) cp .env.example .env
```

`.env` is git-ignored and the hook in section 5 refuses to commit it. The defaults run the API on
`127.0.0.1:4000` with no database. Leave the Stripe lines commented out; keys arrive in M6 and only
ever live on the hub.

## 4. Verify the toolchain

```powershell
pnpm check
```

This is lint, typecheck, tests and the dependency-boundary probe in one go, the same checks CI
runs. Expect green. If anything fails on a fresh clone, see section 9 before changing code.

Smaller slices while working:

```powershell
pnpm --filter @cassidys/pricing test     # one package's tests
pnpm lint                                # or typecheck / test / check:boundaries
pnpm format                              # prettier --write
node scripts/ci/summarize.mjs pnpm test  # same, but prints ~10 lines and logs the rest to logs/
```

## 5. Install the pre-commit hook (mandatory)

```powershell
git config core.hooksPath scripts/hooks
git config core.hooksPath            # prints scripts/hooks
```

It scans staged content for Stripe, AWS, GitHub and Slack keys, private-key blocks and quoted
credentials, and blocks `.env` files. **(macOS/Linux)** also `chmod +x scripts/hooks/pre-commit`.
Details, and the only approved bypass (an inline `# secret-scan: allow` marker for fake fixture
values), are in `scripts/hooks/README.md`. Never use `git commit --no-verify`.

## 6. Run the hub API

Terminal 1:

```powershell
pnpm --filter @cassidys/app-api dev      # tsx watch, restarts on save
```

Terminal 2:

```powershell
curl.exe http://127.0.0.1:4000/v1/health   # (macOS/Linux) curl http://127.0.0.1:4000/v1/health
```

Expect a JSON body with `"status":"ok"`. In PowerShell plain `curl` is an alias for
`Invoke-WebRequest`, hence `curl.exe`. Stop the server with `Ctrl+C`.

## 7. PostgreSQL (needed from M1-T04 on)

The hub database is PostgreSQL 17 (ADR-0002). Pick one option.

**Option A: Docker Desktop.** Install Docker Desktop (it enables WSL 2 for you; reboot once), then
from the repo root:

```powershell
docker compose -f infra/local/docker-compose.yml up -d
```

That file defines one `postgres:17` container with user `cassidys`, password `cassidys`,
databases `cassidys_dev` and `cassidys_test` on port 5432, data in a named Docker volume
(`cassidys-pgdata`). Nothing else to configure; `pnpm db:migrate` then works. When the hub is down or unreachable in the shop, follow `hub-failure.md`. Run `pnpm db:migrate` again after every pull that adds a migration file: the hub logs a warning at boot naming pending migrations but does not apply them (a missing table otherwise surfaces as a 500, as `order_counters` did at the first live submit). Docker Desktop
needs WSL 2; on a machine without it, `wsl --install --no-distribution` from an elevated
terminal, then restart Windows before the first Docker start.

**Option B: native PostgreSQL 17 (no Docker).** Download the Windows installer from
postgresql.org (EDB), install with the defaults (port 5432, service starts at boot), and note the
`postgres` superuser password you choose. Then in **SQL Shell (psql)** or pgAdmin:

```sql
CREATE ROLE cassidys LOGIN PASSWORD 'cassidys';
CREATE DATABASE cassidys_dev OWNER cassidys;
CREATE DATABASE cassidys_test OWNER cassidys;
```

**(macOS/Linux)** `brew install postgresql@17` / `apt install postgresql-17`, then the same SQL.

Either way, add to `.env`:

```
DATABASE_URL=postgres://cassidys:cassidys@localhost:5432/cassidys_dev
TEST_DATABASE_URL=postgres://cassidys:cassidys@localhost:5432/cassidys_test
```

`pnpm dev`, `pnpm start` and the `db:*` scripts read `.env` themselves. The database
integration tests **drop and recreate the schema**, so they only ever use `TEST_DATABASE_URL`
(never your dev data); without it they skip with a warning. CI points `DATABASE_URL` at a
throwaway container and sets `CI=true`, which lets the tests use it directly. Never point
either variable at the shop hub.

## 8. Repo layout and the daily loop

- `apps/` hub API (Fastify) and the React PWAs: pos, kds, admin, ordering, driver, cloud-api.
- `packages/` shared code: domain, pricing, contracts, database, payments, printing, ui, testing.
- `services/` long-running hub processes: hardware (printers), worker (jobs), sync (cloud).
- `tests/` pricing golden fixtures, e2e, reliability, performance. `infra/` local Postgres, hub install.
- `docs/` BLUEPRINT (what and why), PROGRESS (where we are), decisions (ADRs), specs, runbooks.

Full map and dependency rules: `docs/BLUEPRINT.md` §7. New workspace:
`node scripts/scaffold-package.mjs <apps|packages|services|tests> <name>`.

Daily loop:

1. `git pull`, then `pnpm install` if `pnpm-lock.yaml` changed.
2. Pick one task ID from `docs/PROGRESS.md`; write the test first.
3. `pnpm check` before every commit. Green or it does not go in.
4. One task per commit, message starts with the task ID (`M2-T04: ...`); update `docs/PROGRESS.md`.
5. Never commit `.env`, real Stripe keys, or card data. The hook is a net, not a license.

## 9. Troubleshooting

- **`pnpm` is not recognized** right after `npm i -g pnpm`: the PATH change applies to new
  terminals only. Close and reopen (VS Code: restart the whole window).
- **`node --version` shows the wrong major**: another Node is first on PATH. `where.exe node`
  shows the order; uninstall the stray one or let `fnm use` win.
- **CRLF / LF warnings** (`LF will be replaced by CRLF`): harmless. `.gitattributes` forces LF in
  the repo for every text file; do not change `core.autocrlf` to work around it.
- **`EADDRINUSE 127.0.0.1:4000`**: something else owns the port. `netstat -ano | findstr :4000`
  gives the PID, `taskkill /PID <pid> /F` ends it, or set `PORT=4001` in `.env`.
  **(macOS/Linux)** `lsof -i :4000`.
- **`pnpm install` or tests are very slow**: Windows Defender scans every file in `node_modules`.
  Add the repo folder as an exclusion (Windows Security > Virus & threat protection > Exclusions),
  which is safe for a folder of your own source code. A clone on a OneDrive-synced path is slow
  for the same reason; keep repos outside OneDrive.
- **`ERR_PNPM_OUTDATED_LOCKFILE` / frozen lockfile errors**: you changed a `package.json` without
  running `pnpm install`. Run it (not `--frozen-lockfile`) and commit the lockfile with the change.
- **Hook does not run / `node: command not found` from Git**: `git config core.hooksPath` must
  print `scripts/hooks`, and Git Bash must see `node` (`"C:\Program Files\Git\bin\bash.exe" -lc
  "node --version"`). Reinstall Node with "Add to PATH" checked.
- **`pnpm check` is green locally but red in CI**: CI also runs `pnpm format:check`. Run
  `pnpm format` and commit.
- **Postgres connection refused**: Docker container not running (`docker ps`) or the Windows
  service stopped (`services.msc`, "postgresql-x64-17"). Check `DATABASE_URL` matches section 7.

## Staff sign-in and device pairing (M3-T02)

Every order and menu route needs a signed-in employee on a paired device.

1. `pnpm db:seed` creates dev staff on the dev database only (owner PIN `1234`, cashier PIN `2345`, manager PIN `3456`, which an older dev database also gets on its next seed; set `SEED_OWNER_PIN` to choose another) and prints a six-digit pairing code valid for 10 minutes. `pnpm hub:pair` prints a fresh one any time.
2. Pair the terminal: `POST /v1/devices/register` with `{ "pairingCode": "123456", "name": "Counter 1" }`. Keep the returned `deviceToken`; send it as `X-Device-Token` on every request from that device.
3. Sign in: `POST /v1/auth/pin` with `{ "pin": "1234" }` and the device header. Send the returned token as `Authorization: Bearer …`. Sessions end after `SESSION_IDLE_SECONDS` (default 120) without a request, or `SESSION_MAX_SECONDS` after login.
4. Five wrong PINs lock the device for `PIN_LOCKOUT_SECONDS` (default 300); the lock is written to `audit_logs`.
5. A manager approves a restricted action with `POST /v1/auth/override` (their PIN, the permission, a reason); the approval is audited and valid for `OVERRIDE_TTL_SECONDS`. For order changes (void a sent line, a manual discount over the limit, cancel an accepted order) the refusal (`403 PERMISSION_DENIED`) carries `details.challenge`, a hash of the order, revision and exact change; send it with the PIN. The order write then spends the approval inside its own transaction, only for that change and only from the session that asked (`403 APPROVAL_NOT_VALID` otherwise); a write that fails keeps it, and `audit_logs` records `MANAGER_OVERRIDE_USED` with the approver, order and revision (M6-T10d).

Permissions per role live in the `roles` table (defaults in `packages/domain/src/staff/roles.ts`).

6. Realtime: a terminal asks `POST /v1/auth/ws-ticket` (device header, plus the bearer token when signed in) for a single-use ticket and connects to `GET /v1/ws?ticket=…` within 60 seconds. It may subscribe only to its own location's topics (`orders.<locationId>`, …).
