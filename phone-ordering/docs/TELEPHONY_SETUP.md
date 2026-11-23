# Telephony setup guide (test number first)

For the owner/operator. You create every account yourself. Never paste API keys or passwords into chat, tickets or git: they go only in a local `.env` file that is not committed. Facts and prices behind this guide: `docs/research/PROVIDERS.md`.

## Hard rules

1. **Never port, forward or re-route Cassidy's production number during development.** Everything below uses a separate Twilio test number.
2. **Never transfer to a number that forwards back into the AI** (a loop). Before any transfer test, call the human target directly and confirm a person or voicemail answers, not the AI.
3. **Fail closed.** If the backend, LLM or voice stack is down or disabled, the caller must reach a human or voicemail, never dead air. The worker does this (transfers to `HUMAN_TRANSFER_NUMBER`, otherwise apologises and hangs up).
4. **Nothing changes on live call forwarding without the owner's explicit approval.**

## Part A: accounts (you do these)

| Service | Used for | Notes |
|---|---|---|
| Twilio | test phone number + SIP trunk | Buy ONE US local number (about $1.15/mo). |
| LiveKit Cloud | SIP endpoint + agent runtime | Build plan is free for testing. |
| Deepgram | speech to text | API key. |
| ElevenLabs | text to speech (the only voice) | API key with Text to Speech access; pick a voice and note its voice ID (optionally a second one for Spanish). |
| Anthropic | LLM | API key; model `claude-sonnet-5-5` (owner, 2026-11-23: quality first). |

Put keys in `.env` (never commit it):

```
LIVEKIT_URL=wss://<your-project>.livekit.cloud
LIVEKIT_API_KEY=...
LIVEKIT_API_SECRET=...
ANTHROPIC_API_KEY=...
DEEPGRAM_API_KEY=...
ELEVEN_API_KEY=...
AGENT_API_TOKEN=<random string shared with the backend>
BACKEND_URL=http://127.0.0.1:8000
LLM_MODEL=claude-sonnet-5-5
LLM_FALLBACK_MODEL=
ELEVEN_VOICE_ID=<elevenlabs voice id>
ELEVEN_VOICE_ID_ES=            # optional: a second voice for Spanish
ELEVEN_MODEL=eleven_flash_v2_5
HUMAN_TRANSFER_NUMBER=+1XXXXXXXXXX   # a TEST cell phone you control
VOICE_WORKER_ENABLED=true
```

## Part B: connect the test number to LiveKit

1. **Twilio:** buy a US local number (the TEST number). Create an Elastic SIP Trunk with a domain ending `pstn.twilio.com`.
2. **Twilio origination:** add origination URI `sip:<your LiveKit SIP endpoint>;transport=tcp` (the endpoint is on LiveKit project settings, SIP section). Associate the test number with the trunk.
3. **Twilio transfers (needed for cold transfer):** trunk General settings, enable **Call Transfer (SIP REFER)** and **Enable PSTN Transfer**. Caller ID for Transfer Target: leave at default (Transferee, so the human sees the customer's number). Transferred legs are billed per minute.
4. **LiveKit inbound trunk:** create `inbound-trunk.json` with `{"trunk": {"name": "cassidys-test", "numbers": ["+1<test number>"]}}` and run `lk sip inbound create inbound-trunk.json`. Whether to add trunk auth (user/password) or lock by Twilio IPs: see the LiveKit Twilio guide (UNVERIFIED which is simpler for your setup); do one of them.
5. **Dispatch rule** `dispatch-rule.json` (the `agent_name` must match the worker's `cassidys-phone`):

```json
{ "dispatch_rule": {
    "rule": { "dispatch_rule_individual": { "room_prefix": "call-" } },
    "room_config": { "agents": [ { "agent_name": "cassidys-phone" } ] } } }
```

Run `lk sip dispatch create dispatch-rule.json --trunks "<trunk-id>"`.

## Part C: run the worker locally

```
cd cassidys-phone-ordering
python3.13 -m venv .venv-voice && .venv-voice/bin/pip install -r app/voice/requirements-voice.txt
# start the backend on BACKEND_URL first (POS_MODE=hub, HUB_BASE_URL, HUB_API_KEY set), then:
set -a; source .env; set +a
.venv-voice/bin/python -m app.voice.worker dev
```

Use `console` instead of `dev` to talk to the agent from your laptop mic with no phone.

## Part D: test calls

1. Call the TEST number from your cell. Expect the carryout greeting. Place a small order. With `AI_MODE=test_only` and `HUB_TEST_ORDERS=false` it is priced by the hub but not created; it shows as a test call on the staff dashboard. Against a development hub with `HUB_TEST_ORDERS=true` it also appears in the POS **AI orders** tab. In Twilio and LiveKit logs the caller number shows masked.
2. **Fail-closed test:** stop the backend, call again. Expect an immediate transfer to `HUMAN_TRANSFER_NUMBER`. Also try `VOICE_WORKER_ENABLED=false`, and the dashboard "Turn AI OFF now" button.
3. **Cold transfer test:** say "let me talk to a person". The agent says it is connecting you, and your test cell phone rings. Then test no-answer: let that phone ring out or decline; the caller should hear the apology and stay with the AI (default ring timeout is 30 seconds; confirm in your own test).
4. Confirm the transfer target is NOT the test number itself and NOT a line that forwards to it.
5. Record observed latency (time from end of speech to agent reply) and any awkward turns; report to the developer.

## Part E: carrier / PBX install checklist (fill in with Cassidy's phone provider later)

Nothing here is changed until the owner approves in writing.

| Question | Answer |
|---|---|
| Who provides the main number (carrier/VoIP vendor)? | |
| Account owner and who can authorise changes? | |
| Hunt group / ring group configuration (which phones ring, in what order)? | |
| Number of simultaneous channels / lines? | |
| Forward-on-busy supported? Per line or per number/group? | |
| Forward-on-no-answer supported? Ring timeout setting (owner picks, e.g. 20 s)? | |
| Is forwarding configured per line, per group, or account-wide? | |
| Handoff to AI: SIP trunk, or forwarding to a regular number (the AI test/production number)? | |
| Current setup: VoIP feeding analog handsets through a splitter/ATA? **The splitter gives no routing control**; routing must be done in the carrier/PBX portal. Is there a SIP-capable gateway or hosted PBX? | |
| Transfer destinations for the AI to hand back to (which numbers; must NOT forward back to the AI)? | |
| Caller ID: is the original caller number passed through forwards and transfers? | |
| What happens during an internet or power outage (voicemail, forward to cell)? | |
| Loop risks: can the AI number ever reach a line that forwards on busy/no-answer to the AI again? List every path. | |
| Emergency calling / 911 not affected? | |
| After-hours behavior (AI answers, voicemail, closed message)? | |
| Rollback: exact steps and who to call to turn forwarding off in minutes. | |

**Preferred mode: human-first overflow.** Humans ring normally. Only when busy or unanswered after the owner's timeout does the carrier forward to the AI number. This keeps staff in control and limits risk. Always-AI mode needs separate owner approval and a tested rollback.

## Part F: before/after forwarding sheet (fill in BEFORE any live forwarding change)

Before anyone touches live forwarding, the owner fills this in and keeps a printed copy at the counter. Rolling back means putting every "Before" value back.

| Setting (per line / hunt group) | Before (today) | After (overflow) | Changed by / date |
|---|---|---|---|
| Main number → ring group members | | | |
| Forward on busy → | | AI number | |
| Forward on no-answer → (after __ s) | | AI number | |
| Forward when unreachable/outage → | | (keep human/voicemail) | |
| AI transfer target (must ring humans, must NOT forward to AI) | n/a | | |
| Caller ID passed through? | | | |
| Simultaneous channels on account | | | |
