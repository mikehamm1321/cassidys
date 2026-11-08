# Efficiency review — 2026-11-08 continuation

Requested by the owner after cash settlement completion and during preparation of
M6-T01/T02. Quality, functionality and completion remain ahead of token/time savings.
PROGRESS records the exact resume point; this review is not a second task tracker.

## What helped

- Reused check-pkg, ship, hub-processes and the existing guarded Edge dispatch/live
  runner. The cash extension is committed and reusable; no new throwaway browser
  framework or Firefox workflow was needed. Detailed output/screenshots stay in logs.
- Built the shared ledger before cash settlement, avoiding a separate delivery paid
  flag/ledger and a later financial rewrite. Atomicity, current authorization,
  exact cents, lost replies, immutable history and live checks remain essential.
- One narrow read-only reviewer found real recovery/identifier defects and a
  missing reader-processing operation. Lead reproduced and fixed defects with
  tests. This review is worth retaining; implementation/payment decisions stayed
  with the lead. No extra workers or local model were needed for coupled money work.
- Ollama's earlier measured trial (local-model-helper.md) established no reliable
  speed advantage for small reviews. Its existing bounded runner remains available
  for low-risk drafting; do not load it merely to claim token savings.

## Waste observed and corrections

| Observation | Change |
|---|---|
| Guessed money/accounting paths failed despite a known module map | Locate with scoped rg --files before reading unknown paths |
| Broad tracker searches emitted long historical paragraphs and truncated output, including during this review | Search headings/file names first, bound matches/columns, read only the selected entry |
| Re-read full orientation blocks after compaction while newer checkpoints were stale | Keep top PROGRESS accurate; after a context reset verify disk state/commit and targeted instructions, then reuse the durable checkpoint |
| HANDOFF accumulated successive correction paragraphs but retained contradictory next steps | Replace superseded current-state prose and next steps; keep detailed historical evidence in milestone reports and session logs |
| Full gate started while independent review was still active; later valid fixes required another gate | Scoped checks during work, review/fixes next, final full ship gate only on the stable tree |
| Two patch/tool failures (duplicate delete/add target; Windows Git shell sandbox restriction) | Use a supported single-file replacement; reuse narrowly authorized ship escalation for Git runtime restriction, never bypass hooks |
| Provider work's separate gate was recognized after drafting began | Check next-task prerequisites/approval scope when selecting work; prepare a bounded review packet, never infer live/account access |

No tests, assertions, browser checks, independent money review or commit hooks were
removed. No test was rerun merely until it passed. The second full gate is justified
by actual changes; prevent premature first runs instead of skipping final checks.

## Resume

Efficiency review is complete. Resume the blueprint from PROGRESS: finish the
reviewer's waiting-reader cancellation test, run scoped checks, complete the M6
foundation review packet and final validation. Cash3769498 and M5 acceptance22b04a5
are committed. Provider drafts remain on disk and require their separate H-PAY
disposition before merge; no real account, key, reader or live shop was touched.

No exact token or wall-time savings are claimed: available logs do not provide a
complete per-action cost baseline. Measure future helper calls using the existing
runner; judge efficiency by avoided rework while keeping required evidence intact.
