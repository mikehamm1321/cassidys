# TASK CARD w2: M7-T11 AI call transcripts (redacted) and the discrepancy list

Worker id: `w2` · Worktree: `C:\Dev\cassidys-wt\w2` · Migration: `2026111011_ai_transcripts.ts`

## Objective

When the AI phone agent takes an order, the hub can keep the call's transcript with
personal and payment details removed, for a limited time, and the admin app shows where
staff changed what the AI wrote down. BLUEPRINT M7-T11: "Transcript storage with PII
redaction + discrepancy dashboard"; restored note: "preserve privacy/retention decisions
and provider gates".

## Read first

- `docs/delegation/WORKER_BRIEF.md`
- `docs/BLUEPRINT.md` M7 section (search `M7-T11`, and the AI ordering section it points
  to), `docs/OPEN_QUESTIONS.md` entries on AI calls, recording, consent and retention
  (search `transcript`, `retention`, `recording`)
- `.claude/skills/pizza-pos-domain/SKILL.md`, `.claude/skills/pci-terminal-isolation/SKILL.md`
- How AI orders work now: `packages/contracts/src/ai.ts`, `apps/api/src/routes/ai-orders.ts`,
  `apps/api/src/routes/integrations.ts`, `packages/database/src/integrations/ai-orders.ts`,
  their tests; how web order contacts are forgotten (`ai_order_requests`, migration
  `2026111007_web_order_contacts.ts`)

## You own

- `packages/database/migrations/2026111011_ai_transcripts.ts` (new)
- `packages/domain/src/ai/**` (new: redaction and discrepancy rules, pure) and tests
- `packages/contracts/src/ai-transcript.ts` (new)
- `packages/database/src/integrations/ai-transcripts.ts` (new) and tests
- `apps/api/src/routes/ai-transcripts.ts` (new), `apps/api/test/ai-transcript*.test.ts`
- `apps/admin/src/components/AiReviewTab.tsx`, `apps/admin/src/api/ai-review.ts` (new), tests
- Shared, one line each: contracts `index.ts`, database `schema.ts` and `index.ts`, domain
  `index.ts`, `apps/api/src/app.ts`, admin `App.tsx` (an "AI calls" tab)

## Build

1. **Redaction** (pure function, the heart of this task; test it hard): before anything is
   stored, replace with a marker: card numbers (13 to 19 digits with any spacing or dashes,
   also spoken in groups, also digits spelled as words such as "four one one one"), CVV and
   expiry said near a card, bank and social security numbers, email addresses, phone
   numbers, street addresses when the line gives a house number and street. Names stay.
   Redact too much rather than too little. The original text is never stored, logged or
   returned in an error.
2. **Storage**: `POST` from the agent with the same integration key and scopes the AI order
   routes use, tied to an AI order request; size limit per transcript; idempotent on the
   request id; refused when the feature is off. Off by default (setting), because recording
   needs the owner's consent decision.
3. **Retention**: transcripts are deleted after N days (default 30, a setting), by the same
   kind of sweep the hub already runs for old AI and web order contacts. Test with the fake
   clock.
4. **Discrepancies** (pure function): compare what the agent submitted with the order as
   staff sent it to the kitchen: lines added, removed, changed (size, modifiers, quantity),
   order type, and the total. Orders staff rejected count as their own kind.
5. Routes for the admin (manager permission already used for AI order review or reports;
   do not add a permission): list AI orders in a date range with their discrepancy summary,
   one order's detail with the redacted transcript. Reading a transcript goes on the audit
   log.
6. Admin tab: the list with counts (accepted unchanged, accepted with changes, rejected),
   a detail view. Plain table, keyboard reachable.

Out of scope: the agent's side (another repository), audio, changing how AI orders are
created or reviewed.

## Done when

- Redaction tests include at least 40 cases, among them spoken and spelled card numbers,
  numbers split across lines, an order with "two large pizzas" and a house number (the
  quantity must survive), and a property test that no run of 13 or more digits survives.
- Tests cover: wrong key or scope refused, feature off refused, stored text is the redacted
  one, repeat post stores once, sweep deletes on day N+1, a cashier cannot read, the read
  is audited, each discrepancy kind.
- `node scripts/dev/check-pkg.mjs contracts domain database app-api app-admin` passes.
- Report written. List every pattern you chose not to redact and why.
