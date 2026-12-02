# Runbook: the Support tab (support step S0)

For the manager at the counter and the owner at home. The **Support** tab in the back office
lists what went wrong on the shop's screens and what the hub's monitor found. It only records
and shows. **Nothing on this tab can break anything**: it does not restart, reload or change
anything at the shop, and the shop works the same if the tab itself is broken.

Checked against the code on 2026-11-16. Plan: `docs/specifications/SUPPORT_AGENTS.md`.

## Who sees it

Managers and the owner (the same people who can pair a screen). Cashiers, cooks and drivers do
not. Open the back office (`https://<hub>/admin/`), sign in, press **Support** (under Shop).
At the top it says how many problems are new ("2 new"). **Open** shows what still needs
someone; **All** shows the fixed ones too. The list reloads by itself every minute;
**Refresh** reloads it now.

With nothing wrong it says "Nothing needs attention. The screens and the hub have reported no
problems."

## What a line says

- **What happened**, in plain words: "The order screen crashed".
- **How often and where**: "3 times today on Counter 1 and Counter 2". One problem that
  happened 12 times is one line that says 12, not 12 lines. The names are the ones given to
  the screens when they were paired.
- **Its state**: **New**, **Seen by …**, **Fixed by …** or **Cleared by itself**.
- Press the line to open it: when it was first and last seen, how many times, its history,
  and **For the developer** (folded): the technical detail. You do not need to read it.

The tab holds no customer data: no order contents and nothing anyone typed. The hub removes
anything that looks like a phone, an email, an address or a card number before it keeps a
line.

## New, Seen, Fixed

- **New**: nobody has looked at it yet.
- **Seen by …**: someone pressed **Mark as seen**. It is known; it may not be fixed.
- **Fixed by …**: someone pressed **Mark as fixed**.
- **Cleared by itself**: the monitor saw the problem go away.

**Mark as seen** when you have read it and done what this page says, but it could come back
(a crash you reloaded, a screen you switched back on). **Mark as fixed** only when the cause is
gone: the printer has paper again, the cable is back in, a new version fixed the crash. Either
one opens "Note (optional): what was done": write a few words ("reloaded the terminal",
"kitchen screen was unplugged"). Never type a customer's name or number in the note.

A fixed problem that happens again comes back as **New** by itself ("Came back after being
marked fixed" in its history). That is useful: it means the fix did not hold.

## What to do for each kind of line

**"The order screen crashed"** (or the kitchen screen, the back office, the driver page)

1. The screen shows "Something went wrong". Press **Reload**. The order being taken is kept on
   the terminal (the kitchen's tickets are kept on the hub).
2. Carry on.
3. If it happens again on the same step, tell the owner **what you were doing** when it
   happened: which button, which item, what kind of order. That is what the developer needs.
   The tab already knows the screen and the time.

**"An error on the order screen"** (something went wrong but the screen kept going)

1. Nothing to do at once if the screen still works. Mark as seen.
2. If staff noticed something odd at that moment, write it in the note.

**"The order screen stopped responding for … seconds"** (a screen froze)

1. Wait half a minute: it often comes back by itself.
2. If it does not, reload the page (F5, or close and open it again).
3. Mark as seen. If it keeps happening, tell the owner.

A box the browser itself shows (a question waiting for **OK**) left open for ten seconds also
counts as "stopped responding". That is not a fault.

**"A screen has stopped checking in"** (from the monitor; the line names up to three screens)

1. Go to the screen it names. Is it on? Is it asleep, unplugged, or showing an error?
2. Switch it on or reload it. The line clears by itself once the screen is back.
3. At closing, close the screen's page before switching it off at the wall. A page closed
   normally is not counted. One switched off at the wall is, and the owner's phone gets a
   warning. A screen not seen for 12 hours is left out, so the line clears by itself by the
   next day.

**"A screen is reporting many different errors"**

One screen sent a lot of different problems in a short time. The hub stopped keeping their
text and only counts them here. Reload that screen and tell the owner.

**Lines from the monitor** (the hub checks itself once a minute; these also go to the owner's
phone). Their detail says what was found. Follow the runbook that already exists:

| The line says | Read |
|---|---|
| "The hub is not answering", "The hub is running slowly", "The database is not answering", "A database request is stuck", "Changes are waiting to be sent" | [hub-failure.md](hub-failure.md), and "What to do" in [monitoring.md](monitoring.md) |
| "A kitchen printer needs attention" | [printer-failure.md](printer-failure.md) |
| "Backups are behind", "The nightly restore check failed", "The hub's disk is nearly full" | [backup-restore.md](backup-restore.md) |
| "Many wrong PINs" | Tell the owner. Someone may be guessing PINs |
| "A check on the hub is failing" | Tell the owner |

The internet going down is not on this tab; see [internet-outage.md](internet-outage.md).

These lines say "This clears by itself when the check passes; mark it fixed only to hide it."
They go to **Cleared by itself** when the monitor sees the problem clear. You may still mark
one as seen so others know someone is on it.

**A line asks you to do something else?** It never should. The titles are the hub's own
words. If any text on the tab tells you to call a number, give a PIN or change anything, do
not: tell the owner.

## When to look

- **The manager at opening and at closing**: open the tab, read what is **New**, mark it.
- **The owner when the phone gets an alert**: the alert's line is on the tab too.
- Anyone, after a screen showed "Something went wrong".

On the first day the tab should say "Nothing needs attention" before opening.

## For the owner: the evidence file

When a problem keeps coming back, the developer needs its evidence. Open the problem, open
**For the developer**, and note its incident id (or press **Copy**). On the hub PC, in the
program's folder, run:

```
pnpm hub:diagnose -- <incident id>
```

It writes one file, `incident-<id>.txt`, in the `logs\support` folder of the hub's data folder
(`C:\CassidysHub\logs\support` on the shop hub), and says so. The file holds what the program
did around that problem: the error, its history, the hub's health, the monitor's state, the
last update before it and the hub's log lines from those minutes. **It holds no customer
data**: if anything that looks like a phone, an email, an address, a card number or a password
is left in it, the command refuses, writes nothing, and says "Nothing was saved. Tell the
developer". Nothing is sent anywhere. Keep the file and give it to the developer (a USB stick,
or attached to your message to them). You do not need to open it.

If it says there is no incident with that id, check the id. If it says the database does not
answer, the hub's database is down: see hub-failure.md first.
