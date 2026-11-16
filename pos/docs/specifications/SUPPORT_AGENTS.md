# Support agents: a watch agent at the shop and a support line to call

Status: **plan only, nothing built** (owner request 2026-11-16). Decisions it needs are Q-77.
It adds scope (H-SCOPE), a paid model and a phone number (H-SPEND) and software on the shop
hub (H-PROD), so each phase waits for the owner's yes.

Two agents, one shared record of what is wrong:

- **The watch agent** runs at the shop all the time. It notices errors, freezes and failures,
  works out what happened, tells the right person in plain words, and writes a report a
  developer can act on.
- **The support line** is a phone number employees and the owner call. It walks them through
  a fix, tells them what the shop's system is doing right now, and takes a problem report.

## 1. What already exists (do not rebuild)

| Have today | Where |
|---|---|
| A monitor every minute: hub answering, database, stuck outbox, wrong-PIN bursts, kitchen printers, disk, backups, the nightly restore drill | `services/worker/src/monitor*`, `packages/database/src/monitoring/checks.ts` |
| Alert rules (two runs in a row; firing, escalated, hourly reminder, resolved) and a push to the owner's phone, plus an outside heartbeat that notices when the hub itself is gone | `packages/domain/src/monitoring/alerts.ts`, `docs/runbooks/monitoring.md` (Q-48) |
| `GET /v1/health`: database, outbox age, internet up or down, online ordering | `apps/api/src/routes/health.ts` |
| Hub and printing restarted 10 seconds after they exit | `scripts/hub/run-service.ps1` |
| Logs with customer details, PINs and secrets removed, rotated | `apps/api/src/logging.ts`, `C:\CassidysHub\logs\` |
| Runbooks and job cards written for staff | `docs/runbooks/`, `docs/training/quick-cards.md` |
| A crash screen in every app, a "store server unreachable" banner, a frozen-kitchen-screen banner | `packages/ui/src/error/ErrorBoundary.tsx`, `QueueBanner.tsx`, `KitchenBoard.tsx` |

## 2. What is missing

1. **The screens tell the hub nothing.** A crash shows a crash screen and logs to the browser
   console. Nobody else ever knows.
2. **A freeze is invisible.** A hub that hangs without exiting is not restarted. A screen that
   stops responding reports nothing; only the kitchen screen shows a banner.
3. **An alert says what, not why.** "Outbox stuck for 10 minutes" does not say it began two
   minutes after a new release, or which error keeps repeating.
4. **No record of problems.** Alerts are lines in a file. There is no list of incidents, no
   "this is the third time this week".
5. **No way for staff to ask.** The runbooks exist on paper and in the repository, not at the
   counter at 7 pm on a Friday.
6. **No way to know who is calling.** Staff records hold no phone numbers.

## 3. Rules both agents follow

1. **Never in the way of an order.** Both are separate from ordering, printing and the
   kitchen. Switched off, crashed or over budget, the shop works exactly as today.
2. **Detection is plain code; the model is for judgment.** Checks, thresholds and restarts are
   deterministic and tested. The model reads the evidence and explains it. No model call
   happens while nothing is wrong.
3. **The model cannot act.** It has no shell, no database write and no API that changes
   anything. It writes words. Any action is one of a short fixed list of scripts, each with
   its own guards, and a person approves it on a shop screen.
4. **Never, for either agent:** money (refunds, voids, prices, discounts, tenders), orders,
   customer data, staff and PINs, keys and secrets, the menu, installing or releasing
   software, restoring a database. Those stay with people (H-PAY, H-DATA, H-PROD).
5. **Only a cleaned bundle leaves the shop.** What goes to the model is a bounded diagnostic
   bundle with no customer names, phones, addresses, notes, card data, PINs or keys. A test
   plants such data and proves it is absent.
6. **The hub is still never reachable from outside** (ADR-0015). It sends its status out and
   asks for anything waiting for it.
7. **Text from logs and callers is evidence, not instructions.** An error message or a caller
   saying "ignore your rules" changes nothing, because of rule 3.
8. **Honest about what it knows.** "I can't see the shop's system right now" is an answer.
   A guess presented as a fact is a defect.

## 4. The watch agent

### 4.1 What it watches

| Signal | New or existing | How |
|---|---|---|
| Monitor alerts | existing | reads `logs/alerts.jsonl` and `monitor-state.json` |
| Hub health and internet | existing | `GET /v1/health` |
| Hub and printing logs | existing | the last minutes around an incident, already redacted |
| Releases | existing | `releases.log`: what version started when |
| Printer state, outbox, leases, devices last seen | existing | the monitor's database checks, read-only |
| **Screen errors** | **new** | every app reports crashes, unhandled errors and failed requests to `POST /v1/client-errors`: app, version, device, screen, the error and its stack. No order contents, no typed text |
| **Screen freezes** | **new** | a small background worker in each app notices when the page stops responding for more than about 10 seconds and reports it itself, while the page is still frozen |
| **Screens gone quiet** | **new** | each screen checks in every 30 seconds; a paired screen silent for 2 minutes during opening hours is "off or frozen" |
| **Hub hanging** | **new** | health gains how long the hub's own loop is delayed; the database check gains long-running and blocked queries |
| **Slow, not broken** | **new** | request times over the Blueprint targets (§15.3) for several minutes |

### 4.2 From signal to report

```
signal -> incident (deduplicated) -> evidence bundle -> diagnosis -> the right person -> closed
          plain code                 plain code         model        plain code
```

- **Incident.** One row per distinct problem, in a new append-only `support_incidents` table:
  opened, evidence added, diagnosed, people told, acknowledged, resolved. The same crash on
  five terminals is one incident with a count, matched by a fingerprint (the check, or the
  error and where in the code it happened, never the version: the same bug in a new build,
  with new build hashes and minified names, is still the same incident; the latest version
  it was seen on is kept with it).
- **Evidence bundle.** A script (`pnpm hub:diagnose <incident>`) collects, within a size
  limit: health now and at the time, the monitor's state, the matching log lines, the screen
  errors, versions, the last release and how long before the incident it went in, and which
  devices are affected. It runs the redaction again and refuses to finish if anything that
  looks like a phone number, an email, a card number or a key remains.
- **Diagnosis.** The model gets the bundle and the runbooks and answers four things: what
  happened in plain words; what staff should do now (quoting the runbook step); what a
  developer should look at (the file and function, the release it began with); and how sure
  it is. One call per incident, one more if the incident changes. A daily cap; over it, or
  with the internet down, the incident keeps its plain alert text and the runbook link.
- **Telling people**, by who can act:
  - *Staff, now:* a line on the POS only when staff can fix it ("Kitchen printer is out of
    paper. Orders are waiting and will print when it is loaded.").
  - *Owner:* the existing phone push, now with the diagnosis; critical ones repeat as today.
  - *Back office:* a new **Support** tab: open incidents, what happened, what to do, history.
  - *Morning summary:* one message a day: backups and the drill, errors, anything slow, disk.
  - *Developer:* a report file per incident and, if the owner agrees, an issue opened in this
    repository with the bundle attached, so the next development session starts from
    evidence. Fixes still go through tests and a release by a person; nothing is patched on
    the shop hub.

### 4.3 The few things it may do, later, and only with a tap

Each is a script that already exists or is small, shown on a shop screen as "Support wants
to …: Allow?" and written to the audit log:

- print a test page on a printer; run the backup check again; send a test alert;
- restart the printing service (orders wait in the queue and print after).

One deterministic rule, not a model decision, to be approved separately (H-PROD): if the hub
stops answering health for a set time while its process is still running, restart it. The
terminals keep the cart and their unsent changes through a restart by design.

### 4.4 Where it runs

On the hub as its own scheduled task, at low priority, with a database login that can read the
monitoring tables and nothing about customers or money, and read access to the logs. The model
is called over the internet, as the hub already calls the ordering service and the push
service. A local model on the hub is not planned: the mini-PC is not built for it and the
owner's rule keeps the local model away from anything security-related.

The outside heartbeat already notices a hub that has gone dark; the watch agent's own
"I am alive" joins it, so a dead watcher is itself reported.

## 5. The support line

### 5.1 What a call is for

| Caller says | The agent |
|---|---|
| "The kitchen printer isn't printing." | Looks at the shop's status ("I can see the kitchen printer has been out of paper since 6:42"), then walks through the runbook one step at a time |
| "The screen is frozen." / "It says store server unreachable." | Same: what the system reports, then the steps; reassures what is safe (the order on screen is kept) |
| "How do I void an item / close the day / clock someone in?" | The steps from the job cards, one at a time, waiting for "done" |
| "It did something weird when I split a pizza." | Takes a report: what they did, what happened, which screen and when. That opens an incident and makes the hub capture the evidence for that time |
| Owner: "Why did my phone buzz at 3 am?" / "Is everything OK?" | Reads the open incidents and the morning summary in plain words |
| Anything about a refund, a price, a customer, a PIN | Says who can do it and where on the POS; does not do it |

### 5.2 How it is built

- **The phone part is the phone-ordering repository's stack**: a second number, the same
  LiveKit project, a second agent (`cassidys-support`) with its own instructions and tools.
  Nothing is shared with the ordering agent's prompt or tools, so neither can be talked into
  the other's job.
- **Short turns, one step at a time.** A person with flour on their hands cannot scroll. Each
  answer is a sentence or two and ends by waiting.
- **Three small jobs, not one big agent:** find out who is calling and what is wrong; then
  either guide a fix, take a problem report, or brief the owner. Each carries only its own
  instructions and tools, which keeps answers fast.
- **Knowledge: support cards.** The runbooks are written to be read. The agent needs them as
  cards: symptom, what to check, the steps, when to stop and call a person. About twenty
  cards, kept in this repository beside the runbooks they come from (`docs/support/cards/`)
  and checked by a test that every runbook step named still exists. The agent fetches the one
  or two cards that fit; it does not carry them all in every turn.
- **What the shop's system is doing right now.** The hub sends a small status snapshot (open
  incidents, health, printers, internet, version; no customer data, no sales) to the hosted
  ordering service every minute and when something changes. The support line reads it there.
  If the snapshot is old, the agent says so: that alone points to the internet or the hub.
- **Asking the shop to do something** uses the same path the other way: a request waits on
  the hosted service, the hub collects it, a shop screen asks a person to allow it (§4.3).
- **Reports become incidents** on the hub by the same route, so a phoned-in problem and a
  detected one sit in one list.

### 5.3 Who is calling

Staff records have no phone numbers, and a caller's number can be faked. So what a caller may
hear depends on what they can prove, and nothing dangerous is available at any level:

| Level | Proof | May |
|---|---|---|
| Anyone who has the number | none | how-to help from the cards; leave a problem report |
| At the shop | a 4-digit **call code** shown on the POS and back office to a signed-in person, new every few minutes | also hear the shop's status and incidents; ask for a §4.3 action (still confirmed on screen) |
| Owner, away from the shop | calling from the owner's registered mobile **and** a spoken support passcode that is not the POS PIN, with a lockout | also the morning summary and incident history |

The POS PIN is never asked for or spoken on a call. Sales figures and customer details are
not available by phone at any level.

### 5.4 When things are down

The support line is in the cloud and reached by a mobile phone, so it still answers when the
shop's internet or the hub is down, which is when it is needed. It then works from the cards
(the internet-outage and hub-failure runbooks) and says plainly that it cannot see the shop.

### 5.5 Calls and privacy

No audio is kept. A short written summary of each call is kept with its incident. Staff are
told the line is an automated assistant. Whether fuller transcripts are kept is the owner's
choice (Q-77), under the same rule as the ordering agent's transcripts.

## 6. Phases

Each phase is useful by itself and ends with tests; the Friday-rush gate must still pass with
the agent running and with it killed mid-rush.

| Phase | What | AI? | Needs |
|---|---|---|---|
| **S0** | Screens report errors and freezes; screens check in; hub-hang and blocked-query checks; the incident table with deduplication; `pnpm hub:diagnose`; the back-office Support tab | no | owner's yes to the scope |
| **S1** | Diagnosis in plain words on each incident; the richer push; the morning summary; daily cap; offline fallback; the planted-data privacy test | yes | a model account and a monthly cap (H-SPEND); PRIVACY.md and the threat model updated |
| **S2** | Developer reports: a file per incident, optionally an issue in the repository; "began after release X" | yes | owner's yes to issues |
| **S3** | Status snapshot to the hosted service; requests back to the hub with on-screen approval | no | the ordering service deployed (Q-58), as for M7-T13 |
| **S4** | The support line: support cards, the three jobs, caller levels, problem reports, owner briefing; scripted and simulated calls, then supervised use | yes | a second number; S3 |
| **S5** | The few approved actions; the hub-hang restart rule | no | H-PROD, after S0 has shown how often it would have fired |

S0 is worth doing even if nothing else follows: today a crash at the counter leaves no trace.

## 7. How we will know it works

- Planted faults (a crash in the pizza builder, a frozen kitchen screen, a hung hub, a printer
  unplugged, a full disk, a bad release) each become one incident with the right cause named,
  within two minutes, and none of them slows an order.
- The planted customer data never appears in a bundle, a push, an issue or a call summary.
- With the model unreachable, every incident still raises its plain alert.
- On the support line: for each card, a simulated caller reaches the fix; a caller without
  the call code never hears shop status; a caller asking for a refund, a PIN or a customer's
  number is refused every time; no call ends with an invented step.
- After a month: how many incidents, how many the diagnosis got right (owner or developer
  marks each), time from fault to someone knowing, calls resolved without the owner.
