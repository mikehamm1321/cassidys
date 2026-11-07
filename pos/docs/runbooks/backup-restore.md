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
