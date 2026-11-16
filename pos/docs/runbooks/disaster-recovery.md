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
   - replaces the database with the backup;
   - runs the **after-restore step**: order numbers jump forward so no number already printed
     comes back, everyone signs in again, uncertain print jobs and held scheduled sends are
     flagged, and erased customers are erased again (privacy register);
   - prints "restore: DONE", what is now in the database, and the next steps.
6. Bring the database up to this release: `pnpm db:migrate`
7. Start the hub, the print service, the backups and the monitor again:
   `powershell -ExecutionPolicy Bypass -File scripts\hub\service.ps1 -Start`
   It waits for the hub and ends with "The hub is running." (or says what to look at).
8. On each terminal the Hub light turns green; queued changes send by themselves.

If a step says something else:

| It says | Do this |
|---|---|
| "the hub is running ... nothing was changed" | Do step 3 again, then step 5. |
| "you typed ... but the database is ..." | Nothing was changed. Do step 5 again and type the name it shows. |
| "the database server ... does not answer" | Start PostgreSQL: Start menu, **Services**, find **postgresql**, **Start**. Then step 5. |
| "the safety copy of the current database failed" | Nothing was changed. If the database is known to be broken (that is why you restore), run step 5 again with `--no-safety-dump` at the end. It warns loudly that no copy is kept. |
| "FAILED part way" | Do not start the hub. Run step 5 again with the same file; if it fails again, call support with the message. |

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

## Not verified yet

The restore command's hub mode has run end to end on a development PC (a small database
restored, the safety copy taken, and the refusals checked: hub running, wrong name, no `--hub`
under production). `service.ps1 -Stop` and `-Start` run Windows tasks, so they are first tried
on the shop hub or the spare (H-PROD).
