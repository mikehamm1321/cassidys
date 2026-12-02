# Runbook: the hub PC is dead, restore onto the spare (M10-T09)

Target (BLUEPRINT §8): the shop is taking orders again within 15 minutes, from a backup at most
5 minutes old. The terminals keep orders on themselves meanwhile (hub-failure.md).

The same restore steps (section 3) also bring back the hub's own database on the same PC, for
example after a bad change to the data.

## 1. Keep serving

Terminals keep taking orders and queue them ("N changes on this terminal not yet sent to the
kitchen"). Write the kitchen tickets by hand if nothing prints. Card payments stop: take cash.

## 2. Bring up the spare

1. Plug the spare hub into the shop network where the old one was and give it the old hub's
   network address, since the terminals look for the hub there; power it on. Preparing a spare
   in advance, and its address, is the hub installer's job (hub-install.md).
2. If the spare was never installed: install it now (hub-install.md, "The installer"). Then
   carry on here.
3. Get the backups onto the spare, into the release folder's `backups` folder:
   - from the dead PC's disk if it still reads: copy its `backups` folder (each `.dump` with
     its `.dump.sha256`);
   - otherwise the off-site copy: open the newest sealed file with
     `node scripts\backup\seal.mjs --key <key file> --open <file>.dump.sealed --out backups`.

## 3. Restore the database (on the hub PC)

Each step is one line to type, then Enter. Wait for each to finish.

1. Open PowerShell **as an administrator**: Start menu, type `PowerShell`, right-click
   **Windows PowerShell**, **Run as administrator**, **Yes**.
2. Go to the release folder (the folder the hub was installed from), for example:
   `cd C:\CassidysPOS`
3. Stop the hub. This also pauses the backups and the monitor, so nothing writes to the
   database or alerts while it is replaced:
   `powershell -ExecutionPolicy Bypass -File scripts\hub\service.ps1 -Stop`
   It ends with "Stopped: the hub and the print service".
4. See which backups there are, newest first:
   `Get-ChildItem backups\*.dump | Sort-Object LastWriteTime -Descending | Select-Object -First 10 Name, LastWriteTime, Length`
   Pick the newest one whose name starts with the database name (for example
   `cassidys_2026-11-15_11-55-00Z.dump`; the time in the name is UTC). Files starting with
   `pre-upgrade-` or `pre-restore-` are copies taken before an upgrade or an earlier restore:
   use one of those only if you were told to. (`pnpm db:backup-status` shows only the newest
   backup and whether it is intact, not the list.)
5. Restore it (put the name you picked after `backups\`):
   `pnpm db:restore -- --hub --file backups\cassidys_2026-11-15_11-55-00Z.dump`
   It shows the file, when it was taken and its size, then asks you to **type the database
   name** it shows. Type it exactly and press Enter. It then:
   - saves the database as it is now to `backups\pre-restore-<name>_<time>.dump` (so this step
     can be undone);
   - restores the backup into a separate copy, `<name>_restoring`: the database the hub uses
     is not touched yet;
   - brings that copy up to this release (the same as `pnpm db:migrate`), so a backup taken
     before an upgrade restores onto the upgraded hub;
   - runs the **after-restore step** on it: order numbers jump forward so no number already
     printed comes back, everyone signs in again, uncertain print jobs and held scheduled sends
     are flagged, and erased customers are erased again (privacy register);
   - only then swaps it in: the copy becomes the hub's database, and the database it replaces
     is kept as `<name>_before_restore_<time>` (section 5 says when to remove it);
   - prints "restore: DONE", what is now in the database, and the next steps.

   If anything fails before the swap, it says "FAILED: <name> was not changed": the database
   is exactly as it was, and the copy is removed. The restore needs free disk space for a
   second copy of the database while it runs.
6. Start the hub, the print service, the backups and the monitor again:
   `powershell -ExecutionPolicy Bypass -File scripts\hub\service.ps1 -Start`
   It waits for the hub and ends with "The hub is running." (or says what to look at).
7. On each terminal the Hub light turns green; queued changes send by themselves.

If a step says something else:

| It says | Do this |
|---|---|
| "the hub is running ... nothing was changed" | Do step 3 again, then step 5. |
| "you typed ... but the database is ..." | Nothing was changed. Do step 5 again and type the name it shows. |
| "the database server ... does not answer" | Start PostgreSQL: Start menu, **Services**, find **postgresql**, **Start**. Then step 5. |
| "the safety copy of the current database failed" | Nothing was changed. If the database is known to be broken (that is why you restore), run step 5 again with `--no-safety-dump` at the end. It warns loudly that no dump is taken (the old database is still kept under its `_before_restore_` name). |
| "may not create databases" or "does not own the database" | Nothing was changed. The database user needs those rights; call support with the message (it names the exact command). |
| "FAILED: ... was not changed" and "corrupted migrations: previously executed migration ... is missing" | The backup is from a **newer release** than the code on this PC (the hub's code was rolled back, or the spare has an older release). Install the release the backup came from, or a newer one (`scripts\hub\upgrade.ps1 -To <release> -Apply`, hub-install.md), then step 5 again. Never edit the migration list in the database. |
| "FAILED: ... was not changed" with "pg_restore" in the message | The backup file is damaged or cut short. Pick the next newest backup in step 4 and do step 5 again. |
| "FAILED: ... was not changed" with "No space left on device" or "could not extend file" | Free disk space (an old `_before_restore_` database, section 5; old files in Downloads), then step 5 again. |
| "could not swap the restored copy in ... being accessed by other users" | Something else is still connected (pgAdmin, another PowerShell window): close it, do step 3 again, then step 5. |
| any other "FAILED: ... was not changed" | The database is as it was. You may start the hub on it (step 6) and call support with the message. |

`pnpm db:migrate` says the same "corrupted migrations: previously executed migration ... is
missing" whenever the code on this PC is older than its database: for example after
`scripts\hub\rollback.ps1` put an older release back over a database a newer release had
migrated (or a restore done by hand). The hub itself still starts (migrations only add), but
install, upgrade and restore stop there. Install the release that matches the database, or a
newer one, as in the table.

For a rehearsal without a person at the keyboard, `--confirm <database name>` replaces the
typed name.

## 4. What a backup cannot know (do by hand; the step prints this list)

- **Orders taken after the backup** and not on any terminal's queue: re-enter them from their
  printed tickets. They get new, higher numbers.
- **Card payments since the backup** exist only at the card company: check them there before
  charging anyone again.
- **Keys, devices and staff removed since the backup** are active again: remove them again. A
  terminal paired after the backup needs pairing again (`pnpm hub:pair`).
- **Printer:** flagged uncertain jobs: look at the paper, then It printed, Reprint with reason or
  Not needed (printer-failure.md).

## 5. After

Send a test alert (`pnpm hub:monitor -- --test-alert`), check the backup schedule runs on the
spare (`pnpm db:backup-status` an hour later says the newest backup is a few minutes old), and
write down what failed. The `pre-restore-` copy stays 30 days, then goes with the old backups.

The database the restore replaced is kept, as `<name>_before_restore_<time>`, until someone
removes it; it takes as much disk as the hub's database. Once the checks in section 4 are done
and the shop has run on the restored database for a day, remove it (the `pre-restore-` dump
still holds it). In PowerShell, in the release folder, with the folder `PG_BIN` in `.env` names
and the user in `DATABASE_URL`:
`& "<PG_BIN>\psql.exe" -h localhost -U <user> -d postgres -c "DROP DATABASE cassidys_before_restore_20261115120000"`
(the exact name the restore printed after "kept as").

## Rehearsed and timed (2026-11-23, a development machine, not the hub PC)

On a Linux machine with 4 processor threads, against a database holding one full Friday from
the load test (250 orders, 260 payments, 273 journal entries, 100 customers; 35 MB on disk,
a 2.5 MB backup file). A shop database after months of trading will be many times larger and
every figure below grows with it: these say the steps work and in what order of time, not
how long they will take at the shop.

| Step | Time | What was checked |
|---|---|---|
| A backup (`backup.mjs`) | 0.8 s | The file and its checksum were written. |
| The restore drill into a second database (`pnpm db:restore-drill`) | 3.7 s | PASS: the checksum matches, the migrations are exactly this release's, the shop and menu are there, the core tables read. Target: 15 minutes. |
| A restore in hub mode (step 5 above), from a backup taken **on an older release**, six migrations behind | 7.7 s | Safety copy taken; restored beside the live database; the six migrations applied; the after-restore step ran; swapped in. Every count and total equal to the moment of the backup. |
| The hub starting on the restored database | 2.1 s | Healthy. All 10 sign-ins had ended. The next order was #101: numbers moved on by 100, so the three numbers given out after the backup cannot come back. |

Seen in the rehearsal, and worth knowing at the shop:

- **A restore brings back the menu and the printer routes of the backup.** A backup from
  before the two "After upgrading" steps (hub-install.md) brings salads and sides back onto the
  kitchen tickets: do those two steps again after such a restore.
- The three orders taken after the backup were gone, as section 4 says: they are re-entered
  from their printed tickets.
- The restore's last lines name PowerShell commands; on this machine the hub was started by
  hand instead.

## Not verified yet

The restore command's hub mode has run end to end on a development PC (a small database
restored, the safety copy taken, and the refusals checked: hub running, wrong name, no `--hub`
under production; a backup from before the last two migrations restored onto the newer schema;
a damaged dump and a backup from a newer release both refused with the database unchanged). `service.ps1 -Stop` and `-Start` run Windows tasks, so they are first tried
on the shop hub or the spare (H-PROD).
