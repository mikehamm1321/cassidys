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
