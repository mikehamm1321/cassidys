# Architecture

## 1. Call and order flow

```mermaid
flowchart TD
    Caller((Caller)) --> Carrier[Cassidy's main number<br/>unchanged]
    Carrier -->|rings normally| Handsets[Shop phones]
    Carrier -.->|busy / no-answer forward<br/>ONLY after owner approval| AINum[AI number: Twilio test number]
    TestPhone((Test caller)) --> AINum
    AINum -->|Elastic SIP trunk| LK[LiveKit SIP + room]
    LK --> Worker[Voice worker, app/voice<br/>Deepgram STT, Claude, ElevenLabs TTS]
    Worker -->|POST /api/sessions, tool calls| API[FastAPI backend on Vercel<br/>sessions, consent, kill switch, app/hub]
    Worker -->|request_human / transfer| XFER[SIP transfer to a human number<br/>that never forwards back to the AI]
    XFER --> Handsets
    API -->|mode disabled / hub silent / backend error| FC[Fail closed: transfer]
    API --> DB[(Postgres on Neon<br/>calls, orders, events, settings, audit)]
    API -->|menu schema, status, quote, create| Relay[POS ordering service: the relay<br/>built, not deployed]
    Relay <-->|the hub calls out| Hub[Cassidy's POS hub<br/>PC in the shop]
    Hub --> POS[POS screens: AI orders tab<br/>a person checks and sends]
    POS --> Kitchen[Kitchen tickets]
    API --> Dash[Staff dashboard<br/>calls, kill switch, check the POS]
```

Dotted lines need owner and carrier action. During development a local hub on
`http://localhost:4000` stands in for the relay; only `HUB_BASE_URL` and `HUB_API_KEY` differ.

## 2. Boundaries

| Boundary | Rule |
|---|---|
| LLM ↔ order | The LLM only chooses tools and arguments. The tools are typed (`app/agent/tools.py`, `app/hub/tools.py`, `extra="forbid"`). The hub decides menu validity and prices; the backend checks limits, state transitions and consent. |
| Prices | Only the hub prices. Every amount is the hub's integer cents; this repo only formats them for speech. |
| Consent | `validate_order` returns `replay_text` and a `replay_token` (a hash of the cart, caller, fulfillment, the quoted total and the menu version). `submit_for_review` needs that exact token plus the caller's words, and a caller turn after the read-back: the voice worker counts the caller's final utterances and sends the count with every tool call (`X-Caller-Turn`, outside the model's arguments); the backend refuses a submit (`consent_missing`) when the count has not moved since the latest `validate_order`, or when a phone call sends no count (only the simulator channel may count none). Whether the utterance was a yes is the model's judgement. Any change voids the token. |
| What the caller hears | Status wording comes only from `customer_message()` (`app/orders/state.py`) and the hub runtime's fixed lines. Nothing says "confirmed". |
| Hub | Never reachable from the internet; the backend reaches it through the relay. The key is a secret in the host's environment, never logged. |
| Test calls | Test, shadow and simulated calls stop before the create unless `HUB_TEST_ORDERS=true`. |
| Roles | `agent` (voice worker; agent endpoints only), `staff` (orders, kill switch), `admin` (settings, audit). Separate bearer tokens, compared in constant time. |

## 3. Data (`app/db/models.py`, migrations in `migrations/versions/`)

| Table | Purpose |
|---|---|
| `call_sessions`, `session_events` | One row per call: mode, caller's last 4 digits, outcome, tool counts and latency. Events cover tool calls, transfers and failures. |
| `orders` | Draft JSON (including the hub order id, revision, status and quoted lines), status, optimistic `version`. |
| `order_events` | Immutable audit of every change: actor, role, action, from → to. |
| `settings`, `audit_log` | AI mode, POS mode, greeting, the playbook draft; every admin action. |
| `playbook_versions` | Each published playbook (how the assistant talks). The highest version is in use; rows are never changed. |

The menu and prices are not stored here: the backend caches the hub's menu schema by ETag.

**Order states** (`app/orders/models.py`): `draft` → `customer_confirmed` → `pending_review`
(created on the hub, `WAITING_FOR_STAFF`). Side exits: `pos_uncertain` (the create got no clear
answer; locked, staff check the POS), `abandoned`, `transferred`. Details:
`docs/POS_INTEGRATION.md` §5.

## 3a. What a call is made of

Every call is a fresh session. When the phone is answered the worker asks the backend for it
(`POST /api/sessions`) and gets, loaded whole at that moment:

| Piece | From | Changed by |
|---|---|---|
| Playbook (how to talk) | `playbook_versions`, else the built-in file | Dashboard, admin: draft, publish, roll back |
| Menu card, sold-out marks | The hub's menu schema (cached by ETag) | The POS |
| Safety rules, tool list | Code (`app/hub/prompts.py`, `app/hub/tools.py`) | A deploy |
| Greeting, AI mode | `settings` | Dashboard |
| `call_context` (caller ID) | This call | — |

The system prompt (the first three rows) is the same text for every call, so the model's prompt
cache is shared across calls; what is true of one call only (`call_context`) is given to the model
after it. Prices are never in the prompt: every change is priced by a hub quote. Nothing is fetched
"as a skill" mid-call: a lookup is dead air on a phone line, and menu detail already comes from tools.

## 4. Concurrency

- Each call has its own session, draft and lock. Tool calls inside one session run one at a time;
  separate sessions run in parallel. A Postgres advisory lock covers cold starts on Vercel.
- The hub limits quotes (120 a minute) and creates (20 a minute) per key, shared by all calls. The
  backend quotes once per change and never polls.
- Staff edits use optimistic locking: a stale `version` is refused.
- Capacity is set by carrier channels and LiveKit concurrency, not by the backend.

## 5. Failure handling and rollback

| Failure | Behavior |
|---|---|
| Backend down or unreachable | The worker transfers to the human number (fail closed). |
| Staff press "Turn AI OFF now" | New sessions get `mode: disabled` and transfer. Active calls transfer on their next tool call. |
| Hub or relay silent before the create | Nothing was placed; the caller is told so and transferred. |
| Create gets no clear answer | `pos_uncertain`, locked. The caller hears "I wasn't able to confirm that the shop received your order" and is transferred. Staff look for it on the POS. Never resent. |
| Shop closed or paused | The caller hears the hub's own message; no order is taken. |
| LLM / STT / TTS outage | The worker cannot run the session; the transfer path takes over. |
| Transfer target doesn't answer | The caller stays with the AI, hears an apology; `transfer_failed` is logged. |
| Caller hangs up mid-order | `abandoned`; nothing is sent to the hub. |

**Rollback:** set AI mode to `disabled` from the dashboard (instant), then undo any carrier
forwarding. Code rollbacks are redeploys of the previous version (`docs/HOSTING.md`).

## 6. Monthly cost formula (estimate; verify before quoting)

Prices and sources: `docs/research/PROVIDERS.md` (retrieved 2026-10-29).

```
per_call = minutes × (twilio_inbound_per_min + livekit_sip_per_min + livekit_agent_per_min + deepgram_per_min)
         + spoken_minutes × tts_per_min
         + llm_requests × (input_tokens × in_price + output_tokens × out_price)
         + transfer_minutes × twilio_outbound_per_min
monthly  = ai_calls × per_call + livekit_plan + twilio_numbers + hosting (Vercel + Neon)
```

The worked example in PROVIDERS.md is assumptions only. Real numbers come from measured minutes and
tokens on the first test calls.
