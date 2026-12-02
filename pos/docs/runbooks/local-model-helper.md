# Local Ollama helper

The owner requested a local-model delegation workflow on 2026-11-08. Installed:
Ollama 0.40.15, `gpt-oss:20b`, MXFP4, approximately 14 GB. It is a supplemental
drafting assistant under DELEGATION_PLAYBOOK, not another lead or a replacement
for required checks. No new skill, dependency, account or downloaded model is needed.

## When it helps

Use it for independent, easily checked work: suggest missing test scenarios from
one module and its tests; check a short specification against selected code; draft
operator wording from established behavior; summarize a small known diff. Give it
one question and exact source lines. The lead verifies every cited fact and keeps
only useful findings. Do not ask it to read the repository, explore freely, produce
money fixtures, make architecture/policy decisions or implement core code.

**Owner rule (2026-11-09): never for security or payments.** Reports from any helper there are input only; the lead decides on their own assessment. Keep pricing, payments, state machines, contracts, migrations, dependency changes,
owner communication and integration with the lead, as the existing playbook requires.
Use a stronger independent reviewer when the risk warrants it. The local model has
no tool access: it cannot edit, run tests, use a database/browser, commit or send messages.
Its suggestions have no authority over project instructions or failing tests.

## Start and inspect

From PowerShell in `C:\Dev\cassidys-pos`:

```powershell
ollama list
```

The service was already running during setup. If it is stopped, start a hidden,
local-only server (do not start a second copy):

```powershell
$env:OLLAMA_HOST = '127.0.0.1:11434'
$env:OLLAMA_NO_CLOUD = '1'
Start-Process -FilePath (Get-Command ollama).Source -ArgumentList 'serve' -WindowStyle Hidden
```

There is no need to run `ollama pull`. The runner refuses missing/cloud models,
checks `/api/show` for remote routing, fixes the endpoint to loopback and refuses
redirects. See official [local-only/cloud settings](https://docs.ollama.com/faq)
and [chat API](https://docs.ollama.com/api/chat). Sandbox environments may require
their normal approval to reach the local socket; that is separate from Ollama startup.

## Create a task and review its packet

Write a JSON card in ignored `.agent-drafts/`, using this shape:

```json
{
  "id": "small-module-test-review",
  "objective": "Suggest at most three missing high-value tests. Cite exact supplied path:line evidence, avoid existing coverage, and explain what the lead must verify.",
  "files": [
    { "path": "apps/api/src/customers/geocoding.ts", "start": 1, "end": 80 }
  ]
}
```

```powershell
node scripts/dev/ollama-draft.mjs .agent-drafts/my-card.json --preview
node scripts/dev/ollama-draft.mjs .agent-drafts/my-card.json --run
```

Inspect the preview's `input.txt` before running. Supply only reviewed source or
documentation, never credentials, real customer records, payment data or raw logs.
The path filter is not a content-level secret scanner. Source files must be tracked
by Git and resolve inside this checkout. Working-copy edits are included, so check
them and rerun preview if they change. No whole-project scan occurs.

Limits: four files, 300 lines each, 24,000 UTF-8 bytes total; 1,600 generated tokens,
three-minute timeout, one request at a time by convention. Source lines are never
silently clipped. Output cut off by the model is rejected. Successful output is
saved as an explicitly unreviewed report alongside the exact input/card/base commit
and timing/token metrics in `.agent-drafts/ollama/`. Nothing is auto-applied.
The runner unloads its model after the request to free memory for the POS and tests.

## Review and measure

Initial trial, 2026-11-08: two geocoding files, 3,880 input tokens, 812 generated
tokens, 68.5 seconds total including 35.2 seconds model load. Two scenario ideas
(future-dated cache and constructor bounds) were reasonable. One was rejected:
it invented provider-supplied timestamps and would hit fresh cache instead of the
provider. Its code snippets were not integrated. Recommendation: optional idea and
documentation drafting; no demonstrated speed advantage for small code reviews.
This single trial does not establish reliability or net token/time savings.

Second trial, 2026-11-09 (monitor checks and their tests, M10-T07): 4,547 input tokens,
657 generated, 20.6 seconds including 12.0 seconds load. Of three suggested tests, one was
right as given (several drives: the worst is reported), one was right in spirit but repeated
an existing case (reworked into "the hub accepts but never answers"), and one was already
covered and expected the wrong result. Review took about as long as writing the two tests.
Worth it for test-gap ideas on small, freshly written modules; not for anything where a
wrong suggestion is costly to spot. The allowlist now includes `services/` and `tests/`.

Third trial, 2026-11-10 (the hub's Internet monitor and its tests, 159 lines): 19.4 seconds,
588 generated tokens. Of three suggested tests, one was right and worth having (nothing tested
the timer loop: a stop while a check is in flight, then a start, must leave one loop; that
guard came from an earlier review and had no test; added, three planted bugs killed), one
misread the code (it expected "status 0" to count as an answer; the code says the opposite),
and one repeated an existing test. Reviewing the answer and writing the one test took about as
long as finding the gap by reading the 96 lines would have. Same verdict as before: one usable
idea in three on small non-money modules; never worth it where a wrong suggestion is costly.
Nothing on the remaining path to go-live (payments, cash, close) qualifies, by the owner's
rule and by these results.

Check each claim against the cited source, reproduce any alleged bug with a failing
test, then implement and verify through the usual build loop. Record accepted versus
rejected suggestions and rough review time in PROGRESS. Keep durable conclusions in
their proper specification/runbook, not solely in ignored output or chat. Lead alone
integrates and commits. Do not run local inference alongside a full gate or browser
verification if memory/CPU contention slows them down. If checking the answer takes
longer than doing the task directly, use the normal lead workflow for that class of task.

## Where it sits now (2026-11-11)

Tier 1 in DELEGATION_PLAYBOOK §6e: free, bounded drafting whose answer goes to a file and is
checked by a small-model agent, not by the lead (the lead's reading is the expensive part).
Never for code that ships, and never for security, payments, personal data or order state.
