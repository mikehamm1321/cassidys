# Cashier browser tests

Tests that use the POS the way a person does: a real browser (the installed Microsoft
Edge, 1024×768, the terminal's size), a real hub and the real menu, with taps and a
keyboard. They catch what unit tests cannot: a screen that does not respond, a ticket
that does not add up, two copies of a line, a keyboard that types into nothing.

## Run it

From the workspace root, with the local Postgres running and `TEST_DATABASE_URL` set
(see dev-setup.md):

```bash
pnpm test:cashier
```

Options (after `--`): `--only <name>` runs one scenario (pairing always runs first),
`--seed <n>` and `--taps <n>` set the random-tap run, `--headed` shows the browser.

```bash
pnpm test:cashier -- --only monkey --seed 7 --taps 400
```

It takes about half a minute. Results: one line per scenario, `logs/cashier-report.json`,
and a full-page screenshot `logs/cashier-<scenario>.png` for anything that failed.

## What it touches

Nothing of yours. Each run resets its own database `cassidys_e2e_cashier` (local hosts
only), seeds Cassidy's menu, the dev staff and a pairing code, and starts its own hub on
port 4100, POS on port 5190 and admin on port 5194. The dev hub (4000), dev POS (5173) and dev database are
left alone and may keep running. The started processes get no Stripe keys and there are
no printers, so nothing is charged or printed; the browser may only reach ports 4100,
5190 and 5194. All three processes are stopped at the end.

## Scenarios

| Name | What a cashier does | What must be true |
|---|---|---|
| pair | Types the pairing code on the keyboard, taps a name, types the PIN | Paired and signed in (both used to ignore a keyboard) |
| pizza-flow | Pizza → Large → Combination → Ham → two → Done → Send | Line, line total and subtotal right; back to a new order |
| half-and-half | Medium, halves: Hawaiian + pepperoni left, Combination right | One line, "Pepperoni (left)", priced as the dearer half |
| edit-in-place | Adds a pizza, taps it on the ticket, changes the size | Only one row while editing; the line changes in place |
| required-choice | A 2 liter without a flavour, then Root Beer | Add stays off until a flavour; no "Regular" in the name |
| kitchen-words | Combination, no onion, extra pepperoni | "NO DICED ONION", "XTRA Pepperoni", each word once |
| time-clock | Opens Time clock, types the PIN, clocks in, takes a meal, ends it, clocks out | Each punch confirmed; back at sign-in; no staff session left |
| daily-close-correction | Manager corrects a completed counter receipt Cash→Credit→Cash; first success reply is lost | Same-key retry records once, original receipt/history and paid/completed state preserved, totals move exactly, cashier cannot see Daily close |
| monkey | Seeded random taps, mostly on the menu (like a hurried cashier) | No page errors, never stuck, the ticket always adds up |
| daily-close-final | Last scenario: resolves only this runner's synthetic work, confirms close, loses its first success reply, retries and reloads | One immutable saved report, exact request replay, frozen totals, new order refused after close; 1024×768 |

The random-tap run prints how many different buttons it reached and how many settled
tickets it checked; a run that never reaches a priced ticket fails, so it cannot pass by
wandering. A failure prints the seed and the last taps: rerun with that `--seed` to see it
again.

## When to run it

After any change to the order screen, the builder, the ticket, sign-in or pairing, and
before calling a POS milestone done. It is not in `pnpm check` (it needs Edge and starts
servers); ship notes should say when it ran.

## Proved

A planted bug, a line showing its unit price instead of its line total, fails
pizza-flow. A random run with the same bug passed, because none of its checks landed on a
line with quantity 2, which is why pizza-flow orders two. The random run is a net for
crashes and stuck screens more than a price check. kitchen-words and edit-in-place
cover the doubled kitchen words and the duplicate row found by hand the same night;
unit tests guard those too. On its first run the random run's ticket check raised a false
alarm: a line being changed still counts at its old price until Done. That state is now
skipped.
