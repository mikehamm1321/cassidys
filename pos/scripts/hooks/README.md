# Git hooks

## What the pre-commit hook does

`pre-commit` (a two-line `sh` wrapper) runs `pre-commit.mjs` with the Node already on your PATH.
No packages are installed; the script uses only `git` and Node built-ins.

On every `git commit` it:

1. Lists the staged files (`git diff --cached --name-only --diff-filter=ACM`).
2. Blocks the commit if any staged path is `.env` or `.env.*` other than `.env.example`.
3. Reads the **staged** content of each remaining file (`git show :<path>`; what is in your working
   tree but not staged is not what gets committed), skipping binaries and files over 1 MB.
4. Scans each line for:
   - Stripe keys `sk_|rk_|pk_` + `live_|test_` and webhook secrets `whsec_`
   - AWS access keys `AKIA...`
   - `-----BEGIN ... PRIVATE KEY-----` blocks
   - GitHub tokens `ghp_|gho_|ghu_|ghs_|ghr_` and Slack tokens `xox?-`
   - Cassidy's integration keys `cpk_`, the owner's private ntfy alert topic and a heartbeat
     ping link (M10-T02)
   - generic `password|passwd|secret|api_key|token` followed by `:` or `=` and a quoted value of
     8+ characters (case-insensitive)
5. Prints every hit as `path:line: <rule>  <first 4 chars>****` and exits 1, so the commit does
   not happen. Nothing staged, or nothing found: exits 0.

The matched text is masked in the output so the secret does not land in your terminal scrollback
or a CI log.

## Scanning everything (M10-T02)

- `node scripts/hooks/pre-commit.mjs --all` scans every tracked file (as staged in the index), not just the staged changes.
- `node scripts/hooks/pre-commit.mjs --history` scans every line ever added in any commit (a
  secret removed later is still in git history), including files git treats as binary and
  lines added while resolving a merge. It reads the whole log at once (fine at hundreds of
  commits).

Both were clean at the M10-T02 security review (1,503 files; full history).

## Install (once per clone)

From the repository root:

```sh
git config core.hooksPath scripts/hooks
```

On macOS or Linux the wrapper also needs the executable bit (`chmod +x scripts/hooks/pre-commit`);
on Windows, Git Bash runs it as is. Verify with:

```sh
git config core.hooksPath          # prints scripts/hooks
node scripts/hooks/pre-commit.mjs  # exits 0 quietly when nothing is staged
```

The hook needs `node` on the PATH that Git uses. If Git says `node: command not found`, open a new
terminal after installing Node and try again.

## Allowing a line on purpose

Test fixtures sometimes need a key-shaped string, for example a fake Stripe key that a payments
test asserts is rejected. Put the marker on the **same line** as the value:

```ts
const fakeKey = 'sk_test_' + 'x'.repeat(24); // secret-scan: allow
```

The hook still reports the line (`secret-scan: allowed by inline marker ...`) so a reviewer sees
the exception in the commit output, but it does not block. The marker is an explicit, reviewable
statement that the value is fake. Use it only for values that are fake by construction; a real key
that was ever committed must be rotated, not allowed.

## Why `--no-verify` is not acceptable here

`git commit --no-verify` skips the scan silently. Stripe keys on this project grant access to real
card payments, and a key pushed to any remote has to be treated as leaked and rotated, with the
shop's payments interrupted while that happens. The inline marker gives the same escape hatch for
legitimate cases while leaving a trace in the diff, which `--no-verify` does not. If the hook is
wrong about something, fix the rule in `pre-commit.mjs` (one focused commit) rather than skipping it.

## Limits

- The scan is pattern-based: it catches key formats it knows about and quoted credentials next to
  obvious names. It is a safety net, not proof that a commit is clean.
- It runs only where it is installed. CI does not re-run it yet; treat the install step in
  `docs/runbooks/dev-setup.md` as mandatory.
