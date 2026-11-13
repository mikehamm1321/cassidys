# Try Cassidy's POS on this PC

How to start what is built so far and click through it. Everything runs locally. Cards are
charged on the shop's own Echelon terminals, so the POS only records **Cash** or **Credit**
(ADR-0014); there is no card reader to try.

## The easy way: one click

Double-click **Cassidy's POS** on the desktop (Docker Desktop must be running). It asks
nothing: it starts the database, gets the screens ready, starts one hub that serves every
screen, as the shop's hub does, and opens the POS at its sign-in screen. A browser the hub has
not seen is paired by itself (the launcher hands the POS a one-time code).

No shortcut yet, or the project folder moved? Run `node scripts/home/start.mjs --shortcut`
once, or double-click **Start-Cassidys-POS.cmd** in the project folder (the same thing).

| Screen | Address |
|---|---|
| POS (counter) | http://localhost:4000/pos/ |
| Kitchen display | http://localhost:4000/kds/ |
| Admin (menu, staff) | http://localhost:4000/admin/ |
| Driver | http://localhost:4000/driver/ |

The hub keeps running after the window closes; **Stop-Cassidys-POS.cmd** turns it off. Click
the shortcut again after the code has changed: it rebuilds what changed.

No screen asks for a pairing code:

- **Back office:** signed in to the POS as the owner, press **Back office** on the main menu
  (or one of the shortcuts under it). It opens paired and already signed in as you: one PIN
  for both. Signing out of either one signs out of both.
- **Kitchen and driver:** `Start-Cassidys-POS.cmd --screen kds` or `--screen driver` (also
  `--screen admin`) opens that screen paired.

Dev sign-in PINs: owner `1234`, cashier `2345`, manager `3456`. Then go to "Things to try"
below. The hub's log is `logs/home-hub.log`.

The rest of sections 1 and 2 is the developer way (each screen reloads as its code changes).

## 1. Start the database and the hub

```powershell
docker start cassidys-postgres          # the PostgreSQL container
pnpm db:migrate                         # applies any new migrations (safe to repeat)
node scripts/dev/hub-processes.mjs --stop   # stops an old hub, if one is left over
pnpm --filter @cassidys/app-api dev     # the hub on http://localhost:4000
```

Check it: open http://localhost:4000/v1/health (expect `"status":"ok"`).

## 2. Open the screens (each in its own terminal)

| Screen | Command | Address |
|---|---|---|
| POS (counter) | `pnpm --filter @cassidys/app-pos dev` | http://localhost:5173 |
| Admin (menu, staff) | `pnpm --filter @cassidys/app-admin dev` | http://localhost:5174 |
| Kitchen display | `pnpm --filter @cassidys/app-kds dev` | http://localhost:5176 |
| Driver | `pnpm --filter @cassidys/app-driver dev` | http://localhost:5177 |

The first time, the POS asks to be paired: run `pnpm hub:pair` and type the six-digit
code. Dev sign-in PINs: owner `1234`, cashier `2345`, manager `3456`.

## 3. Things to try

- **Take an order:** pick **Pickup** or **Delivery**, add items (sizes, toppings, halves), add a
  customer, **Send to kitchen**. Watch it arrive on the kitchen display.
- **Record a payment:** on an order press **Pay** (or **Send & pay**), then under Cash press
  **Exact** (the amount) or **Other amount**, or under Credit card press **Credit** for a card
  charged on the shop's terminal.
- **Open orders board (F9):** press **Open orders**, filter by status, type and time, open an
  order, change it, cancel it (a manager PIN is asked when needed).
- **Manager approvals:** as the cashier, give a discount over 10% or void a sent line;
  the owner's PIN approves that one change.
- **Drivers (F4):** press **Driver shifts** to clock a driver in, then at the end **Cash
  collection and settlement** to settle (docs/runbooks/end-of-day.md).
- **Close the day:** in the admin, **Card settlement** and **Daily close**
  (docs/runbooks/end-of-day.md).
- **AI phone orders:** create a test key with `pnpm hub:key create ai-orders "Test agent"` (it prints the key once; keep it private), then send a quote
  or an order to `/v1/integrations/ai-orders` (docs/specifications/AI_ORDERS.md). The POS
  start screen shows "1 AI phone order is waiting for a check"; open it with Open AI orders, check it with the
  caller details and send it. Revoke the key afterwards (`pnpm hub:key list`, then `pnpm hub:key revoke <id>`).

## 4. Run the automated checks

```powershell
pnpm check                              # lint, types, every test, boundaries
node scripts/dev/check-pkg.mjs app-pos  # one package, short summary
```
