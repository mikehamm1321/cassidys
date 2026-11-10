# Runbook: installing the shop hub (M10-T03)

For the person setting up the hub mini PC. Installing at the shop is a human gate (H-PROD):
the owner decides when. This page grows as M10-T03 is built; what is not built yet is marked.

## What the hub runs

One Node.js process (`apps/api`) on the hub serves everything the shop's screens need from one
address:

| Address | What |
|---|---|
| `https://<hub>/pos/` | the POS terminals |
| `https://<hub>/kds/` | the kitchen screens |
| `https://<hub>/admin/` | the admin (menu, reports, customers) |
| `https://<hub>/driver/` | the driver app |
| `https://<hub>/v1/…` | the API and the live feed (WebSocket) |

`https://<hub>/` goes to the POS. Settings in `.env` (see `.env.example`):

- `APPS_ROOT`: the release folder holding `apps/<app>/dist` (built with `pnpm build`).
- `HTTPS_PFX_FILE` and `HTTPS_PFX_PASSPHRASE_FILE`: the hub certificate and the file holding its
  passphrase, both readable by the hub's account only. Without them the hub serves plain HTTP
  and warns at start (PINs cross the network unencrypted: staff-only wired network only).
- `PRIVACY_REGISTER_FILE`: next to the backups (privacy, ADR-0013).
- `INTERNET_CHECK_URL`: leave unset (the card company's address) unless told otherwise.

## First-time setup (once, with the database migrated)

```
pnpm db:migrate
pnpm hub:setup location --name "Cassidy's Pizza" --timezone America/Los_Angeles --cutoff 04:00
pnpm hub:setup owner --name "<owner's name>"
pnpm hub:setup printers --file printers.json
```

- **location** creates the shop's record with `LOCATION_ID` from `.env`; run again, it changes
  nothing.
- **owner** asks for the owner's PIN twice, never shown: run it in PowerShell or Command Prompt
  (Git Bash would show the digits, so it refuses there; a script may pipe the PIN with
  `--pin-stdin`). It says which shop it is for. 4 to 6 digits; obvious PINs are refused (a repeated
  digit, a run like 1234, 1212, 1122, 2580 and similar), and so is a PIN another active employee
  uses (sign-in is by PIN alone). It refuses if the shop already has an active owner: everyone
  else is added by the owner in the app. With no active owner left, it is also the way back in
  for whoever has the hub's database password.
- **printers** loads the printers and kitchen stations (there is no settings screen yet):

```json
{
  "printers": [
    { "name": "Kitchen", "profile": "escpos", "transport": "TCP", "host": "192.168.1.50" },
    { "name": "Counter", "profile": "star-line", "transport": "WINDOWS", "queueName": "Star TSP100" }
  ],
  "stations": [
    { "name": "Pizza line", "mode": "BOTH", "printer": "Kitchen", "backup": "Counter",
      "routes": [{ "type": "ALL" }] }
  ]
}
```

  Profiles: `escpos`, `star-line`, `starprnt`, `star-graphic`. Station modes: `PAPER`, `KDS`,
  `BOTH`. Routes: `ALL`, or `CATEGORY` / `ITEM` with the menu id. Run it again after a change:
  entries are matched by name, updated or added, never deleted; a station's routes become
  exactly the file's (others are switched off). Loopback, link-local and multicast addresses
  and network-share queue names (`\\server\queue`) are refused: use the printer's own address
  or its local Windows queue.

## Not built yet (M10-T03c, M10-T03d)

- The installer script: prerequisites, `.env`, the certificate and its root on the terminals,
  start at boot and restart on failure, the backup and monitor schedules, BitLocker check.
- Upgrade and rollback.
