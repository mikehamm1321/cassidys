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
