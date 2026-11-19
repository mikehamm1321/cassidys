# Backup and restore (dev tooling, M1-T14)

> Scope: developer machines and the proof that a dump restores cleanly. The shop hub's
> scheduled backups (every 5 minutes, nightly encrypted off-site copy, 15-minute restore
> drill) are built in M10-T04 on top of these scripts. See BLUEPRINT §5.2 and §15.3.

## Commands

```bash
pnpm db:backup                 # pg_dump DATABASE_URL -> backups/<db>_<utc timestamp>.dump (+ .sha256), then prune
pnpm db:verify-backup          # backup, restore into <db>_restore_check, compare row counts, drop scratch
pnpm db:restore -- --file backups/<file>.dump --url postgres://cassidys:cassidys@localhost:5432/<target> [--create]
pnpm db:restore -- --hub --file backups\<file>.dump   # ON THE HUB ONLY: see "Restoring on the hub" below
node scripts/backup/prune.mjs --dry-run                # what the retention tiers would delete now
```

Options: `--url` overrides `DATABASE_URL`; `--out` changes the backup folder;
`--keep-all-hours N` shortens the keep-everything window (default 48, see "Retention");
`--label pre-upgrade` names the dump `pre-upgrade-<db>_<time>.dump` (the upgrade script does).
`--keep` is no longer used (an old schedule passing it only gets a warning). `backups/` is
git-ignored.

## How it runs

- Finds `pg_dump` / `pg_restore` / `psql` in this order: the folder in `PG_BIN` (the hub
  installer writes it to `.env`); PATH; on Windows the PostgreSQL service's own `bin` folder,
  then the newest `C:\Program Files\PostgreSQL\<version>\bin`; last, only when `NODE_ENV` is not
  `production`, inside the dev Docker container (`cassidys-postgres`), so no Postgres install
  is needed on a dev PC. If none works, the error lists every place it tried.
- Dumps are PostgreSQL custom format (`-Fc`): compressed, restorable table-by-table with
  `pg_restore`, portable across minor versions.
- Every dump gets a SHA-256 sidecar so a copied file can be checked before a restore.

## Safety rails

- `backup`, `restore` and `verify` refuse any host that is not local (`localhost`,
  `127.0.0.1`, `::1`, `*.localhost`, or the compose service names). The hub is never touched
  from a dev box.
- `restore` never writes into the target directly: it restores into a fresh
  `<target>_restoring`, runs the migrations and then the after-restore step there (skipped
  with `--no-after-restore`), and only then swaps it in by renaming, in one transaction. The
  replaced database is kept as `<target>_before_restore_<time>` in hub mode and dropped on a
  dev PC. If any step fails before the swap the target is exactly as it was, and a dump taken
  before an upgrade restores onto the newer schema. The user needs CREATEDB and must own the
  target (checked first); without `--create` a missing target is refused. Always restore into a
  scratch database name unless you are deliberately replacing a dev database.
- With `NODE_ENV=production` (the hub) `restore` refuses unless `--hub` is given, and the
  refusal names that mode. Hub mode (any `NODE_ENV`) goes on only when all of these hold:
  nothing answers on the hub's address (`HUB_URL` and `PORT`); the database name is typed at
  the prompt, or given with `--confirm <name>`; the after-restore step runs
  (`--no-after-restore` is refused). It first saves the current database as
  `backups/pre-restore-<db>_<time>.dump`, unless the database does not exist yet or
  `--no-safety-dump` is given because it cannot be read (both are said loudly).
- `verify` creates and drops `<db>_restore_check`; it never writes to the source. `verify` and
  the drill refuse a `--scratch` name that is the database being checked, the one in
  `DATABASE_URL`, `postgres` or a template.

## Restoring on the hub

The full steps, with what to do when a step says something else, are in
`disaster-recovery.md`, section 3. In short, in PowerShell as an administrator, in the
release folder:

1. `powershell -ExecutionPolicy Bypass -File scripts\hub\service.ps1 -Stop` (stops the hub
   cleanly and pauses the backups and the monitor).
2. `Get-ChildItem backups\*.dump | Sort-Object LastWriteTime -Descending | Select-Object -First 10 Name, LastWriteTime, Length`
   and pick the backup.
3. `pnpm db:restore -- --hub --file backups\<the file>.dump`, then type the database name it
   shows. It saves the current database first, restores into a separate copy, migrates it,
   runs the after-restore step, swaps it in (the old database is kept as
   `<db>_before_restore_<time>`) and prints the next steps. A failure leaves the database as
   it was.
4. `powershell -ExecutionPolicy Bypass -File scripts\hub\service.ps1 -Start` (waits until the
   hub answers "ok").

## Retention

`backup` prunes after every dump (`prune.mjs --dry-run` shows the same list without deleting):

- every dump from the last **48 hours** is kept;
- then the newest dump of each hour, up to **7 days**;
- then the newest dump of each day (UTC), up to **30 days**; older ones go;
- `pre-upgrade-*` and `pre-restore-*` dumps are kept **30 days** whatever the tiers say;
- the newest backup is never deleted, whatever its age;
- nothing at all is deleted while the newest regular backup is over **24 hours** old (backups
  have stopped: the old ones are the evidence and the only copies).
- nothing is deleted while the clock looks wrong: the newest dump is dated over 24 hours in
  the future, or the dumps jump by over 24 hours after a run of normal backups, for the first
  **48 hours** after the jump. A clock set 40 days ahead would otherwise make every real dump
  look 40 days old. `backup` prints why ("retention: ... check the PC's date and time"); a hub
  that was off for over a day keeps its older dumps 48 hours longer for the same reason.
  **After you put the clock right:** the dumps made while it was wrong carry dates in the
  future, and clean-up stays on hold until the real date catches up with them (weeks, for a
  clock that was 40 days ahead). Move those future-dated files out of the backups folder (keep
  them somewhere until the next good backup is checked), and clean-up starts again;
- an unfinished `*.dump.partial` (a dump cut off by a full disk or a power cut) not written to
  for 15 minutes is deleted by the next `backup` or `prune`, held or not.

**Disk use, honestly.** About 577 + 120 + 24 = 721 dumps are kept at any time. For a 200 MB
dump that is about 115 GB for the 48 hours, 24 GB for the hourly week and 5 GB for the daily
month: **about 145 GB**, plus a few pre-upgrade copies. Today's dumps are well under 1 MB, so
this is years away, but it grows with the data: check `backups` once a quarter. With
`--keep-all-hours 12` (in the "CassidysPOS Backup" task) a 200 MB dump needs about 65 GB.
Retention never deletes more because a disk is filling: the monitor's **disk** alert (under
10% or 5 GB free, critical under 5% or 2 GB) is what says so, well before the database stops.

## Evidence (2026-11-07, dev PC, Docker runner)

`node scripts/backup/verify.mjs --url …/cassidys_test_database_outbox`:
backup 13.9 KiB in 227 ms, restore in 216 ms, **7 tables identical** (locations 1/1,
outbox_events 2/2, kysely_migration 1/1, the rest 0/0). Retention with `--keep 1` left one
dump. Remote host and production refusals print a one-line error and exit 1.

## What this does not cover yet (M10-T04)

Point-in-time recovery (WAL archiving), scheduling on the hub, encryption at rest for the
off-site copy, monitoring that a backup is missing or stale, and the timed restore drill
that proves the 15-minute RTO.

## The shop hub's schedule (M10-T04)

On the hub the backup runs on a schedule set up once by `scripts\backup\install-schedule.ps1`
(administrator, part of the hub installer, M10-T03; it changes Windows settings, so it is
never run from a development PC):

| Task | When | What |
|---|---|---|
| Backup | every 5 minutes | `pg_dump`, then the retention tiers ("Retention" above) |
| Backup check | every 5 minutes, 2 minutes after the backup | `pnpm db:backup-status`: prints the newest dump and its age; fails when it is over 10 minutes old or does not match its checksum (for the monitoring alert, M10-T07) |
| Restore drill | nightly 03:30 | `pnpm db:restore-drill`: restores the newest **finished** dump into a scratch database (it runs `pg_restore` itself, so it works on the hub), checks every migration is present by name, the location and menu are there and the core tables read, times the restore against the 15-minute target, and appends every outcome, failures included, to `backups/drill-log.jsonl`. The monitor warns the owner when the last drill failed or none has passed in 8 days |
| Logs | every hour | rotates `releases.log` at 20 MB (10 kept) and keeps the last 5,000 lines of `logs/alerts.jsonl` and `backups/drill-log.jsonl` |
| Off-site copy | nightly 03:45 | `pnpm db:offsite -- --to <folder> --key <key file>`: seals the newest finished dump (AES-256-GCM, authenticated) into a folder that leaves the shop, only if it matches its checksum; keeps 30; installed only when a destination is given |

**The key.** `node scripts/backup/seal.mjs --new-key <file>` writes a fresh 256-bit key (it
never overwrites one). Keep the key on the hub and a second copy somewhere safe apart from
the backups: a sealed copy cannot be opened without it. To open one:
`node scripts/backup/seal.mjs --key <file> --open <name>.dump.sealed --out <folder>` (a
folder that holds no sealed copies, so a plain dump never lands in a synced off-site
folder), then restore the `.dump` with `pnpm db:restore` (on the hub: "Restoring on the hub").

**Off-site destination** (a cloud folder or a drive rotated home) is the owner's choice
(Q-19, H-SPEND); until then the off-site task is not installed (the script installs it only
when `-OffsiteDir` and `-KeyFile` are given).

**Finished dumps only.** `backup` writes `<name>.dump.partial`, waits for the file to be fully
written, writes the checksum sidecar, then renames; the check, the drill and the off-site
copy only use dumps that have a sidecar. The install script restricts `backups` and the key
to SYSTEM and Administrators. The tasks find the PostgreSQL tools through `PG_BIN` in the
hub's `.env` (the installer sets it), since SYSTEM's PATH does not have them.

**What the drill measures** is restore time into a running PostgreSQL. A full recovery
also opens a sealed copy or reinstalls and repoints the hub: the disaster-recovery
runbook (M10-T09) drills those.

**Evidence (2026-11-09, dev PC):** drill on the dev database: PASS, restored and checked in
under a minute (target 15). A damaged checksum and a 20-minute-old dump both fail the check;
a sealed copy opens to the identical dump; a wrong key or a changed byte is refused.

## After a restore (M10-T05e)

A backup is some minutes old, so orders taken just before the failure are gone from the
database while their tickets are on the line. `restore` therefore runs the **after-restore
step** on the restored database before anyone takes orders:

- order numbers move forward from the backup's business day on, including continuous
  numbering, by 100 (Q-47) or 5 per minute the backup is old, whichever is more, so no
  number already printed is handed out again;
- every staff sign-in ends (everyone signs in again); unused manager approvals and device
  pairing codes lapse;
- print jobs not yet sent at the backup may have printed since: they show as uncertain, and a
  manager checks the paper before reprinting;
- scheduled orders due to go to the kitchen may have gone already: their send is held, and
  the terminals' "past its kitchen time and not sent" alert lists them; send them from the
  order board if the kitchen has no ticket;
- the restored hub lease is cleared, and each location gets a `DATABASE_RESTORED` audit entry;
- customers erased after the backup came back with it: every recorded erasure is applied again,
  from the database's register and from the register file outside it (`PRIVACY_REGISTER_FILE`,
  set by the hub installer next to the backups; M10-T08, ADR-0013). Set the variable when you
  run the step by hand, or only the database's register is used.

The backup time comes from the dump's name (`<db>_<UTC start>Z.dump`); for a renamed file pass
`--backup-time <ISO ending in Z or an offset>`. Both are checked before anything is changed. It
runs after the migrations (its queries are written for this release's schema). Hub mode always
runs it. To run the step by hand (if it failed after a restore):
`pnpm --filter @cassidys/database exec tsx src/cli.ts after-restore --backup-time <ISO> [--gap N]`
with `DATABASE_URL` pointing at the restored database. Running it twice only makes the
numbers bigger. `--no-after-restore` is only for a scratch copy (the row-for-row `verify`) and
is refused in hub mode.

**Still by hand** (the step prints this list; the disaster-recovery runbook, M10-T09): card
payments taken since the backup are only at the card provider (H-PAY); integration keys,
devices and staff removed since the backup are active again, so remove them again; re-enter
the lost orders from their printed tickets.
