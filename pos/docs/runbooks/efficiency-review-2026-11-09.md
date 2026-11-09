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

# Third review — after M6-T05e, M6-T15, M6-T10a, M7-T01

Commits 7892e35, 5d81f50, bc8a5db and ece3bb8. Quality first; workflow only.

## What worked (keep)

- **Fresh reviewer per area with a one-page brief.** Cost per first round: about
  108k (T05e), 120k (M7-T01 on Sonnet), against about 300k for the long-resumed
  reviewer. Narrow confirms on the same agent stay cheap (2–9 tool uses). Every first
  round still found real defects, including blockers: a refused kitchen fire could
  open the card sheet; a reader-held grace that never expires; the AI schema offering
  "remove the only crust"; a stale ETag.
- **Cheapest model that can do the job.** Sonnet reviewed the non-money M7 diff and
  found two blockers and six should-fix items. Keep the strong model for money diffs.
- **Browser checks against the real sandbox** found a layout bug no test saw (three
  ticket buttons squeezing "Send to kitchen") and confirmed the payment-hold refusal.
- **Mutation checks catch vacuous tests.** The first AI-schema agreement test passed
  with a wrong error-path filter; a mutant survived and exposed it.

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| A second POS shell test lost a key under full-gate load (same race as before) | one refused gate | When a flake class repeats, fix the class: all window key presses go through `press()`, which flushes effects first |
| Oracle tests written after the code (AI schema, attention reasons) missed cases the reviewer found | two review rounds | For code derived from a source of truth, write the comparison test first (errors with and without the selection), then prove it can fail with a mutant before trusting green |
| Time-window logic keyed on a timestamp that background work keeps refreshing | one review round | For any grace or age rule, name what writes that timestamp before using it |
| Heredocs with backticks or `${` broke twice | two re-runs | Edit scripts with backticks go through the Write tool, never a heredoc |
| `mutate.mjs` lost the summary when a mutant printed megabytes | one manual run | Fixed: large output buffer |

## Agent handoffs (per agent-team-ops)

- Keep: one lead; one fresh reviewer per area, resumed only for narrow confirms within
  that area; Sonnet for non-money, strong model for money.
- No code workers yet. M7-T02 (alias table: migration, admin route, admin screen,
  schema aliases) touches several layers but one feature; the lead does it. A worker
  candidate later: M7-T10's 100-scenario test-call harness, which is file-only and
  checkable against the hub's quote endpoint.

# Fourth review — after M7-T02, M7-T03a, M7-T03b1, M7-T03b2

Commits f616e95, 7deaa40, 52f3a5e and c40ed8d. Quality first; workflow only.

## What worked (keep)

- **Independent review on every security-facing slice.** Each first round found a real
  blocker: aliases resolved to the wrong item's option; an AI agent could send a 100%
  manual discount; an over-long cancel reason would have written a permanent unreadable
  event. It also surfaced an existing staff-path gap (manual discounts never need a
  manager), now M6-T10c.
- **Design note before code** for the AI order routes (committed with owner question
  Q-41) kept the kitchen-safety rule fixed while the details changed in review.
- **Mutation checks** again caught weak tests (a wrong header name, a shared idempotency
  scope that one key could not reveal).

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| Reused schemas exposed fields to a less-trusted caller (manualDiscount, coupons, delivery zone, table number) | two review rounds | When a less-trusted caller (integration, public) reuses a schema, build it with `.pick` (allow-list), never `.extend` or `.omit` of a staff schema |
| Strings stored with a prefix overflowed their destination limit (note, cancel reason) | one blocker | Any composed string is validated against the destination's limit, computed from the real prefix |
| `String.replace` with `$$` in the replacement wrote `$` into a migration | one repair | Edit scripts replace with `split(a).join(b)`, never `.replace(a, b)` |
| The dev database was migrated for a CLI smoke test before review (the rule existed) | a manual schema patch | CLI smoke tests run against a test database until review is done |
| A test changed a random key's last character to "A" (1-in-64 flake) | one confusing failure | Mutating random test values always picks a value guaranteed to differ |

## Agent handoffs (per agent-team-ops)

- Reviewer context grows with every resume (about 100k to 190k over four rounds). Keep
  resuming within one feature (M7 integration), start fresh for the next area (M6-T10c
  staff discounts).
- Sonnet stays the reviewer for non-money, non-auth diffs (it found the alias blocker);
  auth and money diffs keep the strong model.
- No code workers: these slices were tightly coupled (contract, database, route, tests).

# Fifth review — after M6-T10c, M7-T05, M7-T04, M7-T08

Commits 4b1ef7f, 96bea28, 6d83d10 and 4eb14ed. Quality first; workflow only.

## What worked (keep)

- **Independent review found what tests could not:** the AI queue filtered after the
  hub's 200-row limit (a busy night could hide AI orders); a refused AI cart was stored
  under its call id, so the corrected cart was refused for 24 hours; hand-written option
  filters drifted from the validator's rules.
- **Check with the authority instead of copying its rules.** Clarification options are
  now generated cheaply and then checked with the hub validator itself; a whole class of
  "offered but refused" bugs closed, and the copied rules became plain pre-filters.
- **Self-review for small slices** (M7-T08: no money, behind existing auth, pure core)
  saved a reviewer run (about 100k tokens) and still found two bugs (a loop that never
  ended for ranges chaining round the clock, an ambiguous "Monday" a week out).
- **Narrow confirms by resume** cost 3k–20k tokens against about 105k for a fresh review.

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| `mutate.mjs` ran vitest through a Windows shell: a multi-word pattern split into file filters, and a run with no test summary counted as KILLED | two false kills (re-checked: both guards were real) | Fixed: vitest runs without a shell; a run without a summary is an ERROR, never a kill. A check that cannot tell "failed" from "did not run" is not a check |
| Mutation batches typed into a shell loop split snippets on `\|` (snippets contain `\|\|`) | one wrong batch, one restore from backup | `mutate.mjs --batch list.json`: snippets live in JSON and never pass through a shell |
| `node -e` edits with nested quotes failed three times | three retries | Single replacements use the Edit tool; several use a scratch script written with Write. No `node -e` with quotes inside |
| Edit-script anchors missed after `check-pkg` ran prettier | two retries | Write edit scripts after the last format run, or re-read the lines first |
| A test date built without zero padding (`2026-11-9`) | one confusing RangeError | Build dates in tests with `padStart(2, '0')` |

## Agent handoffs (per agent-team-ops)

- Fresh reviewer per task, resumed only for that task's confirm: kept each reviewer's
  context near 100k instead of growing across features.
- Model choice held: the strong model for the PII route (M7-T05), Sonnet for pricing
  logic (M7-T04, it found the idempotency dead end), self-review for M7-T08.
- Still no code workers: each slice crossed contract, pricing, route and tests. The next
  worker candidate remains M7-T10's scenario harness; M7-T09 (the agent adapter) lives in
  another repository and is a separate session when the owner points to it.

# Sixth review — after M6-T10d, M7-T06, UX-1, brand restyle, UX-3, UX-2b, UX-4

Commits f028f9d, a343bac, 8faf3e7, 7380779, f22648d, daffc66 and 222e8c8. Seven tasks:
the review was due after four and slipped while the owner was steering the UI live.
Quality first; workflow only.

## What worked (keep)

- **Looking at the real screen at 1024 × 768 after every slice** found what tests could
  not: words broken mid-tile, a ticket squeezed to one line, a header pushed off the
  edge, a builder crushed into one column, duplicate headings.
- **Strong-model review on auth** again found a regression the old code did not have
  (M6-T10d: one permission's check dropped the other's approval).
- **Opt-in modes instead of rewriting tests**: the SP-1 flow is the embedded builder and
  the order screen's `sp1` mode, so the 300+ standalone tests kept guarding the old paths
  while new tests pinned the new ones.

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| The Vite watcher missed CSS appended with `cat >>`; the page kept old rules after reloads | two debugging rounds | After a shell append to a CSS file, rewrite it once (or edit with the Edit tool) before checking the page |
| Anchor scripts failed after prettier reformatted a file (five times) | retries | Edit tool for one or two changes; for scripts, re-read the exact lines after any format run |
| A flaky UI test passed once and failed twice: a tap read a stale render | one false green before the fix | Run every new UI flow test five times before shipping; state rules that must hold go in an effect checked after every render, not in a click handler's snapshot |
| `ship` refused on format: the owner's vendored skill files | one retry | Vendored folders go in `.prettierignore` (done) |
| The efficiency review cadence slipped during owner-driven work | a late review | Count owner-driven slices as tasks too |

## Agent handoffs (per agent-team-ops)

- UI slices stayed with the lead: each one crossed the shell, the order screen, the
  builder and the shared kit, and needed live looks at the browser. No workers.
- Reviews: strong model for M6-T10d (auth), Sonnet for M7-T06 (customer data, privacy);
  UI slices self-reviewed against the impeccable craft floor plus screenshots.

# Review 7 — after M7-T10, two bug-hunt rounds and the cashier browser tests

Commits c1875c6, 676aa54, 281aea5, 1e5dffe. Quality and function first; costs are
observations from the session, not measured token counts.

## What worked (keep)

- **Planted bugs prove a test suite.** The M7-T10 harness passed 110/110 on its first
  run; nine planted hub bugs then showed it can fail, and one survivor exposed a weak
  scenario (equal-priced halves), not a hub bug. The cashier suite caught a planted
  unit-price bug in its scripted flow, while the random-tap run missed it. That gap was
  only visible because the bug was planted.
- **Hand testing in a real browser found six real bugs in an hour** that 300+ unit tests
  missed. Two of the misses had one cause: the **test fakes labelled data unlike the real
  engine** (kitchen words without NO/XTRA, kitchen names without sizes). Fixing a bug
  now includes checking whether a fake hid it.
- **Hand-written expectations, not engine-derived ones**, keep a harness from agreeing
  with the code it checks.

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| Scripted edits with backticks, `${…}` or regexes inside `node -e` or heredoc scripts broke three times (escapes eaten, one half-applied edit) | retries and one test run that proved nothing | Use the Edit tool for TypeScript with template literals or regexes; keep split/join scripts for plain text. After any scripted edit, grep for the new text before running tests on it |
| The browser pane was hidden, so timers were throttled and screenshots lagged; a timing check hung and one "bug" (keyboard PIN) was partly the tool typing without key events | about 15 minutes and one half-false finding | Timing and keyboard behaviour go through the cashier runner (Playwright key events, a real foreground page); the pane is for looking. Use `key`, not `type`, for keyboard input there |
| The random-tap run first spent most taps in menus away from the order (1 settled check in 300 taps) | a run that proved little | It now reports coverage (distinct buttons, settled checks), fails if it never checks a priced ticket, and weights taps toward building orders |

## Agent handoffs (per agent-team-ops)

- None this stretch: each piece needed the live browser, the dev servers or a single
  checker the lead was building. The cashier suite is now the checker that would make
  UI work delegable (a worker can run `pnpm test:cashier`).

# Review 8 — after M9-T07a/b and M9-T08a/b

Commits dc5143a, f07c300, b8eb6f0, 9fc8b3d.

## What worked (keep)

- **Independent review on rules that carry legal or security weight, not only on payment
  code.** The California rules passed 13 tests and 8 planted bugs, and the review still
  found six real defects (a crash, hidden meal violations, rounding, drift, split meals,
  partial weeks). The security review of the time clock found a trace-free lockout reset
  that no test would have looked for. Both cost about 90k subagent tokens each and were
  worth it; extend the rule to "legal, security or money".
- **A planted bug that survives is a finding about the test.** Three this stretch: a
  concurrency test that never raced (now a deterministic race with a held transaction),
  a filter with no case, and a clamp only visible through meal length.

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| `ship` refused on format because unformatted work in progress for the *next* task sat on disk (the format check covers the whole repo) | one gate rerun (about 8 minutes) | Format new files as they are written, before any ship runs; or draft the next task's files outside the repo (done once with the admin test, worked) |
| Two test expectations were off by my own arithmetic (half a minute of overtime) | two quick reruns | Work hand-computed expectations to the second when inputs carry seconds |
| A Blueprint prerequisite (Q-13 for M9 inventory) was only noticed when starting the task | none (caught before building) | Read the milestone's Prerequisites line before picking its next task |

## Agent handoffs (per agent-team-ops)

- Two read-only reviewers (strong model), each with a scoped brief naming the files and
  the questions; both reports came back with failing inputs, which made every fix
  test-first. No code workers: each slice touched the same few files in sequence.

# Review 9 — after M9-T08c/d/e, Q-43a and M9-T06

Commits 0e78dac, b796523, 09d2874, b1d4952.

## What worked (keep)

- **Owner answers turned into code the same hour.** Q-43 item 1 became a per-group menu
  setting (not a crust special case), so wing style and sandwich sides kept printing and
  the owner can change it in the editor.
- **A browser test that a planted bug actually fails.** The cashier kitchen-words check
  failed on "Regular crust" when the engine bug was planted, so the human-style suite now
  guards the ticket wording, not only the totals.
- **Cross-checking an export against a second number.** The ProfitPlus item rows must add
  up to the sales report's net (in the API test and by hand on the dev data: $155.86).
- **Drafting the next task's files in the scratchpad while a ship runs** (the ProfitPlus
  store and API test): nothing half-written sat in the repo's format or lint check.

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| A mutation batch without `pattern` reported 4 "SURVIVED": the missing field reached the run as the text "undefined", every test was skipped, and "4 skipped" counted as passing | one rerun, and a false alarm about the tests | `mutate.mjs` now refuses a batch with a missing field and reports NO TESTS RAN unless a test passed or failed (checked both ways) |
| `ship` refused on a lint error in the *next* task's domain test, sitting in the repo (review 8's lesson, again, for lint instead of format) | one gate rerun (about 8 minutes) | Before shipping, run `check-pkg` on every package with uncommitted work in progress, not only the ones being shipped; or keep that work in the scratchpad |
| Ran a mutation check while a `ship` gate was running: the working tree is shared, so the gate could have tested mutated code | a possible gate rerun (a bad commit is impossible: a mutation can only fail the gate) | Treat the working tree as an exclusive resource while `ship` runs: no mutations, no test edits; draft in the scratchpad |
| An inline heredoc script wrote one file and then failed on the second, leaving a half-applied doc edit | one idempotency fix | Doc-edit scripts compute every change first and write at the end (all or nothing); Write tool for the script |
| `pnpm test:cashier` started once without `TEST_DATABASE_URL` | one quick rerun | Export it in the same command as every test run |

## Agent handoffs (per agent-team-ops)

- None this stretch: the crust change and the export were each a few files in sequence,
  with the browser and the dev hub as exclusive resources. M9-T10 (accounting export)
  carries money weight, so it gets an independent read-only review before it ships.

# Review 10 — after M9-T10, the numbering fix, M9-T09, the M10 audit and R-01 to R-05

Commits fd093c2, 4f4f77e, 53cd9b6, 1f42026, 17410b6.

## What worked (keep)

- **Independent review on everything with money, privacy or order-state weight.** Four
  reviews this stretch; each found something real that tests had not: past journal days
  being rewritten (a design flaw, not a bug), continuous numbering hiding every order,
  managers able to infer pay, and a type-only change tripping the past-time check.
- **Reader agents for a wide, read-only audit.** Four mid-size-model readers mapped all 152
  playbook IDs in parallel; the lead confirmed the top claims in the code before acting.
  Asking each reader to save its own table to the scratchpad avoided retyping 150 rows.
- **Red first, then a planted bug.** Every risk fix had a failing test before the code; two
  planted bugs survived and each pointed at a weak test (a single-rate fixture, a
  migration-seeded role tested through the domain list).

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| Inline `node -e` with template literals broke three more times (`$0` and backticks expanded by the shell) | three repair edits | No exceptions: any edit containing a backtick, `$` or a regex goes through the Edit tool or a script written with Write |
| `ship` refused again on lint in work in progress for the next task (review 9's lesson, not followed) | one gate rerun | Before every ship, run `check-pkg` on each package with any uncommitted change (the loop now used is the habit) |
| A test that moved the clock forward raced the app's own scheduler in the full gate (passed alone) | one gate rerun | Tests that advance time past a scheduled fire run in an app with `outbox: { enabled: false }` |
| A planted bug in the domain role list "survived" because the database roles come from migrations | none (found the real guard) | Plant the bug where the behaviour is enforced (the migration), and keep the cross-check test for the copy |

## Agent handoffs (per agent-team-ops)

- Readers (mid-size model, read-only) for the audit; reviewers (strong model, read-only)
  for money, privacy and state. No code workers: each fix touched shared files in order.

# Review 11 — after R-09, R-06, R-07 and R-08

Commits 18a7de5, 7edd3b1, b3b14d5, b7f8856.

## What worked (keep)

- **Reusing an existing action instead of inventing state.** R-08's acknowledgement is the
  KDS START event (already audited, versioned, replay-safe), so the fix was one rule on
  the hub and a label on the screen.
- **Failing open where failing closed would stop the shop.** The R-09 lease lets the pump
  run when the lease cannot be read; found because the dev hub reloaded before its
  migration and every poll failed.

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| Inline `node -e` with a regex and `\u0000` broke again; a heredoc collapsed `\w` in a JSON file | two retries | JSON and code with backslashes are written with the Write tool, never through the shell |
| A test helper was called with one argument where it needs two (a 400 that looked like a product bug) | one rerun | Read the helper's signature before reusing it in a new test |
| Fixtures that bumped a changed ticket broke when the rule changed (7 KDS tests, 1 API test) | one adaptation pass | Expected: a new rule changes fixtures. Adapt them to the rule (acknowledge first), never loosen the rule |

## Agent handoffs (per agent-team-ops)

- None this stretch: each fix was a few files in sequence, checked by tests and planted
  bugs. Reviews stay for money, privacy and order state.

# Review 12 — after R-17, R-13, R-14, R-20 and M10-T04

Commits dd5a850, 8f5762f, 3ecac2f, 34bf5a2, f79ab0d.

## What worked (keep)

- **An independent review for operational scripts, not just money.** The backup review
  found two blockers no unit test could: the drill refused the hub's own production
  settings, and the check could read a dump still being written. Both were fixed by
  design (pg_restore directly; partial file, then checksum, then rename).
- **Pure policy module plus thin scripts.** Freshness, keep counts, sealing and the drill
  verdict live in `scripts/backup/policy.mjs` with `node --test` tests; the scripts only
  do I/O. End-to-end runs on the dev database then confirmed the wiring.
- **Settings-changing scripts are written, never run.** The Task Scheduler installer is
  reviewed and documented but left for the hub installer, as the rules require.

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| The first backup design let readers see an unfinished dump | one redesign after review | Any file another process reads is written to a temporary name and renamed when complete; readers require the completion marker |
| The runbook and progress notes were patched with inline `node -e` replacements again (worked, but fragile) | none this time | Same rule as reviews 10 and 11: prose edits with quotes or backslashes go through the Edit tool |
| A crashed in-flight idempotency claim blocked retries for 24 hours (R-20) and was only found by the audit | none (found before the shop) | In-flight records always get a short expiry; the long TTL is set only on completion |

## Agent handoffs (per agent-team-ops)

- One read-only reviewer (strong model) for the backup scripts. No code workers: each
  risk fix touched shared files in sequence, and the dev database is an exclusive resource.

# Review 13 — after M10-T05a/b/d, T05c, T05e and M10-T07a

Commits 6c01638, 32b2b93, 62fc614, 66be54b.

## What worked (keep)

- **A scenario map as data, checked by a test.** `tests/reliability/scenarios.json` lists
  every §15.4 scenario with its tests; one test proves every named test exists and one
  command (`pnpm test:reliability`, about 30 s) reports per scenario. Cheap to keep honest.
- **Real topology over mocks where it is cheap.** The printer fault test starts the real
  hardware service as its own process (node directly, never a shell, so it always stops)
  against the hub app and a TCP socket; it passed first time and now guards the seam.
- **Independent review keeps paying.** Both reviews (replay after a crash, after-restore)
  found real gaps no test had: an alert that hid printer faults and never expired, unsent
  print jobs and timed sends that would run twice after a restore.
- **Planted bugs found weak tests twice** (a scheduled order not covered by the alert's
  filter; a future send not counted): each time the test was strengthened, not the bug
  ignored.

## Waste observed and corrections

| Observation | Cost | Correction |
|---|---|---|
| Python heredocs turned `\u0000` and `\n` into a real NUL and a real newline inside TypeScript strings (twice) | two repair passes | Same rule as reviews 10–12, now without exception: any edit with a backslash escape goes through the Edit tool |
| `ship` refused once on lint in a test file: the lint ran in a `;` chain whose failure did not stop the ship | one gate rerun | Chain the pre-ship checks with `&&`, or run check-pkg (which fails loudly) first |
| A Write was refused because the formatter had changed the file since it was read | one re-read | After running prettier on a file, read it again before a full rewrite |
| A dependency install for one test was blocked (offline store incomplete) | one redesign | Prefer a design that needs no new dependency (a spawned process, or the test in the package that already has the dependency) |

## Agent handoffs (per agent-team-ops)

- One read-only survey agent (mid-size model) mapped the fault scenarios to existing
  tests before planning; two read-only reviewers (strong model) for order state and the
  restore. No code workers: every slice touched shared files in order, and the test
  database and dev hub are exclusive resources.
