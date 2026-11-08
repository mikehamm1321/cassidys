# @cassidys/app-kds

Station-based kitchen display (M4-T09). Run `pnpm --filter @cassidys/app-kds dev`
on port 5176 alongside the hub on 4000; `/v1` and WebSockets proxy to the hub.
Pair using `pnpm hub:pair`, then sign in with a staff PIN. Device credentials persist
locally; staff credentials are per tab, with the hub-provided idle lock.

The hub supplies enabled stations, immutable price-free ticket instructions, latest
revisions and all-day counts. Choose a station; active work and recent cancellations
stay visible, and Finished shows completed tickets from the last 24 hours. MODIFIED
tickets show changed/removed work plus current instructions. Complimentary items
are labeled as order context, not added to station all-day counts. A capped queue
explicitly warns that counts are partial. The app never prices orders.

Start/Bump/Recall require KITCHEN_BUMP. Arrows select and focus a ticket; Enter bumps
the selected active ticket, R recalls a selected finished ticket. Inputs and the
scrollable instruction region retain their normal keys; focused buttons retain Enter.
Touch targets are at least 56px. Details scroll within cards so actions stay visible.
Age uses hub time plus elapsed client time, with text alongside color. Display-only
thresholds default to 10/20 minutes and can be set with VITE_KDS_WARN_MINUTES and
VITE_KDS_LATE_MINUTES (positive minutes; late cannot precede warn).

Station WebSocket events/resync/reconnect trigger REST refresh; a 10-second poll is
the fallback. Hub loss retains the loaded queue and holds new actions. A pending
action is written to localStorage per employee **before** POST and retains its
original key, ticket version and action through reload, ambiguous replies or sign-in
expiry. Retry confirms that same action; tickets do not disappear optimistically.
Definitive conflicts refresh the queue. Storage failure prevents sending. The hub
owns concurrency, permissions, events and durable deduplication. KDS bumps do not
automatically mark the whole order READY; station policy remains Q-16.

Verification: 19 app tests plus PostgreSQL/HTTP/realtime tests in database/API.
Live two-station check covered independent bumps, keyboard recall/Enter, updates,
cancellation, idle lock, cashier read-only access and hub outage/recovery at 1024×768.
Temporary DEV station fixtures were disabled; no real printer/routing was configured.
Reloading while the hub is down requires sign-in after recovery; this version does
not persist a readable queue across reload. Pending commands do persist. Physical
bump-bar hardware and actual kitchen routing remain owner/hardware verification.
