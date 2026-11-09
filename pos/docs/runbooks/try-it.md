# Try Cassidy's POS on this PC

How to start what is built so far and click through it. Everything runs locally; card
payments use the Stripe TEST sandbox only.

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
code. Dev sign-in PINs: owner `1234`, cashier `2345`.

## 3. Things to try

- **Take an order:** pick Pickup or Delivery, add items (sizes, toppings, halves), add a
  customer, Send to kitchen. Watch it arrive on the kitchen display.
- **Open orders board (F9):** filter by status, open an order, change it, cancel it (a
  manager PIN is asked when needed).
- **Manager approvals:** as the cashier, give a discount over 10% or void a sent line;
  the owner's PIN approves that one change.
- **Card payments (Stripe TEST sandbox):** start the hub with the sandbox settings from
  docs/runbooks/stripe-sandbox-setup.md, choose Card on an order, then run
  `pnpm --filter @cassidys/app-api sandbox:tap -- --confirm-sandbox` to tap the
  simulated reader.
- **AI phone orders:** create a test key with `pnpm hub:key create ai-orders "Test agent"` (it prints the key once; keep it private), then send a quote
  or an order to `/v1/integrations/ai-orders` (docs/specifications/AI_ORDERS.md). The POS
  start screen shows "1 AI phone order is waiting for a check"; open it with Open AI orders, check it with the
  caller details and send it. Revoke the key afterwards (`pnpm hub:key list`, then `pnpm hub:key revoke <id>`).

## 4. Run the automated checks

```powershell
pnpm check                              # lint, types, every test, boundaries
node scripts/dev/check-pkg.mjs app-pos  # one package, short summary
```
