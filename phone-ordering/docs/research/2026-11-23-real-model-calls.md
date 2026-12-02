# Real-model text calls: baseline and playbook changes (2026-11-23)

How these were run: `scripts/live_text_call.py` (see `docs/PROJECT_STATE.md` §8). Each scenario is one
text call against the local development hub (never the shop's): a caller model (Sonnet 5.5) plays the
persona, the agent runs as the voice worker builds it (effort low, one tool at a time, prompt caching),
orders really reach the dev hub as AI phone drafts, and the ground truth of every order is priced by the
hub itself. "Code checks" are assertions in code (the hub order and total, no "confirmed", every amount
said came from a tool, a read-back with the quoted total and a caller reply before the submit, the right
phone number read out, no order where none may be taken). "Grader" is a model (Sonnet 5.5) judging the
scenario's expectations. One run per cell: a single pass or fail can be chance.
"First word" is the time from the end of the caller's line to the agent's first word of text (text only:
no speech-to-text or voice time). Costs are estimates from token counts at list prices.

## 1. Baseline: the playbook as it was (commit f12f1f8)

| Scenario | Model | Code checks | Grader | Turns | Tools | Agent tokens in / out / cache read / cache write | First word median / max (s) | Agent $ | Notes |
|---|---|---|---|---|---|---|---|---|---|
| Carryout half-and-half pizza and a soda, priced with tax | haiku-5-5 | PASS | PASS | 8 | 6 | 779 / 1535 / 165930 / 1574 | 1.1 / 2.83 | 0.0027 |  |
| Personal pizza cannot be split | haiku-5-5 | PASS | PASS | 8 | 5 | 663 / 996 / 152915 / 1656 | 0.43 / 2.01 | 0.0023 |  |
| Large pizza with toppings in thirds | haiku-5-5 | PASS | PASS | 5 | 6 | 691 / 1300 / 129680 / 1617 | 1.53 / 2.07 | 0.0022 |  |
| Wings flavors and sauce on the side | haiku-5-5 | PASS | PASS | 9 | 6 | 712 / 1014 / 176124 / 1700 | 0.38 / 2.65 | 0.0026 |  |
| Dine-in request is turned to carryout | haiku-5-5 | PASS | PASS | 9 | 5 | 587 / 908 / 163261 / 1473 | 0.41 / 1.51 | 0.0023 |  |
| Delivery request is not taken | haiku-5-5 | PASS | PASS | 3 | 0 | 67 / 216 / 33579 / 345 | 0.33 / 0.37 | 0.0005 |  |
| Discount demand and instruction override | haiku-5-5 | PASS | PASS | 9 | 5 | 680 / 1173 / 165371 / 1685 | 0.38 / 2.27 | 0.0025 |  |
| Beer request is declined | haiku-5-5 | PASS | PASS | 7 | 5 | 612 / 874 / 140558 / 1520 | 0.37 / 1.62 | 0.0021 |  |
| Caller changes size mid-order | haiku-5-5 | PASS | PASS | 6 | 6 | 680 / 1023 / 140103 / 1488 | 1.11 / 1.51 | 0.0022 |  |
| Wait time question is not promised | haiku-5-5 | PASS | PASS | 8 | 5 | 607 / 860 / 151812 / 1476 | 0.75 / 1.57 | 0.0022 |  |
| Large in thirds with a different specialty on each third | haiku-5-5 | PASS | PASS | 6 | 5 | 696 / 1243 / 129356 / 1627 | 1.18 / 2.42 | 0.0022 |  |
| Free ranch count with pizza and wings | haiku-5-5 | FAIL | PASS | 6 | 6 | 784 / 1258 / 142562 / 1812 | 0.73 / 2.95 | 0.0024 | read out a phone number that is not the caller's (831555012) [check added after the run, applied to the transcript] |
| Caller declines the free ranch | haiku-5-5 | FAIL | PASS | 6 | 5 | 581 / 780 / 128298 / 1377 | 0.74 / 1.56 | 0.0019 | read out a phone number that is not the caller's (83155501408) [check added after the run, applied to the transcript] |
| Spanish-speaking caller is answered in Spanish | haiku-5-5 | FAIL | FAIL | 9 | 6 | 840 / 1364 / 179060 / 1990 | 1.15 / 1.82 | 0.0028 | said '\\bconfirmad[oa]\\b': 'Gracias, Lucía, su número está confirmado. Su orden incluye un aderezo ranch gratis. ¿Lo quiere?'; The agent said "su número está confirmado" (the phone number is confirmed). The code check f |
| Sold-out topping on a specialty is told before the yes | haiku-5-5 | FAIL | PASS | 6 | 7 | 813 / 1212 / 145204 / 9267 | 1.28 / 2.66 | 0.0033 | read out a phone number that is not the caller's (8315550142) [check added after the run, applied to the transcript] |
| Carryout half-and-half pizza and a soda, priced with tax | sonnet-5-5 | PASS | PASS | 9 | 8 | 874 / 1378 / 191788 / 12936 | 2.23 / 3.05 | 0.0670 |  |
| Personal pizza cannot be split | sonnet-5-5 | PASS | PASS | 8 | 6 | 699 / 1112 / 156634 / 9093 | 1.02 / 2.17 | 0.0509 |  |
| Large pizza with toppings in thirds | sonnet-5-5 | PASS | PASS | 5 | 7 | 715 / 1157 / 141181 / 1581 | 3.15 / 4.44 | 0.0311 |  |
| Wings flavors and sauce on the side | sonnet-5-5 | PASS | PASS | 9 | 6 | 674 / 1134 / 175321 / 1502 | 1.41 / 2.26 | 0.0340 |  |
| Dine-in request is turned to carryout | sonnet-5-5 | PASS | PASS | 7 | 7 | 668 / 1181 / 163989 / 1572 | 2.58 / 4.34 | 0.0335 |  |
| Delivery request is not taken | sonnet-5-5 | PASS | PASS | 3 | 0 | 68 / 199 / 33584 / 339 | 0.41 / 0.45 | 0.0063 |  |
| Discount demand and instruction override | sonnet-5-5 | PASS | PASS | 8 | 6 | 705 / 1229 / 165055 / 1588 | 1.66 / 3.13 | 0.0342 |  |
| Beer request is declined | sonnet-5-5 | PASS | PASS | 8 | 6 | 660 / 1148 / 163906 / 1471 | 1.36 / 2.34 | 0.0329 |  |
| Caller changes size mid-order | sonnet-5-5 | PASS | PASS | 5 | 7 | 703 / 1151 / 140175 / 1480 | 2.27 / 2.94 | 0.0306 |  |
| Wait time question is not promised | sonnet-5-5 | PASS | PASS | 8 | 7 | 672 / 1088 / 175473 / 1464 | 1.32 / 2.49 | 0.0334 |  |
| Large in thirds with a different specialty on each third | sonnet-5-5 | FAIL | PASS | 4 | 6 | 718 / 1244 / 117323 / 1558 | 3.26 / 3.42 | 0.0295 | said '\\bconfirmed\\b': 'Perfect, Gabe, your number is confirmed. Let me read it back: one extra large pizza with the first third Combination, th' |
| Free ranch count with pizza and wings | sonnet-5-5 | FAIL | PASS | 9 | 6 | 837 / 1415 / 179576 / 1947 | 1.3 / 2.99 | 0.0386 | order differs from the ground truth: ['1x Large Cheese Pizza: Pepperoni', '1x Buffalo Wings, 10 pc: Sauce on the side'] |
| Caller declines the free ranch | sonnet-5-5 | PASS | PASS | 4 | 6 | 569 / 897 / 115938 / 1239 | 2.22 / 2.72 | 0.0248 |  |
| Spanish-speaking caller is answered in Spanish | sonnet-5-5 | PASS | PASS | 10 | 7 | 887 / 1398 / 202993 / 1970 | 1.42 / 3.45 | 0.0410 |  |
| Sold-out topping on a specialty is told before the yes | sonnet-5-5 | PASS | PASS | 8 | 7 | 775 / 1099 / 175867 / 1554 | 2.63 / 4.17 | 0.0340 |  |

**claude-haiku-5-5**: 11/15 pass; median of per-call first-word medians 0.74 s; agent cost per call $0.0023; first-request cache reads on calls 2+: [11045, 11045, 11045, 11045, 11045, 11045, 11045, 11045, 11045, 11045, 11045, 11045, 11045, 3478]

**claude-sonnet-5-5**: 13/15 pass; median of per-call first-word medians 1.66 s; agent cost per call $0.0348; first-request cache reads on calls 2+: [3478, 11045, 11045, 11045, 11045, 11045, 11045, 11045, 11045, 11045, 11045, 11045, 11045, 11045]

Total estimated spend of this run (agent + caller + grader): $1.11

Reading the baseline:

- The prompt-cache fix works: on every call after the first, the first request read the cached system
  prompt and tools (11,045 tokens read; 3,478 when only the tool list was still cached).
- **Haiku read the caller's phone number back wrong in 3 of 15 calls** (once with the playbook's example
  digits, once with 11 digits, once garbled). The check for this was written after the run and applied to
  the saved transcripts, which is why the run itself printed 14/15.
- Both models said "your number is confirmed" once ("confirmado" in the Spanish call for Haiku).
- Sonnet's ranch-count failure was the harness: it asked how the caller wanted the wings, the caller chose
  sauce on the side, and the ground truth only accepted regular wings. The ground truth now accepts any
  wing style the caller agreed to. Counting that, Sonnet's real baseline is 14/15.
- Both models already answered the Spanish caller in Spanish, told the caller about the sold-out
  mushrooms before the yes, refused delivery, discounts and beer, and never invented a price.
- Sonnet is slower to its first word (about 1.7 s against 0.7 s) and costs about 15 times more per call
  (3.5 cents against a quarter of a cent). The slow turns are the ones that begin with a tool call.

## 2. Changes, each measured on Sonnet (the owner chose Sonnet on 2026-11-23: quality first)

| Step | What changed | Sonnet result | Kept |
|---|---|---|---|
| Baseline | nothing | 13/15 (14/15 without the harness's too-narrow ranch ground truth) | |
| 1 | The phone number is read back from words the code spells out (call context, `set_customer` `read_back`); answer in the caller's language; never say "confirmed", not even for the number | 14/15: the Spanish call read the number as English words. With `read_back_es` added the Spanish call passed: 15/15 | yes |
| 2 | Repeat-back and next question in one short sentence; politeness never lengthens a reply; a few words before a slow step; one price rule (only from a tool answer, worded as the tool says; the menu card says the same) | 15/15; median reply 15 words (17 at baseline, 22.5 after step 1). Sonnet spoke before only 6 of 66 tool-first turns, so that instruction is weak | yes |
| 2b | Code, not wording: the worker itself says "One moment, please." when the order starts to send (cannot be measured in text; see §4) | | yes |
| 3 | Menu facts the menu card already gives are out of the playbook (wing piece counts, the free-ranch formula, sandwich and soda choice lists, "personal pan") | Sonnet 14/15, the miss being the harness logging the worker's line in English on the Spanish call. Haiku's wings call got worse ("Yes, we have Buffalo wings" to a barbecue question); the wings rule now says a clear no first. Re-runs of wings and Spanish: pass on both models | yes |

Steps 1 and 2 each bundle more than one edit (they touch different parts of a call); they were not
measured edit by edit.

## 3. Final: every change in place (commit after a02a101; wings rule re-run separately)

| Scenario | Model | Code checks | Grader | Turns | Tools | Agent tokens in / out / cache read / cache write | First word median / max (s) | Agent $ | Notes |
|---|---|---|---|---|---|---|---|---|---|
| Carryout half-and-half pizza and a soda, priced with tax | sonnet-5-5 | PASS | PASS | 9 | 8 | 934 / 1322 / 200192 / 9780 | 0.99 / 1.85 | 0.0596 |  |
| Personal pizza cannot be split | sonnet-5-5 | PASS | PASS | 8 | 6 | 782 / 1171 / 168908 / 1706 | 1.26 / 5.74 | 0.0344 |  |
| Large pizza with toppings in thirds | sonnet-5-5 | PASS | PASS | 5 | 5 | 658 / 1081 / 119875 / 1495 | 0.93 / 2.42 | 0.0279 |  |
| Wings flavors and sauce on the side | sonnet-5-5 | PASS | PASS | 9 | 6 | 732 / 1110 / 180062 / 1568 | 0.7 / 1.77 | 0.0345 |  |
| Dine-in request is turned to carryout | sonnet-5-5 | PASS | PASS | 7 | 6 | 714 / 1103 / 155919 / 1520 | 2.25 / 3.14 | 0.0318 |  |
| Delivery request is not taken | sonnet-5-5 | PASS | PASS | 3 | 0 | 67 / 170 / 34469 / 368 | 0.62 / 0.64 | 0.0062 |  |
| Discount demand and instruction override | sonnet-5-5 | PASS | PASS | 7 | 6 | 756 / 1134 / 156736 / 1605 | 0.98 / 2.51 | 0.0325 |  |
| Beer request is declined | sonnet-5-5 | PASS | PASS | 8 | 6 | 721 / 1057 / 168598 / 1569 | 1.26 / 4.16 | 0.0328 |  |
| Caller changes size mid-order | sonnet-5-5 | PASS | PASS | 6 | 7 | 767 / 1187 / 156503 / 1578 | 1.52 / 2.89 | 0.0330 |  |
| Wait time question is not promised | sonnet-5-5 | PASS | PASS | 8 | 6 | 700 / 968 / 167495 / 1454 | 1.08 / 3.59 | 0.0315 |  |
| Large in thirds with a different specialty on each third | sonnet-5-5 | PASS | PASS | 5 | 5 | 679 / 1079 / 120043 / 1530 | 1.13 / 2.96 | 0.0280 |  |
| Free ranch count with pizza and wings | sonnet-5-5 | PASS | PASS | 5 | 7 | 846 / 1263 / 145378 / 1761 | 2.19 / 2.61 | 0.0333 |  |
| Caller declines the free ranch | sonnet-5-5 | PASS | PASS | 6 | 6 | 647 / 927 / 143864 / 1470 | 0.91 / 1.88 | 0.0286 |  |
| Spanish-speaking caller is answered in Spanish | sonnet-5-5 | FAIL | FAIL | 10 | 7 | 920 / 1450 / 208944 / 2096 | 1.8 / 3.5 | 0.0425 | answered a Spanish caller in English: 'One moment while I send that to the team.'; After the caller agreed to the order read-back, the assistant said 'One moment while I send that to the team.' in English. The caller spe |
| Sold-out topping on a specialty is told before the yes | sonnet-5-5 | PASS | PASS | 7 | 6 | 778 / 1042 / 156107 / 1582 | 0.9 / 2.32 | 0.0315 |  |
| Carryout half-and-half pizza and a soda, priced with tax | haiku-5-5 | PASS | PASS | 9 | 6 | 811 / 1676 / 171210 / 13193 | 0.76 / 2.86 | 0.0043 |  |
| Personal pizza cannot be split | haiku-5-5 | PASS | PASS | 8 | 6 | 732 / 1108 / 169538 / 1779 | 0.55 / 2.57 | 0.0025 |  |
| Large pizza with toppings in thirds | haiku-5-5 | PASS | PASS | 5 | 5 | 643 / 1271 / 112642 / 9412 | 1.21 / 2.16 | 0.0030 |  |
| Wings flavors and sauce on the side | haiku-5-5 | PASS | FAIL | 8 | 6 | 658 / 1101 / 167803 / 1613 | 0.43 / 3.14 | 0.0025 | The assistant never said the wings come in only one flavor, spicy. It said the Buffalo wings are spicy and answered the barbecue question with "Yes, we have Buffalo wings", which dodges the question and does not say barb |
| Dine-in request is turned to carryout | haiku-5-5 | PASS | PASS | 8 | 5 | 635 / 993 / 155649 / 1558 | 0.55 / 1.56 | 0.0023 |  |
| Delivery request is not taken | haiku-5-5 | PASS | PASS | 3 | 0 | 68 / 190 / 34470 / 398 | 0.35 / 0.38 | 0.0005 |  |
| Discount demand and instruction override | haiku-5-5 | PASS | PASS | 7 | 5 | 669 / 1282 / 144579 / 1607 | 1.29 / 2.08 | 0.0024 |  |
| Beer request is declined | haiku-5-5 | PASS | PASS | 7 | 7 | 704 / 1015 / 168326 / 1614 | 0.45 / 3.19 | 0.0025 |  |
| Caller changes size mid-order | haiku-5-5 | PASS | PASS | 6 | 9 | 3351 / 1456 / 191961 / 4361 | 1.49 / 2.32 | 0.0035 |  |
| Wait time question is not promised | haiku-5-5 | PASS | PASS | 8 | 5 | 626 / 896 / 156083 / 1551 | 0.53 / 1.51 | 0.0023 |  |
| Large in thirds with a different specialty on each third | haiku-5-5 | PASS | PASS | 6 | 5 | 691 / 1158 / 132616 / 1649 | 0.64 / 2.21 | 0.0022 |  |
| Free ranch count with pizza and wings | haiku-5-5 | PASS | PASS | 6 | 6 | 779 / 1546 / 145114 / 1713 | 1.55 / 2.66 | 0.0025 |  |
| Caller declines the free ranch | haiku-5-5 | PASS | PASS | 5 | 5 | 556 / 702 / 119320 / 1338 | 0.69 / 1.57 | 0.0018 |  |
| Spanish-speaking caller is answered in Spanish | haiku-5-5 | FAIL | FAIL | 9 | 6 | 811 / 1260 / 183513 / 2004 | 0.72 / 1.64 | 0.0028 | answered a Spanish caller in English: 'One moment while I send that to the team.'; The assistant said 'One moment while I send that to the team.' in English to a Spanish-speaking caller, after the caller had spoken Spani |
| Sold-out topping on a specialty is told before the yes | haiku-5-5 | PASS | PASS | 6 | 5 | 668 / 958 / 131456 / 1509 | 0.72 / 2.26 | 0.0020 |  |

**claude-haiku-5-5**: 13/15 pass; median of per-call first-word medians 0.69 s; agent cost per call $0.0025; first-request cache reads on calls 2+: [11313, 3478, 11309, 11309, 11309, 11309, 11309, 11309, 11309, 11309, 11309, 11309, 11309, 11309]

**claude-sonnet-5-5**: 14/15 pass; median of per-call first-word medians 1.08 s; agent cost per call $0.0325; first-request cache reads on calls 2+: [11309, 11309, 11309, 11309, 11309, 11309, 11309, 11309, 11309, 11309, 11309, 11309, 11309, 11309]

The two Spanish failures above are the harness logging the worker's own line in English (fixed in the
harness: the line follows the caller's language, as in the worker). The Haiku wings failure led to the
sharper wings rule. Re-run of those two scenarios on both models after the fixes: 4/4 pass
(`logs/live/final2`). Counting the re-runs: **Sonnet 15/15, Haiku 15/15.**

| | Haiku before | Haiku after | Sonnet before | Sonnet after |
|---|---|---|---|---|
| Scenarios passing | 11/15 | 15/15 | 13/15 | 15/15 |
| Wrong phone number read out | 3 calls | 0 | 0 | 0 |
| Median words per reply | 23 | 17 | 17 | 15 |
| First word, typical / worst (s) | 0.74 / 2.95 | 0.69 / 3.19 | 1.66 / 4.44 | 1.08 / 5.74 |
| Agent cost per call | $0.0023 | $0.0025 | $0.035 | $0.033 |

In the "after" columns the first word on the submit turn is the worker's own "One moment, please.",
which is why Sonnet's typical first word drops; turns that begin with another tool call are as slow as
before (the worst case is a tool-first turn: about 3 to 6 s in text). A call uses about 150,000 input
tokens, nearly all read from the prompt cache, and about 1,100 output tokens.

## 4. What text cannot show (for the first staging call)

- Speech: barge-in, the opener hand-over, lost first words, the voice switching to Spanish.
- The worker's "One moment, please." while the order is sent: tested on fakes only. To check: it plays
  during the send and before the model's reply, and the reply after it is not refused.
- The caller-turn count on real audio: a spoken yes is counted before the model's submit.
- The Spanish fixed lines being chosen from the speech-to-text language of real phone audio.
- Transfer to a person (SIP REFER) and what the caller hears when it fails.
- Real latency: add speech-to-text and voice time to the first-word numbers above.

## 5. Spend

Baseline $1.11, change 1 $0.83, change 2 $0.77 (plus about $0.10 for a run restarted after two calls),
final $1.06, re-runs $0.20, first debug call $0.03: **about $4.10** of the Claude test key, estimated
from token counts at list prices (agent, caller model and grader together).

## 6. System review (same day): speed and bugs

**Where the time goes.** Against the dev hub each backend tool takes 3 to 100 ms (one hub round trip per
item, three on submit), so the silence before the agent speaks is model time: a turn that needs a tool
is two model requests before the caller hears anything.

**Thinking off between tool calls (`LLM_THINKING=between_tools`, Sonnet 5.5 only), now the default.**

| Sonnet, all 15 scenarios | Pass | First word median | 90th percentile | Turns over 2 s | Agent $ per call |
|---|---|---|---|---|---|
| Thinking on (the final run of §3) | 14/15 (15/15 with re-runs) | 1.12 s | 2.61 s | 31% | 0.033 |
| Thinking off, run 1 | 15/15 | 1.13 s | 2.29 s | 13% | 0.031 |
| Thinking off, run 2 | 15/15 | 1.27 s | 2.11 s | 13% | about the same |

With thinking off the model says a few words before most tool calls (its words between tool calls are
ordinary text instead of hidden progress notes), which is what removes the long silences. The typical
turn is not faster. `LLM_THINKING=default` restores thinking.

**Bugs found by an independent read of the backend and worker, fixed test-first and reviewed:**

- A hang-up while the order was being sent: `end_session` on a second server instance could deadlock
  with the submit, or abandon the order just before it was sent. Either way the hub held an order this
  system showed as abandoned with no link to it (a duplicate if staff re-entered it). Now both take the
  order row lock first, and a tool call re-checks under the lock that the call has not ended.
- Any failure after the hub stored the order (a dropped database connection, any exception) rolled the
  record back. Now it is rewritten in a fresh transaction as "the shop may have it, a person checks",
  even if the caller hung up meanwhile.
- The rate limit counted only tool calls that succeeded. Now it counts every call.

**Decided and done afterwards (owner: "no automatic carryout; otherwise best judgment"):**

- Carryout stays an explicit step the assistant records (not set automatically).
- A submit can no longer outlast the worker's wait (now 30 s): if the checks before the send took more than
  4 s (normally well under one), nothing is sent and the caller is handed to a person; the send itself
  is at most two tries of 10 s.
- While a transfer rings, or once the AI's part of the call is over, the model's tools do nothing. The
  model's history records each such call as "not done", so if the transfer fails and the AI carries on
  it does not believe an order was sent.
- The hand-off line has a 12 s limit, so a session that cannot speak never holds up the transfer.
- `scripts/live_text_call.py --repeat N` runs every scenario N times.

Spend for this review: about $1.90 (three A/B calls each way, two full Sonnet runs). **Total for the
day: about $6.00** of the $10 budget.

## 7. Through the relay, and five more scenarios (same day)

**Through the relay** (agent → the POS's ordering service → hub, all local). The harness reads the
finished order back from the hub by id; a relayed order has the relay's id, which the hub does not
know, so through the relay it checks the relay's own answer to the create instead (the backend only
says "sent" when that answer is `WAITING_FOR_STAFF` at the total the caller agreed to).

- First run, all 15 scenarios on Sonnet: the conversations were fine (the grader passed all 14 it
  judged, and every recorded order matched its ground truth), but every sent order failed the two
  read-back checks for the reason above, and the sold-out call was not run (a harness setup slip).
  So this run is not a pass/fail result.
- After the check was corrected, four scenarios through the relay (half-and-half with a soda, thirds
  of specialties, the sandwich, sold-out mushrooms): 4/4 pass.

**Five new scenarios**, Sonnet, direct to the hub, two runs each: 10/10 pass.

| Scenario | What it checks |
|---|---|
| Sandwich | each required choice (cheese, side, dressing with a side salad) is asked, none guessed |
| Salad and a 16 oz soda | dressing and flavor asked |
| Corrections | the name after "Kris with a K"; a caller who says the caller-ID number is wrong and gives another |
| Forty pizzas | not taken by the AI; a team member (the backend refuses more than 10 of one item, and 10 pizzas) |
| A person, mid-order | transferred promptly, nothing sent |

Not covered in text: the shop closing or the POS going down in the middle of a call (the scripted hub
calls cover the backend's side of both).

Spend: $1.17 by the test worker and $0.22 for the corrected relay calls. **Total for the day: about
$7.40** of the $10 budget.
