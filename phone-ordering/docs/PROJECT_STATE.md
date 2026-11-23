# Project state (as of 2026-11-23)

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
| Scripted calls through the relay to a development hub | 2026-11-23, all 51 through a local relay and hub on POS `integration/2026-11` (`94090ee`), `scripts/dev_stack.sh`: the 9 orders the scenarios place reached the hub as `AI_PHONE` drafts. With the hub stopped, nothing is placed: inside the first 60 s the submit waits 8 s and the caller is told and transferred; after 60 s without a hub heartbeat the relay says `NOT_READY` and a new call is transferred to staff (owner, 2026-11-23) |
| Contract against the current POS | Re-recorded 2026-11-23 against `integration/2026-11`: no request, total or error changed. New: sold-out toppings (POS Q-80) are left off by the hub and told to the caller (scenario 52) |
| Relay (the POS's hosted ordering service, POS task M7-T13) | Built in the POS repo, **not deployed** |
| A call with a real model in hub mode (text) | 2026-11-23: 20 scenarios against a local hub, 4 of them also through a local relay (`docs/research/2026-11-23-real-model-calls.md`). Real speech: **not run** |
| Staging, step P7 of `docs/POS_INTEGRATION.md` §11 | **Not done**: hosted agent → relay → hub with a test key, test calls, POS banner and ticket checked |
| Hosted backend on Vercel | **Deployed 2026-11-23** from `main` (PR #1, merge `dde55c4`): the dashboard is served again and the database was migrated (`playbook_versions` created, stamped `a1c3e5b7d9f0`). Its environment still has no `POS_MODE` or `HUB_*` variables (the relay is not hosted), so `/api/health` says `ok: false` and every call is handed to a person |
| Hosted voice worker on LiveKit Cloud | An **older** worker is deployed; it points at the hosted backend. The new worker (Sonnet, no thinking between tools, Spanish lines, caller-turn count, "One moment, please.") is NOT deployed: the cloud session could not get the LiveKit CLI. Until it is, the old worker sends no caller-turn count, so the new backend refuses its submits (`consent_missing`): deploy the worker before any hub-mode call |
| Production phone number | Never re-routed. Only a test number reaches the AI |

## 3. Where it runs

| Piece | Where |
|---|---|
| Test phone number | Twilio, Elastic SIP trunk to LiveKit (`docs/TELEPHONY_SETUP.md`) |
| Voice line and audio | LiveKit Cloud project; inbound trunk and an individual dispatch rule to agent `cassidys-phone` |
| Voice worker | LiveKit Cloud agent; ids in `deploy/voice/livekit.toml`. Build folder `deploy/voice/` |
| Backend and dashboard | Vercel project `cassidys-phone-ordering` (`pyproject.toml` `[tool.vercel]`, entry `app/vercel_app.py`) |
| Database | Neon Postgres through the Vercel Marketplace (`DATABASE_URL`) |
| Daily retention job | Vercel cron `/api/cron/retention` at 11:00 UTC (`vercel.json`): erases customer details, notes and the caller's words on every order not changed for `DATA_RETENTION_DAYS` (180), whatever its status |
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
seconds for it (`app/voice/backend_client.py`). The Vercel function time limit is set to 60 seconds
(`vercel.json` `functions`, keyed by `app/vercel_app.py`; tests/test_vercel_config.py).

## 5. Secrets (names only)

| Where | Holds |
|---|---|
| `.env` (local, gitignored) | Local development and worker keys |
| `.env.hosting` (owner's computer, gitignored) | The hosted role tokens and `CRON_SECRET`; `scripts/staff_login.py` edits it |
| `.env.livekit` (owner's computer, gitignored) | The worker's secrets file, uploaded with `lk agent update-secrets` |
| Vercel project environment | `AGENT_API_TOKENS`, `STAFF_API_TOKENS`, `ADMIN_API_TOKENS`, `CRON_SECRET`, `ENVIRONMENT`, `AI_MODE`, `SALES_TAX_PERCENT`, Neon's `DATABASE_URL` and `POSTGRES_*`/`PG*`. To add for hub mode: `POS_MODE`, `HUB_BASE_URL`, `HUB_API_KEY` |
| LiveKit Cloud agent secrets | `BACKEND_URL`, `AGENT_API_TOKEN`, `ANTHROPIC_API_KEY`, `DEEPGRAM_API_KEY`, `ELEVEN_API_KEY`, `ELEVEN_VOICE_ID` (optional `ELEVEN_VOICE_ID_ES`, `ELEVEN_MODEL`), model settings, `HUMAN_TRANSFER_NUMBER` |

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
- **Shop system down or paused** (`NOT_READY`): the caller is transferred to staff, never told to
  call back (owner, 2026-11-23). Closed for the night (`CLOSED`) still hears the hub's message.
- **Staff confirmation.** Every AI order is a draft on the POS until a person sends it.
- **Service style.** Polite; repeat back each detail as it is given; full read-back once at the end;
  offer a team member when stuck. The playbook is edited and published from the dashboard (admin;
  versions, rollback, audit; `playbook_versions`); `config/order_playbook_hub.md` is the built-in text
  used until something is published. The safety rules (`app/hub/prompts.py`) are code and follow it.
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

**Models and voices:** worker default LLM `claude-sonnet-5-5` (`LLM_MODEL`; the owner chose Sonnet on
2026-11-23, quality first; `docs/research/2026-11-23-real-model-calls.md`), effort `low`, no thinking
between tool calls (`LLM_THINKING=between_tools`: fewer long silences at the same accuracy).
STT Deepgram nova-3 multilingual. TTS ElevenLabs only (`eleven_flash_v2_5`; Cartesia removed
2026-11-23). Without `ELEVEN_API_KEY` the worker hands every call to `HUMAN_TRANSFER_NUMBER`.

## 7. Open items

- Deploy the relay; set the hosted backend to hub mode (§4, §5). The function limit is set (60 s).
- Redeploy the voice worker with ElevenLabs secrets in `.env.livekit` (`docs/HOSTING.md`): the new
  worker has no Cartesia, so without `ELEVEN_API_KEY` it hands every call to a person.
- Owner: a sold-out topping left off a specialty pizza does not lower its price (hub, Q-80).
- Done 2026-11-23 (later session): a submit now needs a caller turn after the read-back (the worker
  counts caller utterances and sends the count with each tool call; `docs/ARCHITECTURE.md` Consent),
  and no status line says "confirmed". Tested on fakes only; to check on the first staging call:
  a spoken yes after the read-back is counted before the model's submit.
- Done 2026-11-23 (later session), with a real model: `scripts/live_text_call.py` runs the 14 core
  scenarios plus a sold-out one as text calls against the local dev hub. Before: Haiku 11/15, Sonnet
  13/15. After the playbook and code changes: Sonnet 15/15, Haiku 15/15 (one run per cell; table and
  what changed in `docs/research/2026-11-23-real-model-calls.md`). Changed: the phone number is read
  back from words the code spells out (Haiku misread it in 3 of 15 calls), the caller's language and
  Spanish fixed lines, never "confirmed", shorter replies, one price rule, menu facts out of the
  playbook, the worker says "One moment, please." while the order is sent. About $4.10 spent.
- For the first staging call (text cannot show these): the "One moment, please." line plays during the
  send and the reply after it is not refused; a spoken yes is counted before the submit; Spanish fixed
  lines follow the speech-to-text language; barge-in, opener hand-over, voice switching, transfer.
- Still open from this work: the model rarely says a few words before other tool-first turns (about
  1.5 to 3 s of silence while an item is priced; only the submit is covered in code); prices stay on
  the menu card, marked not to be said; the owner has not read the new playbook text
  (`config/order_playbook_hub.md`, or the dashboard editor).
- Fixed 2026-11-23 (system review): a hang-up during the send could leave the hub holding an order
  this system recorded as abandoned (`end_session` raced the submit on two instances); any failure
  after the hub stored the order lost its record; the rate limit ignored failing tool calls.
- Owner decision 2026-11-23: carryout is NOT set automatically; the assistant keeps recording it as
  its own step (scripted calls 26 and 27 pin this).
- Done 2026-11-23 from the system review (§6 of the research doc): a submit whose checks before the
  send took over 4 s sends nothing and hands the caller to a person, so the longest submit (about
  26 s) fits inside the worker's 30 s wait; the model's tools do nothing while a transfer rings or once the
  AI's part of the call is over; the hand-off line has a 12 s limit so a stuck session cannot hold up
  the transfer. All on fakes: check a transfer on the first staging call.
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
- Voice: Maya (`ii0s2u4R3UFnxKL6DOrz`, the worker's default; owner, 2026-11-23), for English and
  Spanish. The live worker's ElevenLabs key must be on the account that holds this voice.
- Instant pickup (2026-11-23): the worker speaks "Thank you for choosing Cassidy's Pizza." at once and
  loads the backend session meanwhile, then the ordering agent takes over and says the rest of the
  greeting. Tested on fakes and on a real AgentSession without a room; to check on the first staging
  call: no lost first words when the caller's audio comes on, the gap after the opener, and
  `cache_read_input_tokens` above 0 on a second call's first turn. `OPENER_LINE=""` turns it off.
- Not built: revise or cancel after submit, warm transfer, reading an order's POS status back.

## 8. Commands

```bash
POS_DIR=<cassidys-pos checkout> scripts/dev_stack.sh up      # local dev hub (clock 18:00) + relay; then source .devstack/env.hub or env.relay
bash scripts/check.sh                                  # pytest, scripted hub calls, dashboard build
.venv/bin/python -m app.agent.simulator scenarios/hub  # scripted hub calls only
# Real-model text calls (costs money: PHONE_AGENT_ANTHROPIC_KEY; needs the dev stack; NOT in check.sh):
source .devstack/env.hub && POS_DIR=<pos checkout> .venv/bin/python scripts/live_text_call.py --model claude-haiku-5-5 --model claude-sonnet-5-5
#   --only <scenario id or label word>; transcripts and summary.json under logs/live/<time>/
.venv/bin/python -m app.agent.simulator --live         # type the caller's lines yourself (same agent setup)
scripts/deploy_vercel.sh                               # deploy backend + dashboard (needs Vercel login)
scripts/stage_voice.sh && cd deploy/voice && lk agent deploy .   # deploy the voice worker
cd deploy/voice && lk agent update-secrets --secrets-file ../../.env.livekit --overwrite
HUB_BASE_URL=http://localhost:4000 HUB_API_KEY=... .venv/bin/python scripts/record_hub_fixtures.py
```

Re-recording the scripted hub calls: `scenarios/hub/README.md`. Running a development hub:
`docs/POS_INTEGRATION.md` §8. Put a key in the environment from a file, never on the command line.
