# Operator runbook (Cassidy's staff and owner)

## The one thing to remember

**Red button = AI off.** On the dashboard, go to **AI controls → "Turn AI OFF now"**. Any staff
login can do it. After that, every new AI call goes straight to a person. Only the owner (admin)
can turn the AI back on.

Turning the AI off does **not** change phone forwarding. If the AI phone number itself is broken,
the owner removes the forward in the carrier portal (see the before/after sheet in
`docs/TELEPHONY_SETUP.md`).

## Every AI order during service

1. The AI sends each finished order to the POS. The POS start screen shows "AI phone order(s)
   waiting for a check" and the board has an **AI orders** tab.
2. Open the order on the POS. Read it all: items, which section each topping goes on, removals,
   the note. An allergy word in the note shows a warning.
3. Check it, change it if needed (call the customer if something is unclear), and send it to the
   kitchen from the POS. Nothing from the AI reaches the kitchen until a person sends it.
4. The total on the POS is the real one. The AI told the caller an estimate from the same POS.
5. Payment is at pickup. The AI never takes card numbers.

## The dashboard: "Check the POS"

The phone-ordering dashboard lists only the orders that need a person outside the normal POS
check:

| Card says | Do this |
|---|---|
| **The POS may or may not have this order** | The AI got no clear answer when it sent the order. Look for an AI phone order with that name (and the reference shown) on the POS. If it is there, check and send it. If not, enter it by hand. **Never ask the AI to resend.** Then press **Mark as handled**. |
| **Differs from what the caller agreed to** | Check it on the POS with the caller before sending it. |
| **Not sent to the POS** | The caller was transferred or hung up before agreeing. If they still want the order, enter it on the POS by hand, then close it here. |
| **Test call** | A test or simulated call. Do not make it. |

**Mark as handled** and **Reject** only close the card on this screen. They do not change anything
on the POS.

## Out of stock (86)

Mark the item out of stock on the POS. The AI reads availability from the POS menu and stops
offering it.

## Problems

| Problem | Do this |
|---|---|
| AI is saying something wrong or confusing callers | Red button. Tell the owner. |
| Dashboard won't load | Answer phones normally (they still ring). Turn the AI off from another device if you can. Tell the owner. |
| POS or its internet is down | The AI cannot place orders and hands callers to a person. Take orders the normal way. |
| Customer says the AI promised a price, time or discount | The AI is not allowed to promise those. Honor the store's normal policy and note it so the owner can review the call. |
| Refund or complaint | Handled by a person. The AI never takes payment or gives refunds. |
| Missed calls going up | Owner: check the Live tab (transfer failures, abandon rate). Consider setting the mode to `disabled`. |

## Data and privacy

- No card numbers by phone, ever. If a caller starts reading one, stop them. The AI is told to
  refuse.
- Transcripts and recordings are **off** until the owner and counsel approve California
  call-recording notices and a retention period.
- Customer details (name, phone, address, notes and the caller's words) are erased from this
  system 180 days after an order last changed, whatever its status. Staff notes are kept.
- A note or a name with a phone or card number in it is refused, so it never prints on a ticket.
- The owner reviews the **Audit** tab monthly: mode changes and settings changes.

## Start of shift

- [ ] Dashboard logged in on the counter tablet, sound alerts on.
- [ ] AI mode on AI controls matches today's plan.
- [ ] Out-of-stock items marked on the POS.
- [ ] Phone handsets ring normally.

## End of shift

- [ ] No AI orders left waiting on the POS.
- [ ] No cards left under "Check the POS" on the dashboard.

## Technical owner

| Task | Command |
|---|---|
| Full check | `bash scripts/check.sh` |
| Run the API locally | `.venv/bin/uvicorn --factory app.api.main:app_factory --port 8000` |
| Database migrations | `.venv/bin/alembic upgrade head` |
| Health check | `curl http://127.0.0.1:8000/api/health` |
| Voice worker (test number only) | `docs/TELEPHONY_SETUP.md` |
| Hosting, deploys, rollback | `docs/HOSTING.md` |

## Go-live decision (owner)

Answer real customers only when all of these are true:

- staging (step P7 in `docs/POS_INTEGRATION.md` §11) has passed with real speech;
- supervised live calls showed zero false confirmations and no silent wrong orders;
- the owner has set thresholds for order accuracy (the POS **AI calls** tab), transfer success,
  response time and cost per call, and they are met;
- the carrier rollback has been tested and staff have used the red button once in practice;
- the owner has signed off in writing.

Roll back at any time with the red button and the carrier sheet.
