# Hub monitoring and alerts (M10-T07)

The hub checks itself once a minute and tells the owner when something needs a person.
The monitor runs **outside the hub process** (Windows Task Scheduler, "CassidysPOS Monitor",
installed by `scripts/backup/install-schedule.ps1`), so it can report the hub itself stopping.

## What it checks

| Check | Problem when | Severity |
|---|---|---|
| `hub` | `GET /v1/health` does not answer in 5 s, or reports its database down (also as a 503 "degraded" answer) | critical |
| `database` | the monitor cannot reach the hub database (the database checks below then keep their last state) | critical |
| `outbox` | updates for terminals, kitchen screens or timed sends waiting 2 min (10 min) | warning (critical) |
| `outbox` | an update failed for good in the last 24 hours | warning |
| `kitchen:<location>` | the alert every terminal shows: no kitchen station on, scheduled orders past their kitchen time, an order accepted but not sent, printer faults, failed or uncertain print jobs | critical (retrying or paper low: warning) |
| `pins` | 15 wrong PINs or 3 terminal lockouts in an hour across the shop: someone may be guessing PINs (M10-T01) | warning |
| `disk` | free space under 10% or 5 GB (5% or 2 GB) on the watched drives (risk R-12) | warning (critical) |
| `backups` | no finished backup, or the newest is over 10 minutes old (on the hub; `MONITOR_BACKUP_DIR` elsewhere) | critical |
| `restore-drill` | the last nightly restore drill failed, none has passed in 8 days, or none has run yet (`drill-log.jsonl` in the backups folder) | warning |
| `hub-loop` | the hub is held up: its slowest 1% of moments in the last minute ran 250 ms (1 s) late, or it stopped once for 5 seconds or more (`eventLoopDelayMs` in the same health answer as `hub`; an older hub without it is not an alert) | warning (critical) |
| `database-queries` | a request waiting 10 s (1 min) for a lock another holds, and the session holding it up, whatever it is doing; a transaction left open 5 min (30 min) while holding locks, even if nobody waits yet (the backup is left out); a request running 30 s (2 min) in a session the hub's 15 s limit does not cover (a database tool, an update). Only kinds ("UPDATE orders"), counts and times are shown, never the text | warning (critical) |
| `screens` | a paired screen (terminal, kitchen screen, back office, driver) has not checked in for 2 minutes and was not closed on purpose; one alert for all of them, naming up to three; a screen last seen over 12 hours ago (not used today) or unpaired is left out | warning |

Sync lag to the cloud is not checked yet: there is no cloud sync (ADR-0008, M8).

## What to do

- `hub-loop`: nothing, if it clears by itself. If it stays, restart the hub
  (`powershell -ExecutionPolicy Bypass -File scripts\hub\service.ps1 -Stop`, then `-Start`, as
  in [backup-restore.md](backup-restore.md)) and tell the developer when it happened.
- `database-queries`: read the end of the alert. "Something outside the hub (a database tool
  or an update) is holding it; close that tool": someone left a database tool (psql, pgAdmin)
  open in the middle of a change, or an update is running; close the tool or let the update
  finish; restarting the hub does not help. "The backup is holding it": nothing, it clears
  when the backup ends. "Restart the hub if it does not clear": the hub's own request; if it
  stays, restart the hub with `service.ps1 -Stop` then `-Start`. Tell the developer either way.
- `screens`: go to the screen it names. Frozen: reload the page (or restart the tablet). Off
  or flat: plug it in and open it again. Off the network: check its Wi-Fi. If nobody needs that
  screen today, close the page on it (or switch it off after closing): a screen closed on
  purpose is not an alert.
- Known limits: a browser's own confirm or alert box left open on a screen for 10 seconds or
  more stops the page just like a freeze, so a "freeze" may only be that box (close it). A
  screen or hub PC whose processor is fully busy can keep the freeze watcher from running, so
  a real freeze may not be reported; the `screens` alert (no check-ins for 2 minutes) still is.
- The Support list in the back office follows the monitor: every run, an alert the owner was
  told about has an incident there, and one whose check came back is cleared by the monitor,
  even if the database was down when the alert went out. A check that could not run (database
  down) keeps its incident as it was.

## Evidence file for one problem

When the developer asks for evidence about one incident, run on the hub (the incident's id is
on its page in the back office's Support tab):

```bash
pnpm hub:diagnose -- <incident id>
```

- **Where it lands.** On the hub: `C:\CassidysHub\logs\support\incident-<id>.txt` (the hub's
  data folder is `HUB_DATA_DIR` in the hub's `.env`; unset, `C:\CassidysHub`). On a dev PC:
  `logs/support/incident-<id>.txt` in the repository. `--out <folder>` writes it elsewhere;
  `--print` also shows it on screen.
- **What it holds.** The incident and its history; the stack, for a screen's error; the last
  release before it and how long before; the hub's health now; the monitor's state and the
  alerts around it; and the hub and printing log lines from 2 minutes either side (`--minutes N`
  for more), cut to a fixed size.
- **No customer data.** Everything in it is cleaned of names, phone numbers, emails,
  addresses, card numbers, PINs and keys first; then it is checked again, and if anything that
  looks like one is still there the file is **not written at all**.
- **Exit codes**: 0 the file was written; 1 refused because something personal or secret was
  left in it (nothing written: tell the developer); 2 no incident with that id at this shop;
  3 the hub database does not answer (or `DATABASE_URL` is not set); 4 the shop's location
  (`LOCATION_ID`) is not in the database; 5 the file could not be written (disk full, no
  permission); 64 the command was typed wrong.
- **In this step the file stays on the hub.** Nothing sends it anywhere; copy it to the
  developer by hand if they ask.

## When it tells the owner

- A problem must be seen on **two runs in a row** (a blip is not an alert).
- It is sent once; **worse** is sent at once; a **critical** problem is reminded **every
  hour**; the **fix** is sent too.
- An alert the phone did not get (no internet at the time) is sent again on the next run.
- Every alert is also written to `logs/alerts.jsonl` (the hourly "CassidysPOS Logs" task keeps
  its last 5,000 lines); the state between runs is `logs/monitor-state.json` (delete it to
  start fresh; at worst alerts repeat once).
- Right after the install, `restore-drill` warns until the first nightly drill has passed; run
  `pnpm db:restore-drill` once at the install to clear it.

## Channels (Q-48: ntfy and a heartbeat)

- **Log** (always): `logs/alerts.jsonl`.
- **The owner's phone, through the ntfy app**: `MONITOR_NTFY_URL` in the hub's `.env`.
- **An outside heartbeat** (healthchecks.io or similar): `MONITOR_HEARTBEAT_URL` in the hub's
  `.env`. The monitor pings it every minute; the service texts or emails the owner when the
  pings stop, which covers the hub PC losing power (nothing on the hub can report that).

## Setting up the phone (at the hub install, M10-T03)

1. On the hub: `pnpm hub:monitor -- --new-topic`. It prints a `MONITOR_NTFY_URL=…` line with a
   long random topic: put it in the hub's `.env`. The topic name is the only secret: anyone
   who knows it can read the alerts (shop status only, never customer or card data), so
   never put it in git or a chat that others can read.
2. The owner installs **ntfy** on their phone and subscribes to that topic name.
3. On the hub: `pnpm hub:monitor -- --test-alert`. The phone shows "Cassidy's POS: Test alert".
4. Heartbeat (the owner, about two minutes): make a free account at healthchecks.io (or a
   similar service), add a check with a 2-minute period and a 3-minute grace time, set it to
   text or email the owner, and copy its ping link into the hub's `.env` as
   `MONITOR_HEARTBEAT_URL=…`. The check turns green within a minute.

## Commands

```bash
pnpm hub:monitor                      # one run (what the scheduled task does)
pnpm hub:monitor -- --test-alert      # send a test alert through every channel
pnpm hub:monitor -- --new-topic       # print a fresh private ntfy topic
```

## Not covered

- Card payments and other cloud-side problems: M8 and the Stripe dashboard.
- Sync lag to the cloud: there is no cloud sync yet.
