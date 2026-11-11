TASK CARD w19: documents and the owner walkthrough kept in line with the code
Tier: 3 Sonnet (documents checked against the code; no code changes)
Worktree: C:\Dev\cassidys-wt\w19 Base commit: the commit that placed the seams (see PROGRESS)
Read `docs/delegation/WORKER_BRIEF.md` first.

Objective: the staff quick cards, the manager guide, the owner walkthrough, the go-live
checklist and the runbooks say what the software does today. Since they were last brought in
line (wave 4) these shipped: staff rename and the last-owner lock; tips by employee report;
order texts wired into online ordering but off until the owner chooses a provider (M8-T07b,
`docs/specifications/ONLINE_ORDERING.md` "A text when the shop answers",
`docs/security/PRIVACY.md` "Order texts"); and, in this wave, a one-tap "Sold out" on the POS
(cards w17, w18: describe it from the cards, mark the paragraph "wave 5" so the lead can
check it against what merges).

Do:
- Find every user-facing document under `docs/` (not `docs/decisions`, `docs/delegation`,
  `docs/security/THREAT_MODEL*`, `docs/CassidysPOSDebugReview`, PROGRESS, BLUEPRINT,
  OPEN_QUESTIONS). For each, check button names, screen names and steps against the code
  (`Grep` the label in `apps/pos`, `apps/admin`, `apps/ordering`). Fix what is wrong; add
  what is missing; remove what describes removed features (gift cards, paid-outs, misc
  charges, inventory, multi-location, training videos, catering, table-side ordering).
- Owner walkthrough: add order texts as "built, off, waiting for your choice of provider"
  with what choosing one involves (cost per text, customers' numbers go to that company),
  and the open questions the owner still has to answer (read `docs/OPEN_QUESTIONS.md`, list
  only the open ones, by number).
- Plain English, short sentences, no jargon, no em dashes.

You own: user-facing documents under `docs/` as listed above. Do not touch: any code, the
specifications' rules (report a specification that contradicts the code; do not rewrite it).

Done when: every changed statement was checked against a file you can name; a table of
"document, what was wrong, source file" is in `.agent-drafts/w19/NOTES.md`. Report as the
brief says (300 words).
