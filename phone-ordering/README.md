# Cassidy's AI phone ordering

An AI that answers Cassidy's Pizza phone orders (Watsonville, CA) alongside the staff. It takes
carryout orders and sends each one to Cassidy's POS ("the hub") as a priced draft. A person checks
every order on the POS and sends it to the kitchen. The caller hears "Your order has been sent to
the team for confirmation", never that it is confirmed.

**Status (2026-11-19): not live with customers.** Start with `docs/PROJECT_STATE.md`.

## What does what

| Path | What |
|---|---|
| `app/hub/` | Hub client, menu schema cache, cart builder, call flow against the hub (`POS_MODE=hub`) |
| `app/service.py` | Call sessions, tool dispatch, consent check, kill switch, staff actions, metrics |
| `app/orders/` | Order draft model and state machine (`customer_message()` is the only status wording) |
| `app/agent/` | Tool schemas, prompts, scripted-call simulator |
| `app/api/main.py` | FastAPI: agent, staff and admin endpoints; serves the dashboard |
| `app/voice/` | LiveKit Agents worker (Deepgram STT, Claude, ElevenLabs TTS) |
| `dashboard/` | React + TypeScript staff dashboard |
| `config/order_playbook_hub.md` | The playbook the AI reads on every call (owner-editable) |
| `scenarios/hub/` | Scripted calls replayed from recordings of a real hub |
| `deploy/voice/` | LiveKit Cloud build folder for the worker |
| `docs/` | State, POS integration reference, architecture, hosting, runbook, telephony |

The POS repository is the authority for the menu, prices, tax and the order. This repo never
computes a price. The contract is in `docs/POS_INTEGRATION.md`.

## Quick start (Python 3.12+, Node 20+)

```bash
python3 -m venv .venv && .venv/bin/pip install -e ".[dev]" -r app/voice/requirements-voice.txt
cd dashboard && npm install && cd ..
bash scripts/check.sh      # pytest (voice worker included), scripted hub calls, dashboard build
```

Tests need no hub and no keys: hub answers are replayed from `tests/fixtures/hub/` and
`scenarios/hub/recordings/`.

To run against a development hub, copy `.env.example` to `.env` and set `POS_MODE=hub`,
`HUB_BASE_URL` and `HUB_API_KEY` (see `docs/POS_INTEGRATION.md` §6 and §8).

Postgres: `docker compose up`, or set `DATABASE_URL` and run `.venv/bin/alembic upgrade head`.
Without `DATABASE_URL` the backend uses SQLite in `data/local.db`.

## Safety rules enforced in code

- The LLM can only call typed tools. The backend and the hub decide what is valid.
- Every price and total comes from a hub quote, in integer cents.
- No order is submitted without a replay token plus the caller's words of consent.
- An order that may or may not have reached the hub is locked and shown to staff as "check the
  POS". It is never resent with a different cart.
- Test, shadow and simulated calls never create an order on the hub unless `HUB_TEST_ORDERS=true`
  (development hubs only).
- No card numbers are taken. Payment is at pickup. The AI cannot apply discounts or coupons.
- Any staff member can turn the AI off instantly from the dashboard.
