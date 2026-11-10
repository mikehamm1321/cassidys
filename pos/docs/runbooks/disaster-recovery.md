# Runbook: the hub PC is dead, restore onto the spare (M10-T09)

Target (BLUEPRINT §8): the shop is taking orders again within 15 minutes, from a backup at most
5 minutes old. The terminals keep orders on themselves meanwhile (hub-failure.md).

## 1. Keep serving

Terminals keep taking orders and queue them ("N changes on this terminal not yet sent to the
kitchen"). Write the kitchen tickets by hand if nothing prints. Card payments stop: take cash.

## 2. Bring up the spare

1. Plug the spare hub into the shop network where the old one was and give it the old hub's
   network address, since the terminals look for the hub there; power it on. Preparing a spare
   in advance, and its address, is the hub installer's job (M10-T03).
2. Pick the newest backup: `pnpm db:backup-status` lists them with their age. Copy them off the
   dead PC's disk if it still reads; otherwise use the off-site copy (opened with
   `node scripts/backup/seal.mjs --key <key file> --open <file>.dump.sealed --out <folder>`).
3. Restore it: backup-restore.md, "Commands". The restore runs the **after-restore step**: order
   numbers jump forward so no number already printed comes back, everyone signs in again,
   uncertain print jobs and held scheduled sends are flagged, and erased customers are erased
   again (privacy register).
4. Start the hub. The terminals send their queued changes by themselves; the Hub light turns
   green on each.

## 3. What a backup cannot know (do by hand; the step prints this list)

- **Orders taken after the backup** and not on any terminal's queue: re-enter them from their
  printed tickets. They get new, higher numbers.
- **Card payments since the backup** exist only at the card company: check them there before
  charging anyone again.
- **Keys, devices and staff removed since the backup** are active again: remove them again. A
  terminal paired after the backup needs pairing again (`pnpm hub:pair`).
- **Printer:** flagged uncertain jobs: look at the paper, then It printed, Reprint with reason or
  Not needed (printer-failure.md).

## 4. After

Send a test alert (`pnpm hub:monitor -- --test-alert`), check the backup schedule runs on the
spare (`pnpm db:backup-status` an hour later), and write down what failed.

## Known gaps

The restore command refuses a production hub's settings (a safety rail), so the exact steps on the
installed hub come with the installer (M10-T03); until then the restore is run as described in
backup-restore.md.
