# M3 demo — taking an order on two terminals

Use the development database and development terminals only. This is an order-taking
demo: **Send to kitchen records the order; paper printing and KDS arrive in M4.**
Payments arrive in M6. The menu uses the owner's research, with unresolved policy
marked placeholder. Do not run this against the shop or collect money.

## Set up once

On the development hub PC, from `C:\Dev\cassidys-pos`:

1. Start the existing development PostgreSQL service/container. Follow
   [dev setup](../runbooks/dev-setup.md) if this is a fresh checkout.
2. Inspect Node processes and stop any old **Cassidy's API** processes before
   starting one hub (HANDOFF §4 / T-03). Do not stop unrelated Node apps. Two API
   processes using one database can split realtime delivery.
3. Run `pnpm db:status`, then `pnpm db:migrate` if migrations are pending.
   On a fresh development database only, run `pnpm db:seed`; it supplies the menu
   and dev staff. An existing database needs no reset or reseed.
4. In a terminal run `pnpm --filter @cassidys/app-api start` (port 4000).
5. In another terminal run `pnpm --filter @cassidys/app-pos dev --host 127.0.0.1`
   (port 5173). Run both servers where the browser can reach the host loopback;
   a sandbox-isolated server can appear healthy but time out from the desktop browser.
6. Run `pnpm hub:pair` for a short-lived pairing code. Pair each terminal when asked;
   generate a new code for the second terminal. Dev owner PIN: `1234`; dev cashier:
   `2345`. These are test credentials, never production credentials.

### Two terminals on this PC

Open `http://localhost:5173` for terminal A and `http://127.0.0.1:5173` for terminal B.
These distinct origins have separate device credentials and outboxes. Two ordinary
tabs at the **same** origin share local storage and are not two independent terminals.
Sign in as Owner on A and Cashier on B. Both talk to the same hub.

### Two physical computers

Use two development computers with the same checkout and dependencies. Keep the
hub/database running only on A. On B, run the POS locally with the command above,
and forward B's localhost port 4000 to A's localhost port 4000 through an **already
configured, authorized SSH connection**:

```powershell
ssh -N -L 4000:127.0.0.1:4000 <dev-user>@<dev-hub-host>
```

Leave that connection open. On each computer open `http://localhost:5173`, pair,
and sign in. B's Vite proxy reaches the same hub through the tunnel; no second API
or database is started. If SSH access is not already configured, use the two-origin
demo above until a trusted development connection is arranged. Do not expose the
database or disable a firewall. Plain HTTP at a LAN IP is not an equivalent setup:
the browser needs a secure context for `crypto.randomUUID()`.

## 1. The owner's split-pizza example

1. On A, press **F9** to open the orders board.
2. On B, choose **Pickup** (**F6**), then **Cheese Pizza**.
3. In the pizza builder leave **Large**, choose **Halves**, select the left section
   and **Combination**, then the right section and **Cheese Pizza** with **Pepperoni**.
4. Wait for the hub's price: **$34.29**. Press **Done** (or Enter in the builder).
5. The ticket should show **$34.29 subtotal + $3.34 tax = $37.63**, and **1 free ranch**.
   This is example 1 in the owner's menu document, using the configured 9.75% tax.
6. Press **Ctrl+S**. Note the assigned order number and the “sent” message.
7. A's board should show that numbered order without a manual refresh. Open it
   and compare the pizza sections and total. The 30-second poll is a fallback;
   a row appearing only after that interval is not evidence of realtime working.

## 2. Quantity and keyboard check

1. On B start another Pickup. Press **F3** for Appetizers.
2. Type **2**. The “Next item quantity” indicator should read 2.
3. Tab until **Bread Sticks** has focus; press **Enter** once. Expect one ticket line
   with quantity 2, hub subtotal **$16.98**, tax **$1.66**, total **$18.64**. Next-item
   quantity returns to 1. Holding Enter must not add more lines.
4. Type **3**, then tap **Buffalo Wings, 10 pc**. Its options sheet should say
   “Quantity: 3.” Cancel the sheet if you do not want to add it.
5. Press **F1**, type **2**, and open Cheese Pizza. The builder should start at 2.
   Press Escape: only the builder closes; the bread sticks remain on the order.
6. Press Ctrl+S to send the bread sticks. A should see the new order once.

Shortcut reference:

| Screen | Keys | Result |
|---|---|---|
| Order type | F5 / F6 / F7 / F8 | Delivery / Pickup / Dine-in / Future |
| Order type or board | F9 | Open/leave board |
| Order entry | F1–F8 | Visible menu categories in order |
| Order entry | Digits | Next item's quantity, 1–99; digits within one second combine |
| Order entry | Tab, then Enter | Add the focused item, or open its options/builder |
| Order entry | Ctrl+S (also Cmd+S) | Send a nonempty draft |
| Order entry | Escape | Clear pending quantity first; otherwise discard/back |
| Builder | Digits / Enter / Escape | Quantity / Done after quote / Cancel |
| Sheets | Tab / Enter / Escape | Move focus / activate focused button / close sheet |
| Payment (M6) | Ctrl+P | Deferred; no payment flow exists yet |

Delivery currently reports that a zone is required; zones arrive in M5 (Q-06).
Dine-in asks for a table. Future asks for a date/time and is accepted without
immediate firing; the scheduling worker arrives in M4-T10.

## 3. Edit, permissions and retrieve

1. On B open the board, open the bread-stick order, and choose **Edit order**.
2. Tap its line and use **One more**. The hub returns a new revision and A sees it.
3. Open **Order note**, enter `Demo — call on arrival`, and save. A should see the note.
4. As Cashier, remove the sent line. The manager approval sheet should appear.
   Enter the dev Owner PIN; the line disappears only after approval.
5. Choose **Cancel order**, pick **Duplicate order**, and confirm with the manager
   PIN. The order leaves Open and remains retrievable under Cancelled, with its
   history retained. Use only the demo order just created.
6. On A (Owner), open the split pizza and use **Ready**, then **Picked up**. Cashier
   lacks the kitchen-bump permission and cannot perform Ready. It remains unpaid;
   **Complete** is refused until a payment exists (M6).

For a deliberate conflict, open one draft on both terminals and change the same
revision at nearly the same time. One change wins; the other terminal must reload
and say the order changed elsewhere. Reapply the intended change after reviewing
the fresh ticket. A conflict must never silently replace the winning change.

## 4. Hub-down drill

1. Keep both terminals signed in. On B start a Pickup and add one priced item.
2. Stop **only the dev API** with Ctrl+C in its terminal. Keep PostgreSQL and Vite up.
3. Add Bread Sticks, then send. Expect an unpriced line (“—”), no guessed total,
   a queue count, and **“Saved on this terminal, not yet sent to the kitchen.”**
4. Reload B while still in the same browser/origin. Queued changes must survive.
   Do not clear site data. Reloading while the hub is down can return to sign-in;
   sign back in after the hub returns. The queue remains saved through that transition.
5. Restart exactly one API with the same command/database. Within a health-probe
   interval (normally 10 seconds), the queue drains in order and the hub prices it.
6. A should see **one** numbered order with both lines. Refreshing/reopening B must
   not create another order. For event/idempotency evidence, run the outbox and API
   tests; visual presence alone cannot prove there were no duplicated events.

More detail: [hub failure runbook](../runbooks/hub-failure.md). A dead Vite upstream can
show an amber 502 rather than red; the queue behavior is the same.

## Evidence to record

Record date, commit, browser versions, terminal origins/machines, order numbers,
displayed totals, whether updates arrived without refresh, and the queue count
before/after restart. Keep credentials out of screenshots and logs. If a step fails,
record the failure in PROGRESS; do not describe that step as verified.

Session 4 live rehearsal (2026-11-07): in-app Chromium, two origins, 1024×768.
Owner A was 127.0.0.1 and Cashier B localhost (the origin labels above are interchangeable).
Orders #7 (quantity-two bread sticks, $18.64), #8 (split pizza, $37.63, one ranch),
and #9 (outage/reload/replay, two lines, $18.64) verified. Owner Ready on #9 appeared
on B in 137 ms without refresh. A had idle-locked before #8 was sent, so #8's later
appearance is retrieval evidence, not a realtime timing result. Sent-line removal
and manager cancel were verified in session 3; not repeated in this rehearsal.
Browser version was not captured. This is not a physical-terminal latency benchmark.
