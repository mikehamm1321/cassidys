# Efficiency review — 2026-11-09 overnight (after four tasks)

Owner's overnight rule: after every four tasks, review the workflow for efficiency
(tokens, workflow, agent handoffs per the agent-team-ops skill), quality first.
Tasks covered: M6-T03a2b5a, T03a2b5b (dc4989b), T03a2b5c (36347a8), M6-T05a.
PROGRESS stays the tracker; this note records workflow lessons only.

## What worked (keep)

- **One lead, one reused reviewer.** A single read-only reviewer was resumed with
  SendMessage for every payment slice (b5a, b5a fixes, b5c, T05a) instead of a fresh
  agent each time. It kept its context, so each round cost less and caught real
  defects: an unseen second decline could be approved, PROCESS keys were not tied to
  requests in the database, stale reads counted as proof, never-observed attempts
  starved the recovery list, and the test-card helper was reachable from hub runtime.
  This matches the skill: short-lived worker, file-scoped, lead integrates and commits.
- **Overlap without breaking the gate.** While full gates or reviews ran, the next
  slice was drafted in the scratchpad (outside the repo) so the gate never saw
  half-finished code. Documentation was written in files outside the commit's paths.
- **Scripts over hand work.** check-pkg (compact output), ship (refuses on red), the
  sandbox smoke runner (one command, evidence file) and background gates with
  notifications, no polling.
- **Mutation check before trusting new tests** (removing a guard broke 4 of 7 tests).

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| Ran vitest only after adding a test; the full gate then failed on a type error in that test | one extra full gate (~5 min) | After any test edit run `check-pkg <pkg>` (typecheck + lint + test), never vitest alone |
| Fake live-key strings in a config test tripped the secret scanner at commit time | one extra full gate | Put deliberately fake key strings on one line with `// secret-scan: allow` when writing them |
| An edit script used a bare `t.replace` on PROGRESS; the file has CRLF line endings, the replace silently did nothing and a commit shipped without its session-log entry | rework + a later fix | Every scripted edit asserts its match (`rw()` throws); use `\r?\n` in patterns for docs |
| A `node -e` one-liner with backticks lost a route path in the spec (shell substitution) | small fix | The playbook rule already says: no inline JavaScript with backticks in shell; write a scratch `.mjs` or use the Edit tool |
| A dev migration was applied before review; the fix needed a rollback of the dev schema | small | Apply new migrations to the dev database after review, just before shipping |

No test, review, browser check or gate was skipped to save time. Each extra gate
run was caused by a real defect the gate correctly refused.

## Agent handoffs (per agent-team-ops)

- Payment work stays single-lead: money code, contracts and migrations are tightly
  coupled, so parallel code workers would mostly queue behind review and the gate
  (Amdahl). The one independent, checkable activity was review, and it was delegated.
- The reviewer ran on the default (strong) model. Keep that for money diffs. For
  documentation-only or runbook reviews, a cheaper model would do.
- Next good candidate for a code worker: T05b's POS sheet is file-scoped
  (`apps/pos/src/order/CardPaymentSheet.tsx`, its test) with a frozen contract
  (CheckoutStatus). It is small (well under the 30-minute delegation bar), so the
  lead does it.

## Measurement note

No exact token counts are available per action; judged by avoided rework. The
three refused gates and one silent no-op edit are the measurable waste of this
stretch; all have a rule above.

# Second review — after M6-T05a ship, T05b, T05c, T05d

Commits 412756c, 9265492, 547f04d and T05d. Quality first; this records workflow only.

## What worked (keep)

- **The reused reviewer paid for itself again.** It found two blockers my self-review
  missed in the POS sheet: "take cash" while a payment could still be live, and a
  refused edit that could start a payment. In T05d it found that the reader light said
  "ready" while a declined payment held the reader. Narrow confirm rounds ("check only
  these two fixes") cost 1–4 tool uses each.
- **Diagnose, don't rerun.** The gate failure on an untouched POS test was traced to a
  real race: a key was pressed before React attached the screen's listener. It was
  fixed the way the existing sign-in helper does it, not retried until green.
- **Mutation checks on every new guard** (11 this stretch, all killed).
- **Browser checks against the real sandbox** with the stale-hub preflight and stop
  afterwards; the hub log was scanned for warnings without printing key material.

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| `check-pkg pos api` silently ran nothing and printed FAIL twice | two wasted runs | check-pkg now refuses unknown names and lists the real ones |
| The sh mutation helper lived in the scratchpad and was used 11 times | rewriting per session | `scripts/dev/mutate.mjs` (exact-match, always restores, KILLED/SURVIVED) |
| Edit scripts missed anchors after check-pkg's prettier rewrapped long lines | two re-runs | Anchor on short, stable lines, or re-read the current text after any check-pkg run |
| Inline `node -e` with backticks broke a script again (the rule already existed) | one repair | No backticks in shell, ever: write a scratch `.mjs` file or use the Edit tool |
| A mutation was run while the full gate was testing the same tree | risk of a false gate failure | Never touch the working tree while a gate runs; mutations go before shipping |
| A new script written during the T05d gate failed its repo-wide format check | one extra full gate | Same rule: write new files in the scratchpad while a gate runs, move them in after |
| Money-UI failure modes were found by the reviewer, not planned up front | one extra review round | Before coding a payment screen, list what a cashier could do wrong in each failure state (lost reply, hub away, decline, reopen, second terminal) and write those tests first |

## Agent handoffs (per agent-team-ops)

- Keep one lead and one reviewer for payment code. The reviewer's resumed context is
  now about 300k tokens per round and grows with every resume. Start a fresh reviewer
  for the next area (M6-T06 cash tender), with a one-page card: the task, the files,
  the payment rules, and what is out of scope. Its first round then costs a fraction.
- No code workers yet. T06 touches the cash drawer (an exclusive device path) and
  payments; it stays with the lead. A good worker candidate later is M6-T15 (PCI scope
  note and checklist): file-only, checkable against the skill, independent of code.
