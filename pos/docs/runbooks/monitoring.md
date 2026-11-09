# Hub monitoring and alerts (M10-T07)

The hub checks itself once a minute and tells the owner when something needs a person.
The monitor runs **outside the hub process** (Windows Task Scheduler, "CassidysPOS Monitor",
installed by `scripts/backup/install-schedule.ps1`), so it can report the hub itself stopping.

## What it checks

| Check | Problem when | Severity |
|---|---|---|
| `hub` | `GET /v1/health` does not answer in 5 s, or reports its database down | critical |
| `database` | the monitor cannot reach the hub database (the database checks below then keep their last state) | critical |
| `outbox` | updates for terminals, kitchen screens or timed sends waiting 2 min (10 min) | warning (critical) |
| `outbox` | an update failed for good in the last 24 hours | warning |
| `kitchen:<location>` | the alert every terminal shows: no kitchen station on, scheduled orders past their kitchen time, an order accepted but not sent, printer faults, failed or uncertain print jobs | critical (retrying or paper low: warning) |
| `disk` | free space under 10% or 5 GB (5% or 2 GB) on the watched drives (risk R-12) | warning (critical) |
| `backups` | no finished backup, or the newest is over 10 minutes old (on the hub; `MONITOR_BACKUP_DIR` elsewhere) | critical |

Sync lag to the cloud is not checked yet: there is no cloud sync (ADR-0008, M8).

## When it tells the owner

- A problem must be seen on **two runs in a row** (a blip is not an alert).
- It is sent once; **worse** is sent at once; a **critical** problem is reminded **every
  hour**; the **fix** is sent too.
- An alert the phone did not get (no internet at the time) is sent again on the next run.
- Every alert is also written to `logs/alerts.jsonl`; the state between runs is
  `logs/monitor-state.json` (delete it to start fresh; at worst alerts repeat once).

## Channels

- **Log** (always): `logs/alerts.jsonl`.
- **Phone through ntfy** (Q-48): set `MONITOR_NTFY_URL=https://ntfy.sh/<long random topic>` in
  the hub's `.env` and subscribe to that topic in the ntfy app. The topic name is the only
  secret: keep it long and random, and never put it in git.

## Commands

```bash
pnpm hub:monitor                      # one run (what the scheduled task does)
pnpm hub:monitor -- --test-alert      # send a test alert through every channel
```

After setting up the phone channel, run the test alert and check it arrives.

## Not covered (needs the owner)

- The **whole hub PC off or unplugged**: nothing on it can alert. An outside heartbeat
  service (Q-48) closes this gap.
- Card payments and other cloud-side problems: M8 and the Stripe dashboard.
