# Delegation Playbook — Parallel Helper Agents

> **Who reads this:** Fable (the lead). Helpers get only their task card, never this whole file.
> **The model:** one lead (Fable) plans, integrates and commits. Short-lived helpers each do **one narrow task in parallel** and report back. Helpers never orchestrate each other, hand off to each other, commit, push or merge. Nothing a helper produces enters the project until Fable has reviewed it, re-run its tests and committed it.

---

## 1. Why so little delegation

Parallel agents pay off only where the work is **independent**, **cheaply checkable**, and free of a **shared bottleneck**. In this project much of the core is tightly coupled: contracts, migrations, the pricing engine and payments. That work stays with Fable. Expect roughly 2–4× throughput on the parallel-friendly milestones, and about 1× on coupled ones. Multi-agent runs can use many times the tokens of a single agent, so spend them where they buy real speed or real independence (fresh-eyes review).

## 2. Serial bottlenecks (only Fable touches these)

| Resource | Why it's serial | Rule |
|---|---|---|
| `packages/contracts/**` | Every app depends on it | Fable only. Freeze the relevant schemas **before** spawning workers that use them. |
| `packages/database/migrations/**` | Ordering and conflicts | Fable only |
| `package.json`, `pnpm-lock.yaml`, root configs (`turbo.json`, `tsconfig.base.json`, ESLint) | Non-mergeable and shared | Fable only. Workers list the dependencies they need in their report. |
| `docs/BLUEPRINT.md`, `PROGRESS.md`, `OPEN_QUESTIONS.md`, `docs/decisions/**`, `AGENTS.md`, `CLAUDE.md`, `.claude/**`, `.agents/**`, `.codex/**` | Project memory | Fable only. Workers may propose text in their report. |
| Full test suite / CI run | Heavy on one machine | Workers run **scoped** tests only (`pnpm --filter <pkg> test`). Fable runs the full suite after integrating. |
| Dev PostgreSQL | Shared state | Workers use **testcontainers** or their own database `cassidys_wt_<taskid>`. Never the shared dev DB. |
| Physical printers, card readers, the shop hub | Exclusive hardware / live ops | Fable only (plus human gates) |
| Stripe sandbox | Shared account state | Workers use the simulated reader and `FakeProvider` only. Real sandbox calls are Fable only. |

## 3. Delegation test (all four must be true)

1. **Big enough:** about 30+ minutes of focused work. Anything smaller, Fable does inline.
2. **Independent:** it doesn't need, and doesn't block, the task Fable is on right now.
3. **File-scoped:** it owns a directory or file set that no other active agent or Fable is editing.
4. **Checkable:** done is proven by tests, the fixture runner, lint, or an explicit checklist.

**Never delegate:** architecture or ADR decisions; contracts; migrations; dependency changes; the pricing engine core (`packages/pricing/src/engine/**`); `packages/payments/**`; state machines in `packages/domain`; anything behind a human gate; owner communication; integration and commits.

## 4. Helper roster (`.claude/agents/`; Codex: `.codex/agents/`, generated from them)

| Agent | Model | Can edit? | Use for |
|---|---|---|---|
| `pos-worker` | opus | Yes, **only its owned paths, in its own git worktree, uncommitted** | Bounded code, tests, fixtures, UI screens, templates, scripts |
| `pos-reviewer` | opus | No (read-only) | Fresh-eyes review of a diff or module against the spec. Give it the code and the spec, **not your conclusion**. |
| `pos-researcher` | sonnet | Only `.agent-drafts/<task-id>/` | Vendor docs, hardware command sets, compliance summaries, provider comparisons |

Fable can override the model per task. Use the cheapest model that can do the job; keep money-math work on opus.

## 5. Lifecycle of a delegated task

1. **Prepare:** make sure the contracts and files the worker depends on are committed in Fable's checkout, so the worktree starts from them.
2. **Card:** write the task card (§8). List owned paths and check that no two active cards overlap.
3. **Spawn:** start 2–3 helpers (5 at most) **in one message** so they run concurrently. Code workers use `isolation: "worktree"`.
4. **Keep working:** Fable continues its own serial task. Don't poll; helpers notify on completion.
5. **Verify each report:**
   - `git -C <worktree> log --oneline <base>..HEAD` must be **empty** (no commits)
   - `git -C <worktree> status --porcelain` must show only owned paths
   - read the diff against the task card's done criteria
6. **Integrate:** `git -C <worktree> diff --binary <base> > .agent-drafts/<task-id>.patch`, then `git apply` it in the main checkout. Add any requested dependencies yourself. Run `pnpm lint && pnpm typecheck && pnpm test`.
7. **Commit:** Fable commits as `M?-T??: <what>`, with the body note `Drafted by pos-worker (card <task-id>), reviewed and integrated by lead`.
8. **Reject or iterate:** send specific feedback to the **same** agent via SendMessage, so it resumes with context rather than starting over. After 3 failed rounds on the same problem, take the task back.
9. **Record:** note the delegation and its outcome in the PROGRESS session log. Track accepted vs rejected cards. Many rejections mean the cards are too vague, so fix the cards before spawning more.

Merge integrations **one at a time**, with a full test run between each.

## 6. Parallel map by milestone

Legend: **L** = lead (Fable) does it · **W** = `pos-worker` · **R** = `pos-reviewer` · **S** = `pos-researcher`. "After X" = start only once X is committed.

### M0 — Discovery (runs alongside M1)
| Task | Who | Owned paths | Notes |
|---|---|---|---|
| M0-T01 owner questionnaire, M0-T02 workflows template, M0-T03 menu spec + CSV template | **W** (one card) | `docs/discovery/`, `docs/specifications/MENU_PRICING_SPEC.md`, `docs/discovery/menu_template.csv` | Plain language; built from OPEN_QUESTIONS |
| Star TSP100 command research (model-specific once Q-08 is answered) | **S** | `.agent-drafts/M0-T05/` | Output: command table per emulation + sources |
| SelbySoft SP1 export formats | **S** | `.agent-drafts/M0-T06/` | What can be exported and how |
| California compliance brief for the accountant (tips, driver mileage, fee display, sales tax on delivery) | **S** | `.agent-drafts/compliance/` | Facts with sources, no legal advice |
| M0-T04 menu CSV importer | **W** after M2-T01 | `packages/database/seed/menu-import/**` | Needs the menu schema frozen |
| M0-T05/06/07 | **L** + owner | — | Needs the owner and the hardware |

### M1 — Platform (mostly serial)
| Task | Who | Owned paths | Notes |
|---|---|---|---|
| T01–T05, T08–T11 | **L** | — | Foundation and shared config |
| T06 money utils | **W** after T03 | `packages/domain/src/money/**` + tests | Property tests required |
| T07 clock/ID injection + fakes | **W** after T03 | `packages/testing/src/{clock,ids}/**`, `packages/domain/src/ports/**` | |
| T12 CI pipeline, T13 secret scanning | **W** after T03 | `.github/workflows/**` or `scripts/ci/**`, `scripts/hooks/**` | Fable wires the hooks into config |
| T14 backup/restore PoC, T15 dev-setup runbook | **W** after T04 | `scripts/backup/**`, `docs/runbooks/dev-setup.md` | |
| Review of M1 boundaries and config | **R** | read-only | Before closing M1 |

### M2 — Pricing (biggest parallel win: fixtures)
| Task | Who | Owned paths | Notes |
|---|---|---|---|
| T01 schema, T03 engine core, T04–T11 rule stages | **L** | `packages/pricing/src/engine/**` | Coupled order of operations; stays with the lead |
| T02 placeholder menu fixture | **W** after T01 | `packages/database/seed/placeholder-menu/**` | |
| T13 golden fixtures, split into 4–5 cards: portions & actions · specialties & substitutions · half-and-half · combos & coupons · time rules, fees & tax | **W ×4–5** after T03 + T12 | `tests/pricing/fixtures/<area>/**` | **Workers compute expected values by hand from BLUEPRINT §9, never by running the engine.** That makes the fixtures an independent check. Disagreements go to Fable, who settles them from the spec. |
| T14 property-based tests | **W** after T11 | `packages/pricing/test/property/**` | |
| T16 admin menu editor UI | **W** after T15 contracts | `apps/admin/src/menu/**` | Uses generated API client |
| Pricing engine review vs §9 | **R** | read-only | Before closing M2; give it §9 and the code |

### M3 — Order slice
| Task | Who | Owned paths | Notes |
|---|---|---|---|
| T01–T04, T11–T13 | **L** | API, event store, lifecycle, numbering, sync, outbox | |
| T05 `packages/ui` touch kit | **W** (can start after M1) | `packages/ui/**` | 56 px targets, gallery page |
| T08 pizza builder | **W** after T05 + T07 shell | `apps/pos/src/features/pizza-builder/**` | Totals from `/quote` only |
| T09 combo builder | **W** after T07 | `apps/pos/src/features/combo-builder/**` | |
| T14 open orders board, T15 shortcuts | **W** after T07 | `apps/pos/src/features/{orders-board,shortcuts}/**` | |
| T06 shell, T07 main screen, T10 review | **L** | `apps/pos/src/app/**` | Integration points |

### M4 — Kitchen
| Task | Who | Owned paths | Notes |
|---|---|---|---|
| T01 schema, T02 ticket document model, T04 spooler core, T05 real printers, T06 routing | **L** | | T02 must be frozen before encoders start |
| T03 encoders: one card per profile (`escpos`, `star-line/starprnt`, `star-graphic` raster) | **W ×3** after T02 | `packages/printing/src/encoders/<profile>/**` | Byte snapshot tests; FakePrinter |
| T07 receipt template | **W** after T02 | `packages/printing/src/templates/receipt/**` | |
| T08 print manager UI | **W** after T04 API | `apps/admin/src/printing/**` | |
| T09 KDS app | **W** after T01 contracts | `apps/kds/**` | |

### M5 — CRM & delivery
| Task | Who | Owned paths | Notes |
|---|---|---|---|
| T01 schema, T05 zones in engine, T07 driver shifts, T10 settlement | **L** | | Money and schema |
| T02 lookup UI, T04 repeat-order UI | **W** | `apps/pos/src/features/customers/**` | |
| T03 geocoding adapter, T06 caller-ID adapter | **W ×2** | `packages/integrations/src/{geocoding,caller-id}/**` | Behind interfaces Fable defines |
| T08 dispatch board, T09 driver app | **W ×2** after contracts | `apps/pos/src/features/dispatch/**`, `apps/driver/**` | |
| T11 SP1 import (dry-run only) | **W** | `packages/database/seed/sp1-import/**` | Never runs on real data (H-DATA) |
| T12 delivery simulation tests | **W** | `tests/reliability/delivery/**` | |

### M6 — Payments (mostly serial; H-PAY)
| Task | Who | Owned paths | Notes |
|---|---|---|---|
| T01–T04, T07–T09, T11–T13 | **L** | `packages/payments/**`, ledger | Coupled and gated |
| T05 payment UI (against FakeProvider), T06 cash screen | **W** | `apps/pos/src/features/payment/**` | No Stripe SDK in UI |
| T10 manager console UI | **W** | `apps/admin/src/manager/**` | |
| Z-report and payout-report renderers (given ledger queries Fable writes) | **W** | `apps/admin/src/reports/**` | |
| **Security review of every payment diff** | **R** (required) | read-only | Second pair of eyes before H-PAY |

### M7 — AI phone ordering
| Task | Who | Owned paths | Notes |
|---|---|---|---|
| T01, T03–T06, T08 | **L** | APIs, review state | |
| T02 alias table + admin UI | **W** | `apps/admin/src/aliases/**`, seed | |
| T10 test-call scenarios: 100+, split into 4–5 cards by category (simple · halves/specialty · coupons/combos · mid-call changes · ambiguous/out-of-zone/closed) | **W ×4–5** | `tests/ai-orders/scenarios/<category>/**` | Expected tickets written from the spec |
| T11 transcript redaction + discrepancy dashboard | **W** | `packages/integrations/src/ai/redaction/**`, `apps/admin/src/ai-review/**` | |
| T09 agent adapter in the **phone-agent repo** | Separate session in that repo, not a helper here | — | Different repository |

### M8 — Online ordering
L: T01, T02 (sync and auto-pause), T05 (payments). W: T03 storefront UI, T04 accounts UI, T06–T08 (each its own folder under `apps/ordering/`).

### M9 — Inventory & reporting
L: T01–T03 (units, recipes, usage, transactional). W: T04 counts UI, T05 variance reports, T06 ProfitPlus connector, T07 reports, T09 labor report, T10 accounting export (each in its own `packages/integrations/` or `apps/admin/` subfolder). S: payroll/time-clock rule research for California.

### M10 — Hardening
L: T03 installer, T04 backups, T10 go-live checklist. W: T05 fault-injection scripts (one card per scenario group), T06 load-test scripts, T09 runbook drafts. **R:** T01 threat model review, T02 security review, both with fresh eyes.

### M11–M12
Mostly **L** + owner (live operations). W: training material drafts (`docs/training/**`). R: cutover plan review.

### Always available (any milestone)
- **R — fresh-eyes diff review** for any diff over ~400 lines or touching money, auth or sync.
- **R — drift audit:** blueprint vs code vs skills, reported as a list of mismatches. Run it at each milestone close.
- **R — test-gap audit:** acceptance criteria with no test proving them.
- **S — library and API check** before adopting a new dependency (maintenance, license, security history).

## 6a. Field notes (from real sessions)
- **Agent registration:** the `pos-*` agent types in `.claude/agents/` are only registered when Claude Code is **started inside** `C:\Dev\cassidys-pos`. If a session was started elsewhere, spawn `general-purpose` and paste the agent file's standing instructions at the top of the task card. Behaviour is identical. Codex loads `.codex/agents/` from the repo root down, so in Codex the agents (`pos_worker`, `pos_reviewer`, `pos_researcher`) are there whenever the session is inside the repo.
- **Worktrees start from the last commit.** Commit any dependency or contract a worker needs *before* spawning it; the worker runs `pnpm install --frozen-lockfile` in its worktree.
- **Stage by path when integrating.** A stray `git add -A` while a worker's files are copied in will fold them into the wrong commit. Integrate one card at a time: copy → wire exports → `pnpm check` → `git add <paths>` → commit → `git worktree remove --force <path>` and delete its branch.
- **Workers can't wire exports** in `src/index.ts` of shared packages (lead-owned). Expect their package-level checks to fail on that alone; verify after wiring.
- **Hand-computed expected values worked** for the money utils and will be the rule for pricing fixtures: the worker derives numbers from the spec, not from running the code.
- **App-made helper worktrees (wave 20, 2026-11-25).** A session hook refuses a helper's writes anywhere but the worktree the app made for it (`isolation: worktree`), so `wave.mjs new` worktrees cannot be used from an app session. The app **deletes that worktree when one of the helper's turns ends with nothing changed in it**: never tell a helper to "stop and report" before it has changed something, and a helper that investigates first writes its report to a file at its worktree root before it pauses. The worktree is cut from **`main`'s tip, not from the lead's commit**: name that commit in the card, and merge or push first if the lead's branch is ahead in a way the helper needs.
- **Investigate and fix in one helper.** Phase 1 ends with a report; the lead answers with decisions through SendMessage; phase 2 runs with the helper's context intact. Nothing is read twice, and the lead decides money, price and order-state questions before any code exists. The final design goes in the plan file, not in the message.
- **A verifier finds what unit tests cannot.** In wave 20 the screen check found a sheet that never loaded on a development build (React's strict mode) and a row 5 px too wide; both passed every test. New sheets get one strict-mode render test.

## 6b. Lead inner loop (token hygiene)
- **Quality and functionality first.** Reduce repeated work, never required tests, browser verification, self-review or human gates. Investigate recurring failures; do not rerun until green or weaken assertions.
- Read orientation once, then the task's contracts, relevant blueprint sections and owning package. Locate files with scoped `rg --files`, locate passages with `rg -n`, and read bounded sections. Widen only when focused searches miss or dependencies require it. A folder inventory is not a reason to read every file or old session entry.
- `node scripts/dev/check-pkg.mjs <pkg…>` for the packages you touched (formats, then typecheck/lint/test, compact output, logs in `logs/`).
- `node scripts/ship.mjs --message <file> [--paths …]` to gate and commit; it refuses on red. Write the commit message to a scratch file first.
- Format changed code and resolve scoped failures before the full ship gate. Repeat a passing check only for new changes or unresolved concerns. Read saved logs around failures; keep full output on disk and report counts, failed assertions and next investigation.
- Inspect `scripts/` and package helpers before generating tools. When a routine repeats three times, promote it to a tested, documented script with parameters. Keep one-off diagnostics and fixture IDs in ignored scratch/log files; never commit transient tokens or temporary debug logging. Reuse committed tools in later sessions.
- Edit scripts go in the scratchpad as `.mjs` files and are run with `node <path>`; never inline JavaScript with backticks in a shell command.
- Prettier runs on save paths after every write; exact-string edits must target formatted text, or use formatting-tolerant regex replacements.
- Fixture workers compute by hand and report engine disagreements; three of four cards found something real (one engine bug, one data bug, several spec ambiguities). Keep that rule.
- Keep PROGRESS checkpoints compact and current: committed hashes, uncommitted paths, latest evidence, next action and blockers. Correct stale HANDOFF next steps instead of creating a second tracker. Preserve enough evidence to resume without repeating completed research.
- For long historical trackers, search headings first (for example `rg -n '^### ' docs/PROGRESS.md`), then read only the needed entry. Use `rg -l` when only filenames are needed, and `-m`/`--max-columns` on broad discovery searches. If output truncates, narrow the query; do not increase the budget by default. Avoid speculative file paths: one scoped `rg --files` is cheaper than several failed reads.
- Finish scoped checks and incorporate reviewer findings before the final full gate. While review runs, prepare documentation or inspect the diff; do not start the expensive gate early unless that overlap resolves a specific risk. New code after a green gate requires renewed validation; never reuse stale evidence.
- **lean (the user-level skill, optional; if it is missing, use `rg` and bounded reads).** It
  does not replace this project's tested tools. Where they overlap, use the project tool:
  - `lean section FILE ["Heading"]`: headings with token sizes, then one section. Use it for
    BLUEPRINT, OPEN_QUESTIONS, PROGRESS and `docs/specifications/`. `rg -n` stays the tool for
    exact patterns.
  - `lean run -- <cmd>`: only for long commands the project tools don't wrap (one E2E or
    reliability suite, a migration dry run). For package checks use `check-pkg`; for the gate
    and commit use `ship.mjs`.
  - `lean audit` overlaps `scripts/dev/token-audit.mjs`: use token-audit for the wave numbers
    in §6e rule 8.
  - `lean local` overlaps `scripts/dev/ollama-draft.mjs`: use ollama-draft, under the tier-1 rules in §6e.
  - `lean checkpoint`/`resume` keep notes on this machine only. PROGRESS stays the one tracker;
    a lean checkpoint never replaces the PROGRESS entry.
- Review authorization at task selection. A cash-work approval is not automatically provider activation approval. Prepare a bounded reviewable result before a new gate, but do not build a large gated branch or repeatedly ask about already-approved work.

- **Standing lessons (efficiency reviews 1–13, docs/runbooks/efficiency-review-*.md).** Read
  these instead of the reviews:
  - Any edit containing a backslash escape, a backtick, `$` or a regex goes through the Edit
    tool (or a file written with Write), never through a shell, `node -e` or a Python string.
    `ship` now refuses control characters, the usual symptom.
  - Before `ship`: `check-pkg` on every package with uncommitted changes, chained with `&&`.
  - After a formatter rewrote a file, read it again before rewriting it whole.
  - Read a helper's signature before reusing it in a new test.
  - Tests that move the clock past a scheduled fire run with `outbox: { enabled: false }`.
  - Plant bugs where the behaviour is enforced; a survivor means a stronger test first.
  - Independent read-only review for money, privacy, security, order state and
    restore/operations scripts; it finds real gaps every time.
  - A file another process reads is written to a temporary name and renamed when complete;
    an in-flight record always has a short expiry.
  - Start helper processes with `node` directly, never through a shell, so they always stop.
  - While package installs are offline, prefer designs that need no new dependency.
- **Efficiency reviews** (owner, 2026-11-09): no longer on a fixed count of tasks. Write one
  at a milestone close, or when a new kind of waste appears; a lesson that repeats goes into
  the list above or into a tool, not only into a review.

## 6c. Parallel map for what is left (lead handover review, 2026-11-10)

After the scope review (BLUEPRINT §17) the path to go-live is short and mostly payment
code, so it stays mostly serial. Quality and function come first: a helper is used where
its result is independent and cheap to check, never to save tokens on money code.

| Work | Who | Why |
|---|---|---|
| M6-T10b stuck-payment tools, M6-T07 split payments, later T08 tips, T06/T11 counter cash and drawers | **L**, test first | Contracts, migrations, ledger and Stripe in one change; the sandbox reader and the dev hub are exclusive |
| Review of every payment, auth or order-state diff | **R**, strong model, a fresh reviewer per task with a one-page brief (files, spec, the questions) | Found blockers on every money slice so far (M6-T09: kitchen routing on refund revisions, a second refund after a lost reply). Its report is input: the lead reproduces each finding with a failing test and decides (owner rule, 2026-11-09) |
| Reading in bulk: digests of specs, session log, audits; drift audits (document against code); test-gap audits | **Readers** (read-only, mid-size model), in parallel, each told what to report and a word limit | Three readers digested the whole docs folder (1.1 MB) in under three minutes each while the lead read the governing documents itself. The lead confirms any claim in the code before acting on it |
| Fixing stale statements in `docs/specifications/**` and `docs/audits/**` (not BLUEPRINT, PROGRESS, OPEN_QUESTIONS, ADRs) | **W** (mid-size model) in a worktree the lead creates, one card per folder | File-scoped, checkable (every change cites the code or test that proves it), independent of the payment work |
| M6-T12 daily close: the report renderer and CSV once the lead has written the ledger queries and the contract | **W** after the contract is committed | File-scoped under `apps/admin/src/**`; checked against hand-computed totals |
| M11 training material beyond the quick cards | **W**, then the lead checks every button name against the screens | Wording from established behaviour |
| Local Ollama model (`scripts/dev/ollama-draft.mjs`) | Optional: test-gap ideas for small non-money modules, first drafts of operator wording | Two measured trials: about half its suggestions were usable and checking took as long as doing the work. Owner rule: never for security or payments, which is most of what is left. It costs no tokens only if its answer is cheap to check |

Standing habits confirmed by this handover (they cost real time when skipped):
- Plant bugs with `node scripts/dev/mutate.mjs --batch <list.json>` (it restores files and tells
  "killed" from "did not run"); do not write a one-off script for it.
- Apply a new migration to the dev database only after the review, just before shipping. If
  an unshipped migration was applied early and then changed, bring the dev database in line
  from a freshly migrated test database and compare function and constraint definitions.
- Before coding a payment screen, list what staff could do wrong in each failure state (lost
  reply, hub away, refusal, reopen, second terminal) and write those tests first. The M6-T09
  review found the lost-reply case because it was not on such a list.
- When an event type is added, search for every place that lists its siblings (reducers,
  routing exemptions, reports, triggers): the refund event was missing from the kitchen
  routing exemption that captures already had.

## 6d. Parallel waves for the restored scope (2026-11-10, owner request)

The owner asked whether many parallel Opus agents would finish the POS faster. Measured
against this project: one PC, a full check of about ten minutes that cannot overlap itself,
one PostgreSQL server, one lead who by the owner's rule decides every money and security
change personally, and features that mostly share contracts, the order model and the
ledger. Hundreds of agents would queue behind the merge and the review; the speed-up is
capped by what stays serial. What does pay: **whole features that touch no money movement
and no order state, each given to one Opus worker**, while the lead keeps the coupled line.

Rules for a wave (they replace §2's "lead only" for the files named here, nothing else):
- At most 4 workers and 2 read-only reviewers at once. The lead keeps building its own line.
- A worker gets a whole feature: its own new contract file, its own new migration with a
  **number the lead reserved on the card**, its own routes, screen and tests. In shared
  files it adds one line at the end (`docs/delegation/WORKER_BRIEF.md`).
- Worktrees live in `C:\Dev\cassidys-wt\<id>`, made by the lead from the last shipped commit
  with `pnpm install --offline`. Each worker sets `TEST_DATABASE_SUFFIX=<id>`, so test
  databases never collide. Workers run `check-pkg` on their packages only, never the full
  check, never a dev server or a browser.
- Never in a wave: tenders, refunds, the ledger, the register, card code, sign-in and
  permissions, order state, the online ordering path, pricing. Reading them is fine.
- Coming back: the lead reads the report, then the whole diff; reproduces anything about
  privacy, permissions or money with its own failing test; applies the diff to main
  (`git diff --binary` plus untracked files, `git apply --3way`); runs the feature in the
  browser; plants bugs; ships through the full check. **One merge between full checks.**
  A result that is not good enough goes back to the same worker with the findings
  (SendMessage), not to a new one.
- **Seams first (from wave 2):** before making the worktrees the lead commits empty stub files for each worker (contract, domain, store, routes, tab) already exported, registered and mounted. Workers fill them and never edit index files, `app.ts` or the admin `App.tsx`; wave 1's six-file append conflicts did not come back.
- **One PostgreSQL for everyone has limits:** each worktree's suffix multiplies the test databases. The container needs `shm_size: 1gb` (set in `infra/local/docker-compose.yml`), and when a wave is merged the lead drops its databases (names ending in `_w<n>`) and removes its worktrees. A worker that sees `could not resize shared memory segment` stops and reports; it does not retry.
- Cards are in `docs/delegation/cards/`; a finished card is deleted in the commit that ships
  its result. Outcomes (accepted first time, after feedback, rejected) go in the session log.

## 6e. Token budget and model tiers (audit of 2026-11-11, owner request)

Measured with `node scripts/dev/token-audit.mjs <session.jsonl> <session>/subagents` over
the session that ran waves 1 to 4 (weights: a cached re-read 0.1, a cache write 2, output 5,
in input-token equivalents):

| Where | Effective tokens | Share |
|---|---|---|
| Lead session (the most expensive model): 1,056 requests | 71.6 M | 65% |
| of which re-reading its own context on every request | 54.8 M | 50% |
| 25 helper agents, all on Opus | 38.8 M | 35% |

What it showed:
- **The lead was the cost, not the workers.** Its context averaged 523 k tokens and peaked
  at 966 k; every one of its 1,056 requests re-read all of it. A check that printed five
  lines still cost half a million tokens of re-reading.
- **The browser filled the lead's context:** 67% of everything tool calls returned to the
  lead (about 870 k tokens) was browser output, re-read on every later request.
- **777 shell calls and 179 file writes by the lead**: many small steps, each at full
  context price. Merging a worker took about ten calls.
- **Every helper ran on Opus**, including two document rewrites (2.0 M and 2.5 M) and
  read-only reviews. A worker made 60 to 130 requests with a context of 150 k to 390 k.

Rules from now on (quality and speed first; these cut cost without touching either):

1. **A fresh lead session per wave.** The hand-off is `docs/PROGRESS.md` (RESUME bullet and
   the last session entry). The lead's context stays under about 200 k; when it passes that,
   finish the merge in hand, write the note, and continue in a new session. This alone is
   worth more than every other rule together.
2. **The lead does not drive the browser.** A verifier agent on a small model clicks through
   the screen and answers in at most ten lines (what it did, what it saw, pass or fail, one
   screenshot path only on a failure). The lead looks itself only when the verifier fails or
   for a final look at something customer-facing.
3. **One command per step:** `scripts/dev/wave.mjs new|take|clean`, `check-pkg`,
   `mutate.mjs --batch`, `ship.mjs`. Anything the lead does by hand three times becomes a
   script. Patch scripts go through the Write tool once, not through trial and error.
4. **Short hand-backs.** A worker's final message is at most 300 words plus the list of
   files; evidence tables and long reasoning stay in the worktree
   (`.agent-drafts/<id>/NOTES.md`) for the lead to open only if needed.
5. **Workers read and test narrowly:** search before reading whole files, run one test file
   while working (`pnpm --filter <pkg> exec vitest run <file>`), and the full `check-pkg`
   for their packages once at the end.
6. **The right model for the job** (the card's header names the tier; when in doubt, one
   tier up; anything a lower tier produced that touches a tier-4 concern is redone, not
   patched):

| Tier | Who | Use for | Never for |
|---|---|---|---|
| 0 | Scripts, no AI | checks, planted bugs, merges, cleanup, the token audit, the nightly full check | |
| 1 | Local Ollama (`scripts/dev/ollama-draft.mjs`, free) | a first list of missing test cases for one small module; first wording for staff-facing text; a second read of a short diff. Its answer goes to a file and a tier-2 agent keeps what is right | code that ships; anything in the "never" column below |
| 2 | Haiku | finding things (where is X used), digests of long documents, checking button names in a document against the code, mechanical edits with a rule that a test or grep can check, clicking through a screen as the verifier | design decisions; new logic |
| 3 | Sonnet | documents and runbooks; a screen that follows a neighbouring screen; tests for non-critical modules; read-only drift audits; a route that copies a neighbouring route with no money or personal data | the "never" column below |
| 4 | Opus | money and reports on money; personal data and privacy; sign-in, PINs and permissions; order state; anything concurrent or idempotent; migrations with constraints or triggers; the online ordering path; independent reviews of all of these | |
| Lead | strongest model, short sessions | design, task cards, reading tier-4 diffs, the merge decision, the owner | long mechanical work |

   The "never for a lower tier" list, in one place: payments, tenders, refunds, the ledger,
   daily close, settlement, tips; customer data, erasure, retention, redaction; auth, PINs,
   permissions; order state and the online path; pricing. (Owner rule, 2026-11-09: for
   security and payments the lead decides on its own assessment, whoever wrote the report.)
7. **Other vendors.** Grok and Gemini cannot be started as agents from this app, and neither
   has a command-line tool on this PC. Using one means the owner creating an account and a
   key and installing its tool (the lead does not create accounts or enter keys), and the
   shop's code going to another vendor. The saving over tiers 2 and 3 would be small. What
   already works and has its own quota is **Codex as co-lead**: when Claude usage runs low, a
   whole wave goes to Codex with the same cards and `wave.mjs`. If the owner later installs a
   Gemini or Grok tool, it joins tier 1 behind the same kind of wrapper as Ollama: bounded
   drafting, output to a file, checked before use.
8. **Measure each wave** with the audit script and put three numbers in the session log:
   lead effective tokens, helper effective tokens, the lead's largest context.

## 7. Running helpers on one Windows machine

The owner also authorized evaluating installed local Ollama/gpt-oss for bounded
drafting (2026-11-08). Use [the local helper runbook](runbooks/local-model-helper.md)
and `scripts/dev/ollama-draft.mjs`: exact tracked source ranges, no model tools,
ignored drafts, measured results and lead review. All serial ownership and human
gates above still apply. It is useful only when review costs less than doing the
work directly; it does not replace independent high-risk review or required tests.
- Each worktree has its own `node_modules`. Expect the first `pnpm install` in a worktree to take a few minutes. pnpm's shared store keeps disk use low.
- Cap concurrent workers at 3 when they run builds or browsers (Playwright). Use 4–5 only for fixture or scenario authoring, which is light.
- Use testcontainers or per-task database names. Never point a worker at the shared dev database.
- Workers run only scoped tests. Fable runs the full suite after each integration, one integration at a time.

## 8. Task card template

```
TASK CARD <task-id>  (e.g. M2-T13-halves)
Tier: 2 Haiku | 3 Sonnet | 4 Opus  (§6e; say in one line why this tier)
Agent: pos-worker | pos-reviewer | pos-researcher      Model: <override or default>
Base commit: <sha>                                       Isolation: worktree | none

Objective (one paragraph): <what and why, in plain terms>

Read first:
- docs/BLUEPRINT.md §<n> (<section name>)
- .claude/skills/<skill>/SKILL.md
- <specific files>

You own (may create/edit): <paths>
Read-only context: <paths>
Do not touch: everything else, especially packages/contracts, migrations,
package.json, pnpm-lock.yaml, docs/PROGRESS.md, docs/BLUEPRINT.md

Inputs / frozen contracts: <schema names + file paths>

Done when:
- <criterion 1, testable>
- <criterion 2>
- `pnpm --filter <pkg> test` passes (or: fixture runner reports N fixtures valid)

Constraints:
- Do not commit, push, merge, rebase or create branches. Leave changes uncommitted.
- Do not add dependencies; list any you need in your report.
- After 3 failed attempts at the same problem, stop and report what you tried.

Report back (final message):
1. Summary (3–5 lines)
2. Files created/changed (paths)
3. Tests run and results (counts; failures as file:line + one line)
4. Dependencies needed (name, version, why), if any
5. Deviations from this card and why
6. Open questions / spec ambiguities found (quote the spec line)
7. Confidence (high/medium/low) and what Fable should double-check
```

## 9. Metrics to keep in PROGRESS (per milestone)
Cards issued · accepted first time · accepted after feedback · rejected · test failures caused by integrations · roughly how much time helpers saved vs. the lead's review time. If acceptance drops below about 70%, tighten the cards or delegate less.
