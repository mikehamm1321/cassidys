# Backup and restore (dev tooling, M1-T14)

> Scope: developer machines and the proof that a dump restores cleanly. The shop hub's
> scheduled backups (every 5 minutes, nightly encrypted off-site copy, 15-minute restore
> drill) are built in M10-T04 on top of these scripts. See BLUEPRINT §5.2 and §15.3.

## Commands

```bash
pnpm db:backup                 # pg_dump DATABASE_URL -> backups/<db>_<utc timestamp>.dump (+ .sha256)
pnpm db:verify-backup          # backup, restore into <db>_restore_check, compare row counts, drop scratch
pnpm db:restore -- --file backups/<file>.dump --url postgres://cassidys:cassidys@localhost:5432/<target> [--create]
```

Options: `--url` overrides `DATABASE_URL`; `--out` changes the backup folder; `--keep N`
keeps the newest N dumps per database (default 288 = 24 hours at 5-minute intervals).
`backups/` is git-ignored.

## How it runs

- Uses native `pg_dump` / `pg_restore` / `psql` when they are on PATH; otherwise runs them
  inside the dev Docker container (`cassidys-postgres`). No Postgres install needed on a dev PC.
- Dumps are PostgreSQL custom format (`-Fc`): compressed, restorable table-by-table with
  `pg_restore`, portable across minor versions.
- Every dump gets a SHA-256 sidecar so a copied file can be checked before a restore.

## Safety rails

- `backup`, `restore` and `verify` refuse any host that is not local (`localhost`,
  `127.0.0.1`, `::1`, `*.localhost`, or the compose service names). The hub is never touched
  from a dev box.
- `restore` refuses to run with `NODE_ENV=production` and wipes the **target** database
  first (`--clean --if-exists`). Always restore into a scratch database name unless you are
  deliberately replacing a dev database.
- `verify` creates and drops `<db>_restore_check`; it never writes to the source.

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
| Backup | every 5 minutes | `pg_dump`, keeps 24 hours (288 dumps) |
| Backup check | every 5 minutes, 2 minutes after the backup | `pnpm db:backup-status`: fails when the newest dump is over 10 minutes old or does not match its checksum (for the monitoring alert, M10-T07) |
| Restore drill | nightly 03:30 | `pnpm db:restore-drill`: restores the newest **finished** dump into a scratch database (it runs `pg_restore` itself, so it works on the hub), checks every migration is present by name, the location and menu are there and the core tables read, times the restore against the 15-minute target, and logs every outcome, failures included, appends to `backups/drill-log.jsonl` |
| Off-site copy | nightly 03:45 | `pnpm db:offsite -- --to <folder> --key <key file>`: seals the newest finished dump (AES-256-GCM, authenticated) into a folder that leaves the shop, only if it matches its checksum; keeps 30; installed only when a destination is given |

**The key.** `node scripts/backup/seal.mjs --new-key <file>` writes a fresh 256-bit key (it
never overwrites one). Keep the key on the hub and a second copy somewhere safe apart from
the backups: a sealed copy cannot be opened without it. To open one:
`node scripts/backup/seal.mjs --key <file> --open <name>.dump.sealed --out <folder>` (a
folder that holds no sealed copies, so a plain dump never lands in a synced off-site
folder), then restore the `.dump` with `pnpm db:restore`.

**Off-site destination** (a cloud folder or a drive rotated home) is the owner's choice
(Q-19, H-SPEND); until then the off-site task is not installed (the script installs it only
when `-OffsiteDir` and `-KeyFile` are given).

**Finished dumps only.** `backup` writes `<name>.dump.partial`, waits for the file to be fully
written, writes the checksum sidecar, then renames; the check, the drill and the off-site
copy only use dumps that have a sidecar. The install script restricts `backups` and the key
to SYSTEM and Administrators. SYSTEM's PATH must include the PostgreSQL `bin` folder.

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
`--backup-time <ISO ending in Z or an offset>`. Both are checked before anything is wiped. To
run the step by hand (the hub runs with `NODE_ENV=production`, which `restore` refuses):
`pnpm --filter @cassidys/database exec tsx src/cli.ts after-restore --backup-time <ISO> [--gap N]`
with `DATABASE_URL` pointing at the restored database. Running it twice only makes the
numbers bigger. `--no-after-restore` is only for a scratch copy (the row-for-row `verify`).

**Still by hand** (the step prints this list; the disaster-recovery runbook, M10-T09): card
payments taken since the backup are only at the card provider (H-PAY); integration keys,
devices and staff removed since the backup are active again, so remove them again; re-enter
the lost orders from their printed tickets.
