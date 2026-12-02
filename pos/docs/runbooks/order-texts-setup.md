# Order texts

When a customer orders on the website and ticks "Text me when the shop accepts or cancels my order",
the hub sends one short text once a person at the shop has decided: the order was taken
(with its number and amount), or staff cancelled it. At most 3 texts a day go to one number. The texts go through Twilio (owner's choice, Q-65). Until every step below is done,
nothing is sent to anyone.

**Steps marked OWNER ONLY** involve the shop's money, its legal details or its secrets. Only
the owner (or someone the owner sits with) does them. Nobody else, and no AI helper, creates
the account, types in the keys or pays for anything.

## 1. Twilio account (OWNER ONLY)

1. Go to twilio.com and sign up in the shop's name, with an email the shop will keep.
2. Turn on two-step sign-in for the account.
3. Upgrade from the free trial and add a payment method. Costs, roughly: about $1 a month
   for a local number, under a cent per text, plus the carrier registration fees in step 2.
   Check Twilio's current prices before you agree.

## 2. Register the shop for business texting: A2P 10DLC (OWNER ONLY)

US phone companies block texts from businesses that are not registered. Start this first:
approval takes from a few days to a few weeks.

1. In the Twilio Console, open **Messaging → Regulatory Compliance** (A2P 10DLC).
2. Register the **brand**: the shop's legal name, address, and its EIN (tax number) as they
   appear on the IRS paperwork. They must match exactly.
3. Register a **campaign**. Use case: order notifications. Describe it plainly: "One text per
   web order, only to customers who tick a box asking for it, saying the order was accepted
   or could not be taken." Sample message:
   `Cassidy's Pizza: order #12 is in. Pay $18.42 at pickup.`
   Opt-in: "The customer ticks 'Text me when the shop accepts or cancels my order' on the order page."
   Opt-out: "Reply STOP." Twilio answers STOP and HELP itself.
4. Wait for both to be approved. Twilio emails you.

## 3. A phone number (OWNER ONLY)

1. **Phone Numbers → Buy a number**: a local number with SMS.
2. Attach it to the approved campaign (Twilio does this through a **Messaging Service**; the
   console walks you through it).
3. Write down either the number (like `+18315550100`) or the messaging service id (starts
   with `MG`). You need one of them, not both.

## 4. An API key (OWNER ONLY)

Use an API key, never the account's main "Auth Token".

1. **Account → API keys & tokens → Create API key**, type **Standard**, name it
   "Cassidy's hub".
2. Twilio shows the key's **SID** (starts with `SK`) and its **Secret** once. Do not copy them
   into an email, a chat, a document or a photo.
3. Also note the **Account SID** (starts with `AC`) from the console's front page.

## 5. Put the settings on the hub (OWNER ONLY, at the hub)

Sit at the hub PC and open its `.env` file (the one next to the installed hub; only
Administrators can open it). Add these lines, with your own values, then save:

```
CUSTOMER_MESSAGES_PROVIDER=twilio
TWILIO_ACCOUNT_SID=AC...
TWILIO_API_KEY_SID=SK...
TWILIO_API_KEY_SECRET=...
TWILIO_FROM=+1...
```

Use `TWILIO_MESSAGING_SERVICE_SID=MG...` instead of `TWILIO_FROM` if you chose the messaging
service. Restart the hub.

If something is missing or mistyped, the hub refuses to start and its log names the setting
(never its value). Fix the line and restart. To stop all texts at once, set
`CUSTOMER_MESSAGES_PROVIDER=none` and restart.

`STORE_PHONE` in the same file is the number the "could not take your order" text tells
customers to call; set it if it is not there yet.

## 6. Switch order texts on (owner)

Having Twilio set up sends nothing by itself. The shop's own switch must also be on:
**Settings → Order texts** in the back office, owner only. (That switch is still being
added; until it is, ask the person who looks after the hub.) Turn it off any time to stop new
texts (a text already queued may still go out within the next 15 minutes; to stop everything at
once, use `CUSTOMER_MESSAGES_PROVIDER=none` as in step 5).

## 7. A test order

1. On your own phone, place a web order and tick "Text me when the shop accepts or cancels my order".
2. Accept it on the POS.
3. Within a minute your phone gets the text. Reply STOP: Twilio confirms you are
   unsubscribed. Place another order with the same number: no text arrives (the hub records
   it as `TWILIO_UNSUBSCRIBED`). Reply START to subscribe again.

If no text arrives, the hub log shows a short code for that message, never the number:

| Code | Meaning | What to do |
|---|---|---|
| `TWILIO_AUTH_FAILED` | The key or secret is wrong or was deleted | Step 4 again, then step 5 |
| `TWILIO_SENDER_REFUSED` | The number is not this account's SMS number | Check `TWILIO_FROM` |
| `TWILIO_SENDER_UNREGISTERED` | Registration (step 2) is not finished | Wait for approval |
| `TWILIO_UNSUBSCRIBED` | That customer replied STOP | Nothing; it is their choice |
| `TWILIO_INVALID_NUMBER`, `TWILIO_NOT_MOBILE` | The number cannot get texts | Nothing |
| `TWILIO_RATE_LIMITED`, `TWILIO_UNAVAILABLE`, `TWILIO_TIMEOUT` | Twilio answered that it is busy | Nothing; the hub tries again for up to 15 minutes |
| `TWILIO_TIMEOUT_OUTCOME_UNKNOWN`, `TWILIO_NETWORK_OUTCOME_UNKNOWN` | No full answer came back within 15 seconds (or it stopped halfway), so nobody knows whether the text went | Nothing; it is not sent again, so the customer never gets it twice. Their order page still shows the answer |
| `OUTCOME_UNKNOWN` | The hub gave up on a send after 20 seconds, or the hub stopped in the middle of a send (found two minutes later) | Nothing; it is not sent again, for the same reason. If it keeps happening, check the hub's internet connection |
| `PHONE_DAILY_LIMIT` | That number already had 3 texts from the shop in the last 24 hours | Nothing; no text is queued (no row is written), so the shop cannot be used to pester a number |

No text at all is also expected when the order was refused by the hub on its own (not
confirmed in time, a price changed, not available, delivery off, closed): only an order a
person at the shop accepted or cancelled is texted.

## Privacy

Twilio receives the customer's phone number and the text (order number, amount, the shop's
name and phone; never a name, an address or what was ordered). See
`docs/security/PRIVACY.md`.
