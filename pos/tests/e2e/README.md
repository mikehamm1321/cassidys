# @cassidys/test-e2e

Playwright end-to-end flows

See `docs/BLUEPRINT.md` §7 for this module's role and dependency rules.

## Customer live check (M5-T02)

Uses pinned Playwright Core 1.65.0 and the already installed Microsoft Edge browser,
headless in a fresh browser context. No browser/driver download, personal profile,
Windows computer control or paid service is needed. This is the reusable alternative
to Fable's Claude desktop Chromium pane. See [Playwright's supported Edge channel](https://playwright.dev/docs/browsers#google-chrome--microsoft-edge).

Before a realtime run, stop stale dev hubs with `node scripts/dev/hub-processes.mjs --stop`,
then start exactly one `pnpm --filter @cassidys/app-api dev` and
`pnpm --filter @cassidys/app-pos dev`. Apply pending additive migrations first.
From the workspace root run:

```powershell
pnpm --filter @cassidys/test-e2e smoke:customers
```

The command requires development mode, a loopback `cassidys_dev` database and hub
port4000; browser requests are restricted to the local hub/POS origins. It obtains
a fresh pairing code, pairs a DEV terminal and uses the development owner PIN.
Creates labeled synthetic customer profiles and one draft; cancels only that draft
through the API on completion/failure, preserving customers and event history. It
never submits an order, prints, pays, imports real customer data or deletes data.

Covers inline create/edit, two addresses and non-primary selection preservation,
immutable order details, lost real save reply plus identical-key retry after reload,
offline detach/replay, and returning-customer attachment in two taps. It saves
`logs/customer-browser-report.json` and `logs/customer-{editor,ticket,retry,queued,lookup}.png`;
inspect these screenshots as well as the assertions. Guard unit tests run in the
normal suite; the live scenario is explicit because it needs the running dev hub.
