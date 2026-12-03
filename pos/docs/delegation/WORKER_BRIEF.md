# Worker brief (read this first, then your card)

You are a senior engineer on Cassidy's POS, a local-first pizza point of sale for one shop.
The lead (Fable) gave you one task card in `docs/delegation/cards/`. The card and this page
are your whole assignment. `AGENTS.md` lists the project's rules and skills; read the skill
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

Work narrowly, it is faster and cheaper: search (`Grep`) before reading a whole file, read the
part you need, and while you work run only the test file in hand
(`pnpm --filter @cassidys/<name> exec vitest run test/<file>`). Run `check-pkg` on your
packages once at the end, and once more only after a fix.

Never run: `pnpm check`, `pnpm test` at the root, `scripts/ship.mjs`, `pnpm db:migrate`,
`pnpm db:reset`, any dev server, any browser, anything under `scripts/hub`, `scripts/backup`.
Other workers share this PC: keep test runs scoped.

## What you may change

- The paths your card lists under "You own".
- **Shared files: the lead has already placed your seams** (wave 2). Your contract, domain,
  database, route and tab files exist as empty stubs that are already exported, registered
  and mounted. Fill those files. Do not edit `packages/contracts/src/index.ts`, any package
  `index.ts`, `apps/api/src/app.ts` or `apps/admin/src/components/App.tsx`; if you need another
  export or registration, say so in your report. Only the worker whose card names
  `packages/database/src/schema.ts` may edit it.
- Your migration is a **new file with the exact name on your card**. Never edit an existing
  migration.

Never change: `package.json` files, `pnpm-lock.yaml`, root configs, `docs/PROGRESS.md`,
`docs/BLUEPRINT.md`, `docs/OPEN_QUESTIONS.md`, `docs/decisions/**`, `AGENTS.md`, `CLAUDE.md`, `.claude/**`, `.agents/**`, `.codex/**`,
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

- The commit hook scans for secrets. A deliberately fake key, token or secret in a test goes on
  one line ending with `// secret-scan: allow` and a word on why it is fake.

## Stop rule

Three failed attempts at the same problem: stop, and report what you tried and what you
think is wrong.

## Your report

Your final message, **at most 300 words** plus the list of files. The lead pays for every
word you send back many times over. Long reasoning, evidence tables and anything optional go
in `.agent-drafts/<your id>/NOTES.md` in your worktree; say in one line that it is there.

1. Summary (3 to 5 lines)
2. Files created and changed (paths), and each shared file you touched with the line added
3. Checks run and results (counts; failures as `file:line` and one line)
4. Assumptions and open questions for the owner (quote the spec line)
5. Dependencies or shared changes you needed and did not make
6. What the lead should double-check, and your confidence (high, medium, low)
7. Suggested lines for `docs/PROGRESS.md` and for the user-facing docs
