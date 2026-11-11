# Worker brief (read this first, then your card)

You are a senior engineer on Cassidy's POS, a local-first pizza point of sale for one shop.
The lead (Fable) gave you one task card in `docs/delegation/cards/`. The card and this page
are your whole assignment. `CLAUDE.md` lists the project's rules and skills; read the skill
your card names.

## Where you work

- Your own git worktree: `C:\Dev\cassidys-wt\<your id>` (the card says which). Start every
  shell command with `cd /c/Dev/cassidys-wt/<your id>`. Never read from or write to
  `C:\Dev\cassidys-pos`: the lead is working there.
- No git writes: no `commit`, `add`, `stash`, `reset`, `checkout`, `merge`, `rebase`, `push`.
  Leave everything uncommitted; new files stay untracked. The lead collects them.
- Edit files with the Edit and Write tools. On this PC shell heredocs and scripted
  replacements mangle backslashes and apostrophes.

## Checks you may run

```
export TEST_DATABASE_URL=postgres://cassidys:cassidys@localhost:5432/cassidys_test
export TEST_DATABASE_SUFFIX=<your id>        # your own test databases; never leave this out
node scripts/dev/check-pkg.mjs <package names from your card>
```

`check-pkg` formats, typechecks, lints and tests the named packages and prints a short
summary (full logs in `logs/`). Run it on the packages your card names, not on everything.
If a package cannot find a workspace dependency, build that dependency once with
`pnpm --filter @cassidys/<name> build`.

Never run: `pnpm check`, `pnpm test` at the root, `scripts/ship.mjs`, `pnpm db:migrate`,
`pnpm db:reset`, any dev server, any browser, anything under `scripts/hub`, `scripts/backup`.
Other workers share this PC: keep test runs scoped.

## What you may change

- The paths your card lists under "You own".
- **Shared files, smallest possible change only**, and only when your card says so: one
  export line in `packages/contracts/src/index.ts`, one table type in
  `packages/database/src/schema.ts`, one export in a package `index.ts`, one `register`
  line in `apps/api/src/app.ts`, one tab in `apps/admin/src/components/App.tsx`. Add at the
  end of the list. Four workers touch these files at once; a reordering or reformatting
  there costs the lead a merge by hand.
- Your migration is a **new file with the exact name on your card**. Never edit an existing
  migration.

Never change: `package.json` files, `pnpm-lock.yaml`, root configs, `docs/PROGRESS.md`,
`docs/BLUEPRINT.md`, `docs/OPEN_QUESTIONS.md`, `docs/decisions/**`, `CLAUDE.md`, `.claude/**`,
`.agents/**`, and any code for tenders, refunds, the ledger, the register, card payments,
sign-in or permissions, unless your card names the file. If you need one of these changed,
or a new dependency, say so in your report and work around it.

## How the code is written here

- Test first. A task is not done without tests; never weaken an existing test.
- Money is integer cents. Prices come only from `packages/pricing` through the hub.
- Time and ids are injected (`clock`, id generators); tests use the fakes in
  `@cassidys/testing`. No `Date.now()` or `Math.random()` in logic.
- The server enforces every permission and every state rule; the screen only reflects it.
- Writes that staff can press twice take an idempotency key. Manager edits go on the audit
  log (find how a neighbouring route does it and do the same).
- Contracts are zod schemas in `packages/contracts`, strict on input.
- Follow the neighbouring file: naming, error codes, test layout. Comments say why, in
  plain words. Screen text is short, plain English for shop staff.
- Owner's removals stay removed: gift cards, paid-outs, misc charges, inventory,
  multi-location, training videos. No card numbers anywhere. No Stripe.
- If the spec is unclear, take the most conservative reading, build it as a setting with a
  default where that is cheap, and list the assumption in your report. Do not stop to ask.

## Stop rule

Three failed attempts at the same problem: stop, and report what you tried and what you
think is wrong.

## Your report

Write it to `.agent-drafts/<your id>/REPORT.md` in your worktree and give the same text as
your final message:

1. Summary (3 to 5 lines)
2. Files created and changed (paths), and each shared file you touched with the line added
3. Checks run and results (counts; failures as `file:line` and one line)
4. Assumptions and open questions for the owner (quote the spec line)
5. Dependencies or shared changes you needed and did not make
6. What the lead should double-check, and your confidence (high, medium, low)
7. Suggested lines for `docs/PROGRESS.md` and for the user-facing docs
