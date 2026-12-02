# Provider research: voice stack for Cassidy's phone ordering

Retrieved 2026-10-29 (every source below was fetched on that date). Items I could not confirm are marked **UNVERIFIED**. No prices are invented. Prices are USD, list prices, and change; re-check before signing up.

## 1. LiveKit Agents (Python)

| Claim | Source (retrieved 2026-10-29) |
|---|---|
| Latest `livekit-agents` on PyPI is **1.8.10**; `requires_python` is `>=3.10,<3.15`, so **Python 3.13 is supported**. | https://pypi.org/pypi/livekit-agents/json |
| I installed `livekit-agents[anthropic,deepgram,cartesia,silero,turn-detector]~=1.8` into a Python 3.13 venv: it resolved to livekit-agents 1.8.10, livekit-plugins-{anthropic,deepgram,cartesia,silero,turn-detector} 1.8.10, livekit-api 1.2.2, livekit 1.1.21. | local install check |
| Install line for the Anthropic plugin: `livekit-agents[anthropic]~=1.8`. Class `anthropic.LLM(model=..., temperature=...)`; plugin default model is `claude-sonnet-4-6`; env var `ANTHROPIC_API_KEY`; `max_tokens` default 1024 (Python); `tool_choice` default `auto`. | https://docs.livekit.io/agents/models/llm/anthropic/ |
| The plugin's `model` is `str | ChatModels`, so a new ID like `claude-haiku-5-5` can be passed as a plain string (the plugin's built-in literal list does not include it, checked in installed source). Whether the plugin forwards it unchanged to the API worked in a signature check only; **a live call is UNVERIFIED** (no keys used). | installed package inspection |
| Current API shape (introspected from the installed package and the quickstart): `AgentServer`, `@server.rtc_session(agent_name=...)`, `AgentSession(stt=, llm=, tts=, vad=, turn_handling=...)`, `Agent(instructions=, tools=)`, `session.start(agent, room=ctx.room)`, `session.say(...)`, `session.generate_reply(...)`. | https://docs.livekit.io/agents/start/voice-ai.md plus introspection |
| Tools: `@function_tool` decorator, or `function_tool(callable, name=, description=)`; **raw schema tools**: `function_tool(handler, raw_schema={"name","description","parameters"})` where the handler is `async def h(raw_arguments: dict[str, object], context: RunContext)`. Return value is stringified for the LLM; returning `None` ends the tool silently with no LLM reply; `ToolError` sends an error to the LLM. `agent.update_tools([...])` replaces the tool list at runtime. I confirmed a raw-schema tool builds and executes locally. | https://docs.livekit.io/agents/logic/tools/definition.md plus local test |
| Deepgram STT plugin: `deepgram.STT(model="nova-3", language="multi")`; `language="multi"` is Deepgram's multilingual mode; transcripts carry a `language` field. Plugin also types `flux-general-en` / `flux-general-multi`. Env `DEEPGRAM_API_KEY`. | installed package inspection; https://developers.deepgram.com/docs/models-languages-overview |
| Cartesia TTS plugin: `cartesia.TTS(model, voice, language)` and `update_options(language=, voice=)` to change at runtime. Plugin's typed model list stops at `sonic-3`; Cartesia docs say **`sonic-3.6` is current** (pin a dated snapshot, e.g. `sonic-3.6-2026-08-27`). The plugin takes `model: str` so `sonic-3.6` may work; **UNVERIFIED** (no live call). Env `CARTESIA_API_KEY`. | installed package inspection; https://docs.cartesia.ai/build-with-cartesia/tts-models/latest |
| Turn detection: `turn_handling={"turn_detection": ..., "endpointing": {"min_delay","max_delay"}, "interruption": {"enabled","mode": "adaptive" or "vad", "min_duration", "min_words", ...}}`. The old `livekit.plugins.turn_detector` import is deprecated in favour of `livekit.agents.inference.TurnDetector`. Silero VAD: `silero.VAD.load()`. | installed package inspection (deprecation warning text) |
| Turn detection and adaptive interruption are free for agents hosted on LiveKit Cloud; self-hosted agents get a development allowance on Build, and on Ship/Scale cost $0.50 per 1,000 turn-detection requests and $1.20 per 1,000 adaptive-interruption requests. **Impact for a self-hosted worker is UNVERIFIED**; if cost matters use `interruption.mode="vad"` and a VAD-only turn mode. | https://livekit.com/pricing |
| Run commands: `python agent.py console` (local mic), `dev`, `start` via `cli.run_app(server)`; CLI equivalents `lk agent dev`, `lk agent start`, `lk agent create` (deploy to LiveKit Cloud). Needs `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`. | https://docs.livekit.io/agents/start/voice-ai.md |
| Explicit dispatch: a dispatch rule's `room_config.agents[].agent_name` must equal the `agent_name` in `@server.rtc_session(agent_name=...)`. | https://docs.livekit.io/telephony/accepting-calls/dispatch-rule.md |

### LiveKit Cloud pricing (https://livekit.com/pricing, 2026-10-29)

| Item | Build | Ship |
|---|---|---|
| Plan price | $0/mo | from $50/mo |
| Agent session minutes included | 1,000 | 5,000, then $0.01/min |
| Concurrent agent sessions | 5 | 20 |
| US local number | 1 free | 1 free, then $1.00/mo |
| US local inbound minutes (LiveKit-provided numbers) | 50 included | 100 included, then $0.01/min |
| Third-party SIP minutes (our Twilio route) | 1,000 included | 5,000 included, then $0.004/min |

Build overage for agent and SIP minutes is "n/a" on the pricing page; whether Build hard-stops is **UNVERIFIED**. Whether a self-hosted (not LiveKit-deployed) worker is billed the $0.01 agent-session minute is **UNVERIFIED** (the estimator assumes hosted). The estimator also lists "Observability" at $0.01/min; I excluded it because it is optional (UNVERIFIED whether it is on by default).

## 2. LiveKit telephony

| Claim | Source |
|---|---|
| Inbound flow: create an inbound SIP trunk (`lk sip inbound create`), then a dispatch rule (`lk sip dispatch create`). Individual rule creates one room per caller (`room_prefix`); `room_config.agents[].agent_name` dispatches the agent. | https://docs.livekit.io/telephony/accepting-calls/inbound-twilio.md ; .../dispatch-rule.md |
| SIP participant attributes: `sip.phoneNumber` (caller, absent if `HidePhoneNumber`), `sip.trunkPhoneNumber` (dialed number), `sip.callID`, `sip.trunkID`, `sip.ruleID`, `sip.twilio.callSid`. Room names under an individual rule include the caller number (PII). | https://docs.livekit.io/reference/telephony/sip-participant.md |
| **Cold transfer** (SIP REFER): `api.sip.transfer_sip_participant(TransferSIPParticipantRequest(room_name, participant_identity, transfer_to="tel:+1...", play_dialtone=False, ringing_timeout=...))`. The caller's LiveKit session closes after a successful transfer. `ringing_timeout` default 30 s. If the destination does not answer in time, the call returns an error and **the caller stays in the room**; Python raises `SipCallError` (exposes SIP status code, `sip_transfer_reason` e.g. `STR_RINGING_TIMEOUT`) or `ServerError`. | https://docs.livekit.io/telephony/features/transfers/cold.md ; installed `livekit.api.SipCallError` |
| **Warm transfer**: beta `WarmTransferTask` (`livekit.agents.beta.workflows`) or manual: hold caller, dial human into a private room with `CreateSIPParticipant`, brief, then `MoveParticipant`. Needs an *outbound* SIP trunk; if the human is unavailable the agent can return to the caller. Not used in this skeleton (beta, more moving parts). Return-to-caller steps are not documented in detail: **UNVERIFIED**. | https://docs.livekit.io/telephony/features/transfers/warm.md |

## 3. Twilio Elastic SIP Trunking

| Claim | Source |
|---|---|
| US pricing (page says "current as of August 2026"): Origination (inbound) local **$0.0034/min**, toll-free $0.0130/min; Termination (outbound) to US 48 states **$0.0100/min**; local number **$1.15/mo**, toll-free $2.15/mo; call recording $0.0025/min; no per-trunk fee listed (a fee not being listed is not proof none exists: **UNVERIFIED**). | https://www.twilio.com/en-us/sip-trunking/pricing/us |
| Trunk setup for LiveKit: trunk domain ending `pstn.twilio.com`; origination URI `sip:<LiveKit SIP endpoint>;transport=tcp` (endpoint from LiveKit project settings); link phone number to the trunk. | https://docs.livekit.io/telephony/start/providers/twilio.md |
| Transfers: enabled **per trunk** (General settings, "Call Transfer (SIP REFER)"); PSTN transfers must be enabled separately and have billing implications; Refer-To must be a `tel:` URI or a SIP URI on the trunk's termination domain. "Caller ID for Transfer Target" defaults to **Transferee** (the original caller), can be set to Transferor. Only blind transfers; no early media; no transfers to 911/933. Initiating a transfer is free, but the referred leg is billed per minute (child call plus termination). | https://www.twilio.com/docs/sip-trunking/call-transfer ; https://docs.livekit.io/telephony/features/transfers/cold.md |
| Buying a test number: a normal Twilio console purchase of a US local number (priced above) then associate to the trunk. Trial-account restrictions (verified-numbers-only, trial banner) are **UNVERIFIED**; check in the Twilio console before relying on a trial account. | Twilio pricing page above |

## 4. Deepgram, Cartesia, Anthropic

> 2026-11-23: Cartesia was removed; the voice is ElevenLabs only (`eleven_flash_v2_5`, half the
> per-character credits of the full models; checked against the account's `/v1/models`). The
> Cartesia figures below are kept as history; redo the TTS line of the cost formula for ElevenLabs.

**Deepgram streaming STT** (https://deepgram.com/pricing, 2026-10-29), per minute, pay-as-you-go / Growth: Nova-3 monolingual $0.0077 / $0.0065; **Nova-3 multilingual $0.0092 / $0.0078**; Flux English $0.0077 / $0.0065; Flux multilingual $0.0078 / $0.0068. Language: Nova-3 supports Spanish (`es`, `es-419`) and `es` is in its multilingual list; `flux-general-multi` includes Spanish; Deepgram docs recommend Flux for real-time agents (https://developers.deepgram.com/docs/models-languages-overview). Accuracy on 8 kHz phone audio with Spanish/English code-switching: **UNVERIFIED**, test with real calls. LiveKit Inference also resells Deepgram (Nova-3 multilingual $0.0058/min Build/Ship), but this project uses direct keys.

**Cartesia TTS** (https://cartesia.ai/pricing, 2026-10-29): plans Free $0 (20K credits), Pro $5 (100K), Startup $49 (1.25M), Scale $299 (8M). Sonic = 1 credit per character; page estimates roughly 750 to 800 credits per minute of speech. Overage: Pro $65/M credits, Startup $45/M. Sonic 3.6 supports 44 languages including Spanish (`es`). The docs page lists **no specific Spanish voice IDs**; pick from the voice library (play.cartesia.ai/voices) and listen: voice IDs are **UNVERIFIED** and the owner must choose them (`TTS_VOICE_ES`).

**Anthropic** (https://platform.claude.com/docs/en/about-claude/models/overview and .../pricing, 2026-10-29):

| Model | API ID (verified) | Input /MTok | Output /MTok | Cache read /MTok |
|---|---|---|---|---|
| Claude Haiku 5.5 | `claude-haiku-5-5` | $0.10 (prompts <=100K tokens; $0.50 above) | $0.50 ($2.50 above) | $0.01 |
| Claude Sonnet 5.5 | `claude-sonnet-5-5` | $2 | $10 | $0.10 |

Both IDs and prices match what the task assumed. The models overview says both use **adaptive thinking** (Haiku default effort `medium`; for Sonnet 5.5 the Models API reports `thinking: disabled` is *not* supported). Thinking tokens are billed as output and add latency. Whether the LiveKit plugin 1.8.10 sets any thinking/effort parameter, and whether Haiku 5.5 accepts `thinking: disabled` or low effort: **UNVERIFIED**. Measure first-token latency in a test call. Prompt caching (`anthropic.LLM(caching="ephemeral")` exists in the plugin) would cut input cost for the large system prompt plus tool schemas; the cached-read price makes it worthwhile but the interaction with the plugin is **UNVERIFIED**.

## 5. Monthly cost formula (estimate only)

```
per_call = minutes * ( twilio_in + livekit_sip + livekit_agent + stt + tts_share )
           + llm_calls * ( in_tokens * in_price + out_tokens * out_price )
           [+ transfer_minutes * twilio_termination  for calls handed to a human]
monthly  = calls_per_month * per_call + fixed
fixed    = livekit_plan + twilio_numbers (+ cartesia/deepgram plan fees if you outgrow pay-as-you-go)
```

Unit prices used (all from tables above): Twilio origination $0.0034/min; LiveKit third-party SIP $0.004/min and agent session $0.01/min (both only past the plan's included minutes); Deepgram Nova-3 multilingual PAYG $0.0092/min; Cartesia at the Startup effective rate (about $0.000039/credit-character) with ~775 credits per spoken minute; Haiku 5.5 $0.10 in / $0.50 out per MTok.

**Worked example. ASSUMPTIONS, not measurements:** 600 AI-handled calls/month, 3 min average, agent speaks 40% of the time (1.2 spoken min/call), 12 LLM requests per call, each re-sending about 6,000 input tokens (system prompt + tool schemas + history, no caching) = 72,000 input tokens/call, and 300 output tokens per request = 3,600 output tokens/call (includes any thinking), no human transfers, LiveKit Ship plan so the included 5,000 agent and SIP minutes cover all 1,800 minutes.

| Item | Per call |
|---|---|
| Twilio origination: 3 x $0.0034 | $0.0102 |
| Deepgram STT: 3 x $0.0092 | $0.0276 |
| Cartesia TTS: 1.2 min x 775 x $0.000039 | $0.0363 |
| LLM Haiku 5.5: 72,000 x $0.10/M + 3,600 x $0.50/M | $0.0090 |
| LiveKit SIP + agent session (included in plan) | $0.00 |
| **Variable per call** | **about $0.083** |

Monthly: 600 x $0.083 = **about $50** variable, plus fixed LiveKit Ship $50 and one Twilio number $1.15 = **about $101/month (roughly $0.17 per call all-in)**.

Sensitivities: without included minutes (list overage) LiveKit adds 3 x ($0.004 + $0.01) = $0.042/call (+$25/month). Swapping the LLM to Sonnet 5.5 (same tokens) is about $0.18/call for the LLM alone, roughly +$103/month. A 10% share of calls transferred to a human for 2 minutes adds roughly 60 calls x 2 x ($0.01 termination, UNVERIFIED applicability) = a few dollars. Build ($0) covers 1,000 minutes, about 333 such calls, so it fits testing but not production (overage behaviour **UNVERIFIED**). Real numbers will differ; measure tokens and spoken minutes in the first test calls and update this section.
