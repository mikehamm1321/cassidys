# The night of 2026-11-24: plan

Written by the lead before any work started. The owner answered the questions of the
"thirteen observations" wave, attached a hardware quote, added a note about the phone field,
and asked for a thorough plan, helpers by difficulty, and hardening work overnight while he
sleeps. Pull request 5 was merged first, on his word (`main` at e2656a6).

## What he said, and what each means

| # | His words | What it means here |
|---|---|---|
| A1 | Photos: "First choice replacements" | Replace the eight ingredient pictures with the first choices of the photo research (pepperoni, sausage, linguica, mushroom, bell pepper, white onion, salami, ham). The four with no good candidate stay. |
| A2 | "Driver collects": "Do what is best" | Stays as built. Q-96 is answered. |
| A3 | Free ranch: "Remove from everything except the delivery receipts, they should be line items under the wings or twists, just like those other items are but without a price, tied to the wings and twist. If they want something else like marinara instead of the Ranch, the employee will have to leave a note. Only ranch added as a side should have a price." | (1) Free ranch is shown in one place only: the driver's receipt. (2) There it is no longer a separate list: it prints under the line that earned it (the wings, the twists), as that line's own lines print, with no price. (3) Every other place stops showing it: the Orders board's "Add at the counter" list, the kitchen ticket and kitchen screens, the customer receipt, the order-history sheet, the website's cart, the texts made for the phone agent. (4) No swap button: a different sauce is a note on the line. (5) Ranch from the Sides category keeps its price, as now. |
| A4 | Screens: the PrISM quote "as a baseline"; a Haiku model may research the sizes | The quote lists one Dell OptiPlex with a 15-inch touchscreen and five Touch Dynamic Pulse Ultra all-in-ones, Epson TM-U220 and TM-T88V printers, two cash drawers and a 4-line caller-ID unit. Find the screens' pixel sizes and the printers' line widths and abilities; make those the sizes every screen is checked at; decide from them whether the item options need a compact layout (Q-101). |
| N1 | "the phone number should have a hard field to enter when entering a customer profile, like (xxx)-xxx-xxxx" | A fixed entry pattern for phone numbers in the customer forms: digits only, shown formatted as they are typed, ten digits, so typing is consistent and the lookup and the suggestions work from clean digits. |
| H | "review and work on what you can do to improve and harden the system overnight": UI, map, security, "anything else that a professional software development company would do" | Lead's own work while the helpers build: see "The lead's night" below. |
| R | "Send a Sonnet agent to research on the most cutting edge and modern pizza POS systems, sample UI screenshots ... compare against our own. ... style and visual elements are all that is compared not layout." | A visual benchmark: what the best current pizza POS screens look like (type, colour, density, buttons, states, photos, feedback), compared with ours. Layout and flow are the owner's and are not up for change. |

## Limits for the night (nobody to ask)

- No merge to `main` after pull request 5: the night's work goes to `integration/2026-11` and a
  new pull request that waits for him.
- No payment logic, no real prices, tax or fees, no deploy, nothing bought, no account made.
  Mapbox work must not add paid lookups.
- The practice hub on his PC may be restarted and its practice menu updated; a dump first.
- Layout is his. Visual changes are small, each seen in a browser at the shop's screen size,
  each easy to take back, and listed for him with before and after.
- Every change: test first, planted bug, one full check on the combined tree, one commit a
  task through `ship.mjs`.

## Sequence

**Step 0 (lead, done before launch).** Merge pull request 5. Read the quote. This plan.

**Step 1 (launch together; none depends on another).**

| Card | Who | Task | Files it owns |
|---|---|---|---|
| N-1 | Fable worker | A3: free ranch under the line that earned it, on the driver's receipt only | contracts (quote), pricing engine, printing, database production, POS board and order history, KDS, website cart, the hub's phone-agent texts, their tests and fixtures |
| N-2 | Opus worker | N1: the phone entry pattern | `apps/pos/src/customers/` (not the order-history sheet), its tests |
| N-3 | Sonnet worker | A1: the eight pictures and their credits | `apps/pos/src/pictures/`, `docs/design/PICTURE_CREDITS.md` |
| N-4 | Haiku researcher | A4: sizes and abilities of the quoted hardware | `docs/discovery/HARDWARE_BASELINE.md` |
| N-5 | Sonnet researcher | R: the visual benchmark | `docs/audits/POS_VISUAL_BENCHMARK_2026-11.md` |
| N-6 | Opus reviewer (read-only) | H: a security review of what faces the network | a findings file for the lead |
| N-7 | Sonnet reviewer (read-only) | H: maps and addresses, what a delivery shop needs from them | a findings file for the lead |
| N-8 | Sonnet worker | H: one command to use a second computer at home (the back office link he met) | `scripts/home/`, the try-it runbook |

Why these tiers: N-1 changes the quote's shape and four papers and screens at once (hardest);
N-2 is customer data on a form with fiddly typing rules; N-3 and N-8 are mechanical with clear
checks; N-4 is a lookup; N-5 is reading and judging; N-6 is security (never below Opus); N-7
is a read-only audit.

**Step 2 (lead, while step 1 runs).**
1. Look at tonight's changed screens in a real browser at the shop's size (1024 by 768 until
   N-4 says otherwise): customer form, pizza halves, pay screen, sandwich options. Fix what is
   wrong.
2. Record the owner's answers (Q-96, Q-97, Q-101, Q-102) and this plan.

**Step 3 (as each helper returns).** Read its code, apply it as a patch, run its tests.
- After N-4: fix the check sizes; if the options do not fit at the shop's size, a compact
  options layout (lead, in a browser), and an automated check that no option tile is covered
  (Sonnet worker, in the existing browser-capture tests).
- After N-6: every finding rated serious gets a card by its tier (security: Opus or the lead),
  test first; the rest go to the risk register.
- After N-7: the improvements that cost nothing and cannot mislead a driver get cards; the
  rest are proposals for the owner.
- After N-5: a short list of visual refinements that keep the layout; the lead applies the
  safe ones in a browser with before and after pictures; the bold ones are proposals.

**Step 4.** One full check on the combined tree; one commit a task; push; a pull request for
the night; restart the practice hub on the new code; the morning report in `docs/PROGRESS.md`.

## The lead's night (what a careful shop would do next)

In order of value for a shop that is about to trust this with a Friday:
1. The changed screens seen at the real screen size (above).
2. Security review findings fixed (N-6).
3. A check that would have caught R-107 (a covered tile) before a person did.
4. The second-computer command (N-8), so the next home test needs no hand-made servers.
5. Map and address findings (N-7).
6. Visual refinements from the benchmark (N-5).
7. Printers in the quote: the TM-U220 is an impact printer (no inverted text, fewer columns);
   whether our kitchen ticket prints well on one is checked from N-4's facts and written up.
