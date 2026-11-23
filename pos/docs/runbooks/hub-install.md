# Runbook: installing the shop hub (M10-T03)

For the person setting up the hub mini PC. Installing at the shop is a human gate (H-PROD):
the owner decides when. This page grows as M10-T03 is built; what is not built yet is marked.

## What the hub runs

One Node.js process (`apps/api`) on the hub serves everything the shop's screens need from one
address:

| Address | What |
|---|---|
| `https://<hub>/pos/` | the POS terminals |
| `https://<hub>/kds/` | the kitchen screens |
| `https://<hub>/admin/` | the admin (menu, reports, customers) |
| `https://<hub>/driver/` | the driver app |
| `https://<hub>/v1/…` | the API and the live feed (WebSocket) |

`https://<hub>/` goes to the POS. Settings in `.env` (see `.env.example`):

- `APPS_ROOT`: the release folder holding `apps/<app>/dist` (built with `pnpm build`).
- `HTTPS_PFX_FILE` and `HTTPS_PFX_PASSPHRASE_FILE`: the hub certificate and the file holding its
  passphrase, both readable by the hub's account only. Without them the hub serves plain HTTP
  and warns at start (PINs cross the network unencrypted: staff-only wired network only).
- `PRIVACY_REGISTER_FILE`: next to the backups (privacy, ADR-0013).
- `INTERNET_CHECK_URL`: leave unset (the card company's address) unless told otherwise.

## First-time setup (once, with the database migrated)

```
pnpm db:migrate
pnpm hub:setup location --name "Cassidy's Pizza" --timezone America/Los_Angeles --cutoff 04:00
pnpm hub:setup owner --name "<owner's name>"
pnpm hub:setup menu --file packages\database\seed\cassidys-menu.json
pnpm hub:setup printers --file printers.json
```

- **location** creates the shop's record with `LOCATION_ID` from `.env`; run again, it changes
  nothing.
- **owner** asks for the owner's PIN twice, never shown: run it in PowerShell or Command Prompt
  (Git Bash would show the digits, so it refuses there; a script may pipe the PIN with
  `--pin-stdin`). It says which shop it is for. 4 to 6 digits; obvious PINs are refused (a repeated
  digit, a run like 1234, 1212, 1122, 2580 and similar), and so is a PIN another active employee
  uses (sign-in is by PIN alone). It refuses if the shop already has an active owner: everyone
  else is added by the owner in the app. With no active owner left, it is also the way back in
  for whoever has the hub's database password.
- **menu** loads the shop's menu as the hub's first menu and publishes it: the items and
  prices, the opening hours, the last-order times, the tax and that the delivery fee is taxed.
  It prints what it loaded; read it. It never changes a menu that is there: on a hub that
  already has a menu, or a draft started in the back office, it refuses and changes nothing,
  and run again with the same file it says so and changes nothing. From then on the menu is
  changed in the back office. The file's delivery area is a 2-mile circle around the shop ($7.00 fee, $25.00
  minimum); the owner redraws it in the back office when he is ready (Editor, Delivery). Load the menu before the printers (their routes name
  its categories) and before the recipes (their names are matched to it).
- **printers** loads the printers and kitchen stations (there is no settings screen yet):

```json
{
  "printers": [
    { "name": "Kitchen", "profile": "escpos", "transport": "TCP", "host": "192.168.1.50" },
    { "name": "Counter", "profile": "star-line", "transport": "WINDOWS", "queueName": "Star TSP100" }
  ],
  "stations": [
    { "name": "Pizza line", "mode": "BOTH", "printer": "Kitchen", "backup": "Counter",
      "routes": [{ "type": "ALL" }] }
  ]
}
```

  **What a printer's own manual decides** (each optional; left out, the usual Epson values):
  `"drawer": { "pin": 2, "onMs": 50, "offMs": 500 }` (the cash drawer's connector pin, 2 or
  5, and the pulse in milliseconds; `escpos` printers only: a Star printer's pulse is set in
  the printer), `"cut": "partial"`, `"full"` or `"none"`, `"feedLines": 4` (blank lines before
  the cut, 0 to 12), and `"statusCheck": true` (ask the printer about paper and cover before
  each ticket; `escpos` on the network only). A setting the code could not honour on that
  printer is refused when the file is loaded, never ignored. Taken out of the file and
  loaded again, it is taken off the printer.

  Profiles: `escpos`, `star-line`, `starprnt`, `star-graphic`. Station modes: `PAPER`, `KDS`,
  `BOTH`. Routes: `ALL`, or `CATEGORY` / `ITEM` with the menu id. Run it again after a change:
  entries are matched by name, updated or added, never deleted; a station's routes become
  exactly the file's (others are switched off). Loopback, link-local and multicast addresses
  and network-share queue names (`\\server\queue`) are refused: use the printer's own address
  or its local Windows queue.

- **recipes** loads the owner's recipe file so the kitchen ticket prints the ounces of each ingredient:
  `pnpm hub:setup recipes --file docs\discovery\recipe-database-2026-11-11.csv`. Publish the menu first:
  the names are matched to it. It replaces the shop's earlier recipes in one step, only reads the ounce
  columns (the cost columns are never read), and prints every row it could not match, by name; those rows
  are skipped, never guessed. Run it again after a new file or a menu rename. Details:
  `docs/specifications/RECIPE_PORTIONS.md`.

## The installer (`scripts\hub\install.ps1`)

Install Node.js (the LTS version named in `.node-version`, 26 today, from nodejs.org), Git for
Windows (git-scm.com, the default choices; upgrades need it) and PostgreSQL (as a Windows
service, the official installer) first, create the database and its user, put `DATABASE_URL`
and `LOCATION_ID` in `.env`, and make the shop network **Private** in Windows (a Public network
keeps terminals out). pnpm is not installed by hand: Node 26 has no `corepack`, so the installer
runs `npm install -g pnpm@<version>` with the exact version in `package.json`
(`packageManager`) when pnpm is missing or another major. Then, in PowerShell as an
administrator, in the release folder:

```
powershell -ExecutionPolicy Bypass -File scripts\hub\install.ps1           # check and plan only
powershell -ExecutionPolicy Bypass -File scripts\hub\install.ps1 -Apply    # install
```

Without `-Apply` it changes nothing: it checks Node.js, pnpm, Git, PostgreSQL and its tools
(`pg_dump`, `pg_restore`, `psql`: in `PG_BIN`, on PATH, in the PostgreSQL service's folder or
the newest `C:\Program Files\PostgreSQL\<version>\bin`), the two `.env` keys, BitLocker and the
network type, and lists what it would do. With `-Apply` it stops on the first problem (a
missing Git or PostgreSQL tools folder stops it before anything changes), then:

- pnpm at the pinned version, if needed (`npm install -g pnpm@<version>`);
- folders `C:\CassidysHub\cert` and `\logs` (SYSTEM and Administrators only); the release folder
  read-only for other users and `.env` for SYSTEM and Administrators only (the hub runs that
  code as SYSTEM);
- the hub certificate (once, 825 days) for the hub's names and addresses plus `localhost`: a root
  signs it and the root's private key is then deleted, so it can sign nothing else; the root's
  **fingerprint** is printed (write it down); Node checks it can load the certificate;
- the hub's settings in `.env` (also `HUB_URL` for the monitor and `PG_BIN`, the PostgreSQL tools
  folder the backups use, since the scheduled tasks run as SYSTEM, whose PATH lacks it) and
  `NODE_EXTRA_CA_CERTS` so the hub's own programs trust it;
- `pnpm install --frozen-lockfile`, `pnpm build`, the printer helper, `pnpm db:migrate`;
- no sleep or hibernation on mains power;
- tasks **CassidysPOS Hub** and **CassidysPOS Printing** at boot, as SYSTEM, each through
  `scripts\hub\run-service.ps1`, which starts the program again 10 s after any stop (the
  database still starting, the shop not set up yet, a crash) and keeps its log in
  `C:\CassidysHub\logs` (`scripts\hub\run-logged.mjs` writes it and rotates it at 20 MB while the
  hub runs, keeping 10 older files: `hub.log.1` is the newest);
- the firewall rule for the hub's port, from the local subnet only;
- the backup, monitor and log schedule (`scripts\backup\install-schedule.ps1`; the hourly
  "CassidysPOS Logs" task rotates `releases.log` at 20 MB and keeps the last 5,000 lines of
  `logs\alerts.jsonl` and `backups\drill-log.jsonl`);
- starts both tasks. Then run the setup commands above and **restart the PC once**.

Options: `-DataDir`, `-Port` (443), `-HubNames` (names and addresses for the certificate,
comma-separated; default the PC name and its addresses).

**Renewing the certificate** (before its 825 days end): delete `C:\CassidysHub\cert\hub.pfx`,
run the installer with `-Apply` again, and install the new root on every terminal (the old root
cannot sign a new certificate, by design).

### Each terminal (once)

Copy `C:\CassidysHub\cert\cassidys-hub-root.cer` to the terminal (USB stick) and, in
PowerShell as an administrator:

```
powershell -ExecutionPolicy Bypass -File trust-hub.ps1 -CertFile E:\cassidys-hub-root.cer -Thumbprint <fingerprint the installer printed> -Apply
```

It installs only with the fingerprint, and refuses a file that holds anything but the hub's root
(one certificate) or whose fingerprint differs. Then open
`https://<hub>/pos/` and pair the terminal (`pnpm hub:pair` on the hub gives the code).

### Not verified yet

The `-Apply` path has never run: it changes Windows settings, so it runs first on the shop hub
(or a spare PC), with the owner's go-ahead (H-PROD). Check there: the certificate loads (the
hub starts and `https://<hub>/v1/health` answers), the tasks restart the hub after
`Stop-Process`, a terminal opens the POS without a certificate warning, the backups find
`PG_BIN` as SYSTEM (`pnpm db:backup-status` fresh 10 minutes later), and an upgrade logs
`hub stop: graceful`.

## Upgrade and rollback (`scripts\hub\upgrade.ps1`, `rollback.ps1`)

The release folder is a git checkout; a release is a tag or commit. Outside busy hours (the
terminals keep taking orders and send them when the hub is back), in PowerShell as an
administrator:

```
git fetch --tags
powershell -ExecutionPolicy Bypass -File scripts\hub\upgrade.ps1 -To v1.2.0            # plan only
powershell -ExecutionPolicy Bypass -File scripts\hub\upgrade.ps1 -To v1.2.0 -Apply     # upgrade
powershell -ExecutionPolicy Bypass -File scripts\hub\rollback.ps1 -Apply                # back to the previous release
```

- **Upgrade**: refuses a release folder with local changes; takes a database backup first
  (`backups\pre-upgrade-<db>_<time>.dump`, kept 30 days; its file named in
  `C:\CassidysHub\releases.log`); asks the hub to stop cleanly (it gets up to 30 s to finish and
  close the database, then it is stopped by force; `releases.log` says `hub stop: graceful` or
  `forced`), stops the print service, makes sure the port is free (so the health check later
  can only be the new release) and pauses the monitor, backup and log schedules; switches the
  code, installs, builds and migrates; starts them; and waits up to 90 s for the hub's health
  check to say `"status":"ok"` (on a timeout it prints the hub's last answer, for example
  `"degraded"` when the database is down). If any of that fails it puts the previous release
  back; either way the services and schedules start again.
- **Rollback**: switches the code back (to the release the last *completed* upgrade came from,
  or `-To`), without touching the database; the services always start again. That is safe because migrations only add (a test refuses a
  migration that drops, renames, retypes or newly requires anything, unless it carries the
  owner's destructive-data approval), so the previous code runs on the newer database and
  nothing taken since the upgrade is lost. Restoring a backup is a separate, destructive step
  (backup-restore.md).
  **One exception since 2026-11-23 (Q-89, migration `2026112303`):** a driver shift on which
  money was given back off what the driver hands in holds a cash entry ("cash returned")
  that a release from before that date does not know. On such a release that driver's cash
  page and the counter's cash panel show an error for that shift, it cannot be settled or
  have its card tips paid, and so it cannot be closed; and the daily close counts that refund
  against the counter's cash instead of the driver's. **Before rolling back past it: cash out
  every driver, and do not close a day that holds such a refund on the old release** (close
  it before the rollback, or after upgrading again). A settled shift's page stays unreadable
  on the old release until then; nothing else is affected.

### After upgrading: salads and sides off the kitchen tickets (Q-78, 2026-11-22)

An upgrade changes neither the hub's printer routes nor its menu, so on a hub set up before
2026-11-22 salads and sides still print in the kitchen until both of these are done:

1. **The printer file.** In the shop's own `printers.json`, delete the two routes
   `{ "type": "CATEGORY", "id": "salads" }` and `{ "type": "CATEGORY", "id": "sides" }` (the
   example, `packages\database\seed\shop-hardware.example.json`, no longer has them), then load
   it again: `pnpm hub:setup printers --file printers.json`. Routes no longer in the file are
   switched off.
2. **The menu.** In the back office, Menu, Categories: set the kitchen station of Salads and of
   Sides to `none`, then publish. (The menu update,
   `pnpm --filter @cassidys/database exec tsx --env-file-if-exists=../../.env seed/menu-update.ts`
   with `--apply --publish`, does the same while they still say `cold` or nothing, but it
   refuses to run with the hub's `NODE_ENV=production`.)

Check: send a test order with a salad; the kitchen ticket has no salad, and the Orders board
shows "Add at the counter".

**Rehearsed again (2026-11-23)**, by hand on a Linux development machine (PowerShell does not
run there, so `upgrade.ps1` and `rollback.ps1` themselves did not run; each of their database
steps did, in their order). The old release was `main` at bd4230f (69 migrations) with one
full Friday from its own load test: 250 orders, 260 payments, a closed day.

1. Backup with the old release's script, labelled pre-upgrade: 0.7 s, 2.5 MB.
2. `pnpm db:migrate` from the new release (`integration/2026-11`): six migrations in 2.5 s.
   Every count and every total was the same after as before.
3. The two steps above. The printer file: the two routes read "off" afterwards. The menu:
   the update script changed Salads and Sides from `cold` to `none` and published (it also
   set the delivery fee to $7.00 and the owner's topping order, which that database did not
   have yet).
4. The check above: an order of a large cheese pizza and a salad through the new hub. The
   three kitchen tickets held the pizza and no salad.
5. Rollback: the old release's hub on the upgraded database answered healthy and took an
   order from start to kitchen. The six newer migrations stayed. `pnpm db:migrate` from the
   old release refused with "corrupted migrations: previously executed migration
   2026111901_print_queue_indexes is missing", as disaster-recovery.md says it will.
   **After a rollback to a release from before 2026-11-22, salads print in the kitchen
   again** (the old release does not know `none`): seen on the rolled-back hub's ticket.
6. The pre-upgrade backup restored onto the new release: disaster-recovery.md, "Rehearsed and
   timed".

What this proves: the data survives the upgrade and the rollback, the old code runs on the
newer database, an older backup restores onto the newer release, and the two steps do what
this page says. What it does not prove: the PowerShell scripts, stopping and starting the
Windows tasks, the 90-second health wait, the build step on Windows, or anything about how
long these take on the hub PC with a real database.

**Rehearsed (2026-11-10)** on a copy of the repository and a scratch database (`-NoServices`):
release 178227e upgraded to f30a4a0 (backup taken, build, one migration applied, data kept),
rolled back (data and the newer migration kept), and the older release's hub answered healthy
on the upgraded database. Not rehearsed: stopping and starting the Windows tasks and the health
wait (they run with the installer on the hub).
