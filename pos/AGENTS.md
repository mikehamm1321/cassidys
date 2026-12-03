# Cassidy's Pizza POS

(This file is the source for Codex and Claude Code; `CLAUDE.md` points to it. It merges the former CLAUDE.md and AGENTS.md.)

Custom, local-first point-of-sale system for Cassidy's Pizza, replacing SelbySoft SP1.

## Start every session here
1. Read the `## Current state` and `## Milestone status` sections of `docs/PROGRESS.md` (its first ~35 lines, about 3k tokens; the whole file is about 35k): current milestone, current task, last session's notes. Then `docs/OWNER_TODO.md` and `docs/FABLE_PROMPT.md`. `docs/HANDOFF.md` is out of date since 2026-11-11; open it only for its working method. Open a task or session-log entry only when the current state names it (`rg -n '^### ' docs/PROGRESS.md` lists them). Entries before 2026-11-22 are in `docs/progress/ARCHIVE-2026-11.md`: open it only when a note names an older entry.
2. Read only the `docs/BLUEPRINT.md` sections the task needs (the blueprint is the anchor: scope, architecture, specs, milestones M0–M12, task IDs).
3. Load the relevant project skill(s) below.
4. Work the build loop (BLUEPRINT §16): orient → plan → test first → implement → verify → self-review → document → commit → update PROGRESS.
5. Use `docs/DELEGATION_PLAYBOOK.md` §6b for scoped reading/checks, reusable tools and compact checkpoints; correctness and functionality take priority over efficiency.
   For new owner answers, use the `git diff` in `docs/FABLE_PROMPT.md` step 2 rather than reading all of OPEN_QUESTIONS. If the user-level `lean` skill is installed, open BLUEPRINT, OPEN_QUESTIONS and the specs with `lean section` (§6b says which project tool wins where they overlap).

## Key files
- `docs/BLUEPRINT.md`: what to build, why, and in what order (task IDs like `M2-T07`)
- `docs/PROGRESS.md`: task checklist and session log (**update every session**)
- `docs/OPEN_QUESTIONS.md`: owner decisions (`Q-xx`). Unknown? Log it, use the configurable default, move on.
- `docs/decisions/`: ADRs. A decision that changes architecture or a principle needs one.
- `docs/DELEGATION_PLAYBOOK.md`: parallel helper agents (`.claude/agents/`; for Codex, `pos_worker`, `pos_reviewer`, `pos_researcher` in `.codex/agents/`). Helpers draft work and report back; only the lead commits.
- `docs/FABLE_PROMPT.md`: the session prompt.

## Non-negotiables (full list: BLUEPRINT §4 and §16.4)
- Integer cents only. One pricing engine (`packages/pricing`); clients never compute authoritative totals.
- No card data in our software. In the shop, cards are charged on the shop's own Echelon terminals and the POS only records Cash or Credit (ADR-0014); online, cards go through the processor's hosted page or fields only. Payment keys live only on the server that needs them, never in a client.
- Hub (PostgreSQL) is authoritative; internet loss must not stop ordering, printing or the kitchen.
- Separate fulfillment and payment state machines, enforced server-side.
- Printing, syncing and webhooks go through durable, idempotent queues.
- No task is done without tests. Never weaken a failing test to pass.
- Stop at human gates (BLUEPRINT §16.3): payments (H-PAY), destructive data (H-DATA), real pricing policy (H-MONEY-POLICY), the live shop (H-PROD), spending (H-SPEND), scope (H-SCOPE). Milestone close (H-MILESTONE) is a self-review: the owner opted out of sign-offs on 2026-11-07.

## Project skills (`.claude/skills/`; Codex entry points in `.agents/skills/`)
- `pizza-pos-domain`: menu, modifiers, half toppings, order/payment states, pricing, tax, staff, end of day
- `pci-terminal-isolation`: card data stays off our systems; the Stripe Terminal flow it describes is switched off at the shop (ADR-0014), its money-math and refund rules still apply
- `stripe-best-practices`: Stripe's official skill (github.com/stripe/ai), unmodified
- `local-first-pos`: hub architecture, offline behavior, sync, IDs, conflicts
- `escpos-printer`: ticket layout and printer profiles (ESC/POS and Star), print queue, cash drawer
- `pos-testing`: test-first rules, fakes, required scenarios, Friday-rush release gate

## Supplemental skills
- `cassidys-grill`: explicitly requested owner-decision interview; no routine signoffs.
- `cassidys-to-tickets`: explicitly requested subtask breakdown within Mx-Txx/PROGRESS.
- `cassidys-ui-review`: touch/keyboard/state review for operational POS, KDS and admin screens.

For these three supplemental skills, canonical bodies and provenance live in `.agents/skills/`; `.claude/skills/` contains
thin entry points to those same files. (The six project skills above are the other way round: bodies in
`.claude/skills/`, Codex entry points in `.agents/skills/`.) Domain skills, ADRs, blueprint and the user's
instructions remain authoritative. No upstream engine, hook or alternate tracker
is installed. These additions do not change human gates or milestone self-review. Supplemental skills add narrow
planning/UI workflows; they do not replace project policy, the test-first loop, PROGRESS, lead-only integration or
`scripts/ship.mjs`. Follow the current user's scope and recorded stopping point.

## Decisions so far
Echelon stays: in-person cards on the shop's standalone terminals, the POS records Cash or Credit, online orders pay through Echelon (ADR-0014, 2026-11-10; the Stripe Terminal integration is built and switched off) · online ordering (M8) before go-live · PostgreSQL on a Windows mini-PC hub · TypeScript monorepo (pnpm, Fastify, React PWA) · printer profile abstraction (the shop's printers are POSBANK A11 Prime: `escpos` over the network, bench-tested 2026-11-23; Star models to follow) · cloud provider TBD (ADR-0008, before M7).
