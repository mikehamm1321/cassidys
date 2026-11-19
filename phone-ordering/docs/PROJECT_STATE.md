# Project state (as of 2026-11-19)

The entry point for a new session: what the system is, what is live, how it is configured, where
secrets live and what is still open. Read `docs/POS_INTEGRATION.md` next; it is the reference for
everything that touches Cassidy's POS.

An earlier build for a previous point of sale was removed on 2026-11-19. Only the hub path remains.

## 1. What it is

An AI that answers Cassidy's Pizza phone orders (Watsonville, CA) alongside the staff.

- The caller talks to a LiveKit voice worker (`app/voice/`). The worker calls typed tools on the
  backend (`app/api/`, `app/service.py`).
- The backend reads the menu from Cassidy's POS hub, prices every change with a hub quote, and on
  the caller's "yes" creates the order on the hub (`app/hub/`).
- The order arrives on the POS as an AI phone draft. A person checks it there and sends it to the
  kitchen. Nothing reaches the kitchen by itself.
- The caller hears "Your order has been sent to the team for confirmation." Never "confirmed".
- The staff dashboard (`dashboard/`) shows calls, the kill switch, AI modes, and any order the POS
  may not have ("Check the POS").

## 2. What is live and what is not

| Piece | State |
|---|---|
| Hub mode (`app/hub/`, `config/order_playbook_hub.md`, dashboard hub screens) | Built and tested (`bash scripts/check.sh`) |
| One scripted call through the relay to a development hub | Done by hand on 2026-11-16: the order arrived as an AI phone draft at the quoted total; with the hub stopped the caller was told nothing was placed |
| Relay (the POS's hosted ordering service, POS task M7-T13) | Built in the POS repo, **not deployed** |
| A call with a real model or real speech in hub mode | **Not run** |
| Staging, step P7 of `docs/POS_INTEGRATION.md` §11 | **Not done**: hosted agent → relay → hub with a test key, test calls, POS banner and ticket checked |
| Hosted backend on Vercel | Runs an older deployment. Its environment has no `POS_MODE` or `HUB_*` variables yet (checked 2026-11-19) |
| Hosted voice worker on LiveKit Cloud | Deployed earlier; points at the hosted backend |
| Production phone number | Never re-routed. Only a test number reaches the AI |

## 3. Where it runs

| Piece | Where |
|---|---|
| Test phone number | Twilio, Elastic SIP trunk to LiveKit (`docs/TELEPHONY_SETUP.md`) |
| Voice line and audio | LiveKit Cloud project; inbound trunk and an individual dispatch rule to agent `cassidys-phone` |
| Voice worker | LiveKit Cloud agent; ids in `deploy/voice/livekit.toml`. Build folder `deploy/voice/` |
| Backend and dashboard | Vercel project `cassidys-phone-ordering` (`pyproject.toml` `[tool.vercel]`, entry `app/vercel_app.py`) |
| Database | Neon Postgres through the Vercel Marketplace (`DATABASE_URL`) |
| Daily retention job | Vercel cron `/api/cron/retention` at 11:00 UTC (`vercel.json`): erases customer details on finished orders after `DATA_RETENTION_DAYS` (180) |
| Cassidy's POS hub | A PC in the shop. Never reachable from the internet; it calls out to the relay |

Operations: `docs/HOSTING.md`. Staff runbook: `docs/OPERATOR_RUNBOOK.md`.

## 4. Configuration for hub mode

Set in `.env` locally or in the host's environment (`app/config.py`):

```
POS_MODE=hub
HUB_BASE_URL=                  # http://localhost:4000 for a development hub; the relay URL when hosted
HUB_API_KEY=                   # secret: a hub cpk_ key (scope ai-orders) or the relay's agent key
HUB_TIMEOUT_SECONDS=4
HUB_CREATE_TIMEOUT_SECONDS=10
HUB_TEST_ORDERS=false          # true only against a development hub
AI_MODE=test_only
```

The backend refuses to switch to hub mode until the URL and key are set. With `HUB_TEST_ORDERS`
off, test, shadow and simulated calls run the whole flow, hub quotes included, and stop before the
create.

Before hosting: the submit tool can take about 20 seconds through the relay. The worker waits 25
seconds for it (`app/voice/backend_client.py`). The Vercel function time limit must be 30 seconds
or more. `vercel.json` does not set one today.

## 5. Secrets (names only)

| Where | Holds |
|---|---|
| `.env` (local, gitignored) | Local development and worker keys |
| `.env.hosting` (owner's computer, gitignored) | The hosted role tokens and `CRON_SECRET`; `scripts/staff_login.py` edits it |
| `.env.livekit` (owner's computer, gitignored) | The worker's secrets file, uploaded with `lk agent update-secrets` |
| Vercel project environment | `AGENT_API_TOKENS`, `STAFF_API_TOKENS`, `ADMIN_API_TOKENS`, `CRON_SECRET`, `ENVIRONMENT`, `AI_MODE`, `SALES_TAX_PERCENT`, Neon's `DATABASE_URL` and `POSTGRES_*`/`PG*`. To add for hub mode: `POS_MODE`, `HUB_BASE_URL`, `HUB_API_KEY` |
| LiveKit Cloud agent secrets | `BACKEND_URL`, `AGENT_API_TOKEN`, `ANTHROPIC_API_KEY`, `DEEPGRAM_API_KEY`, `CARTESIA_API_KEY` or `ELEVEN_API_KEY`, model and voice settings, `HUMAN_TRANSFER_NUMBER` |

The hosted Vercel environment still holds three variables of the removed build (checked
2026-11-19). When hub mode is deployed, remove every application variable that `.env.example` no
longer lists (Neon's own `POSTGRES_*`, `PG*` and `*NEON*` variables stay).

Hosted dashboard login: the token after `owner:` (admin) or `frontcounter:` (staff) in
`.env.hosting`. Per-person logins: `.venv/bin/python scripts/staff_login.py add <name> [--admin]`,
then redeploy.

## 6. Owner rules that apply

- **Carryout only by the AI.** The hub refuses dine in and delivery for AI orders. The agent offers
  carryout or a team member and never implies delivery can be arranged.
- **Greeting** (`hub_greeting` in `app/config.py`, a draft until the owner approves the wording;
  `GREETING_OWNER_APPROVED`): "Thank you for choosing Cassidy's Pizza, this is an automated
  assistant ready to take your carryout order. What can I get started for you?"
- **Staff confirmation.** Every AI order is a draft on the POS until a person sends it.
- **Service style.** Polite; repeat back each detail as it is given; full read-back once at the end;
  offer a team member when stuck. Playbook: `config/order_playbook_hub.md`.
- **Menu and prices** come only from the POS. Splits (halves, thirds, quarters; no splits on a
  personal), split pricing, free ranch and tax (9.75%) are the hub's. The agent says only numbers a
  quote gave it, as estimates while the hub menu is marked placeholder.
- **Free ranch** (computed by the hub; the agent reads the count back): 1 per order with any pizza,
  plus 2 per 10 wings or large garlic twists, plus 1 per 5 wings or small garlic twists. "No ranch"
  is a real order setting (`no_ranch`), offered when the order is complete.
- **Wings:** one flavor (spicy); regular, no sauce, or sauce on the side.
- **Not sold by phone:** beer, wine, gift certificates, merchandise, slices, coupons, discounts,
  lunch specials.
- **No card numbers.** Payment at pickup.
- **Transcripts and recordings off** (`STORE_TRANSCRIPTS=false`) until the California notice is
  approved.

**Models and voices:** worker default LLM `claude-haiku-5-5` (`LLM_MODEL`), effort `low`. The
hosted worker was last recorded as set to `claude-sonnet-5-5` (the owner found Haiku robotic).
STT Deepgram nova-3 multilingual. TTS Cartesia by default, ElevenLabs with `TTS_PROVIDER=elevenlabs`.

## 7. Open items

- Deploy the relay; set the hosted backend to hub mode (§4, §5); raise the Vercel function limit.
- Step P7: staging calls through the relay, with a real model and real speech, before any real
  caller. Then tick POS M7-T09 and answer POS Q-12 in the POS repo.
- `scenarios/livekit/core.yaml` (LiveKit simulations) was checked against a development hub on
  2026-11-19: its totals are the hub's, and the dine-in call now expects carryout to be offered.
- Owner decisions: `docs/POS_INTEGRATION.md` §10 (dine in by phone, transcripts, lunch specials,
  when to switch) and the hub gaps in §9.
- LiveKit plan: the free plan scales to zero (10 to 20 s cold start) and limits concurrency. Move to
  a paid plan before real customers.
- Phone routing: overflow forwarding needs the carrier checklist in `docs/TELEPHONY_SETUP.md` and
  owner approval.
- Spanish voice not chosen (`TTS_VOICE_ES`).
- Not built: revise or cancel after submit, warm transfer, reading an order's POS status back.

## 8. Commands

```bash
bash scripts/check.sh                                  # pytest, scripted hub calls, dashboard build
.venv/bin/python -m app.agent.simulator scenarios/hub  # scripted hub calls only
scripts/deploy_vercel.sh                               # deploy backend + dashboard (needs Vercel login)
scripts/stage_voice.sh && cd deploy/voice && lk agent deploy .   # deploy the voice worker
cd deploy/voice && lk agent update-secrets --secrets-file ../../.env.livekit --overwrite
HUB_BASE_URL=http://localhost:4000 HUB_API_KEY=... .venv/bin/python scripts/record_hub_fixtures.py
```

Re-recording the scripted hub calls: `scenarios/hub/README.md`. Running a development hub:
`docs/POS_INTEGRATION.md` §8. Put a key in the environment from a file, never on the command line.
