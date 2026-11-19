"""Cassidy's phone-ordering voice worker (LiveKit Agents, Python).

API verified against livekit-agents 1.8.10 (installed + docs.livekit.io, 2026-10-29).
Run (from repo root, with the .venv-voice venv and env vars set):
    python -m app.voice.worker dev     # connects to LiveKit Cloud, waits for dispatch
    python -m app.voice.worker start   # production mode
    python -m app.voice.worker console # local mic/speaker test (no phone)

Safety model (fail closed):
  * backend unreachable / mode "disabled" / VOICE_WORKER_ENABLED=false  -> transfer to HUMAN_TRANSFER_NUMBER
  * transfer impossible or fails -> fixed apology, then hang up (room deleted)
  * HUMAN_TRANSFER_NUMBER equal to the dialed (trunk) number is refused (loop guard)
Secrets are read from env only and never logged; caller numbers are masked.
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
from dataclasses import dataclass
from typing import Any

from livekit import api, rtc
from livekit.agents import (
    Agent,
    AgentServer,
    AgentSession,
    JobContext,
    JobProcess,
    RunContext,
    cli,
    function_tool,
    inference,
    llm,
)
from livekit.plugins import anthropic, cartesia, deepgram, elevenlabs, silero

from app.voice.backend_client import BackendClient, BackendError, mask_number, to_llm_string

logger = logging.getLogger("cassidys.voice.worker")

AGENT_NAME = "cassidys-phone"  # must match agent_name in the LiveKit dispatch rule
HANDOFF_LINE = "One moment, I'll connect you with a team member."
FAIL_CLOSED_LINE = (
    "I'm sorry, I'm having trouble right now. Please call back in a few minutes, "
    "or visit us. Thank you for calling Cassidy's."
)
TRANSFER_FAILED_LINE = (
    "I'm sorry, I couldn't reach a team member right now. "
    "I can keep helping with your order, or you can call back shortly."
)


@dataclass(frozen=True)
class Config:
    backend_url: str
    agent_api_token: str
    llm_model: str
    llm_fallback_model: str
    llm_effort: str
    tts_provider: str
    eleven_voice_id: str
    eleven_model: str
    tts_voice_en: str
    tts_voice_es: str
    human_transfer_number: str
    ai_mode: str

    @classmethod
    def from_env(cls) -> "Config":
        g = os.environ.get
        return cls(
            backend_url=g("BACKEND_URL", "http://127.0.0.1:8000"),
            agent_api_token=g("AGENT_API_TOKEN", ""),
            llm_model=g("LLM_MODEL", "claude-haiku-5-5"),
            llm_fallback_model=g("LLM_FALLBACK_MODEL", ""),
            llm_effort=g("LLM_EFFORT", "low").strip().lower(),
            tts_provider=g("TTS_PROVIDER", "cartesia").strip().lower(),
            eleven_voice_id=g("ELEVEN_VOICE_ID", ""),
            eleven_model=g("ELEVEN_MODEL", "eleven_flash_v2_5"),
            tts_voice_en=g("TTS_VOICE_EN", ""),
            tts_voice_es=g("TTS_VOICE_ES", ""),
            human_transfer_number=normalize_e164(g("HUMAN_TRANSFER_NUMBER", "")),
            ai_mode="enabled" if g("VOICE_WORKER_ENABLED", "true").strip().lower() == "true" else "disabled",
        )
    # LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET, ANTHROPIC_API_KEY,
    # DEEPGRAM_API_KEY and CARTESIA_API_KEY are read directly by the SDK/plugins
    # from the environment; they are intentionally not copied into this object.


def normalize_e164(number: str) -> str:
    """Best-effort US E.164 normalisation. Returns '' if it does not look valid."""
    digits = re.sub(r"\D", "", number or "")
    if len(digits) == 10:
        digits = "1" + digits
    if len(digits) == 11 and digits.startswith("1"):
        return "+" + digits
    return ""


def prewarm(proc: JobProcess) -> None:
    proc.userdata["vad"] = silero.VAD.load()


server = AgentServer(setup_fnc=prewarm)


class TransferController:
    """Performs the (cold, SIP REFER) transfer once, safely."""

    def __init__(self, ctx: JobContext, cfg: Config, participant: rtc.RemoteParticipant,
                 session: AgentSession | None, backend: BackendClient | None,
                 session_id: str | None) -> None:
        self.ctx, self.cfg, self.participant = ctx, cfg, participant
        self.session, self.backend, self.session_id = session, backend, session_id
        self._started = False

    def _loop_guard_ok(self) -> bool:
        dialed = normalize_e164(self.participant.attributes.get("sip.trunkPhoneNumber", ""))
        return not (dialed and dialed == self.cfg.human_transfer_number)

    async def _event(self, event: dict[str, Any]) -> None:
        if self.backend and self.session_id:
            await self.backend.post_event(self.session_id, event)

    async def transfer(self, reason: str) -> bool:
        """Return True if the REFER was accepted (caller leaves LiveKit), else False."""
        if self._started:
            return False
        self._started = True
        number = self.cfg.human_transfer_number
        if not number:
            await self._event({"type": "transfer_failed", "reason": "no_human_transfer_number"})
            return False
        if not self._loop_guard_ok():
            logger.error("refusing transfer: target equals dialed number (loop risk)")
            await self._event({"type": "transfer_failed", "reason": "loop_guard"})
            return False
        if self.session is not None:
            try:
                await self.session.say(HANDOFF_LINE, allow_interruptions=False)
            except Exception:  # speech problems must not block the handoff
                logger.warning("handoff speech failed", exc_info=True)
        await self._event({"type": "transfer_started", "reason": reason})
        try:
            # Cold transfer via SIP REFER. TODO(verify): requires the Twilio trunk to have
            # "Call Transfer (SIP REFER)" + "Enable PSTN Transfer" enabled.
            await self._refer(number)
        except Exception as exc:
            info = {
                "type": "transfer_failed",
                "reason": reason,
                "error": type(exc).__name__,
                "sip_status_code": getattr(exc, "sip_status_code", None),
                "sip_transfer_reason": getattr(exc, "sip_transfer_reason", None),
            }
            logger.error("transfer failed: %s", info)
            await self._event(info)
            self._started = False  # allow one later retry/other path
            return False
        await self._event({"type": "transfer_succeeded"})
        return True

    async def _refer(self, number: str) -> None:
        await self.ctx.api.sip.transfer_sip_participant(
            api.TransferSIPParticipantRequest(
                room_name=self.ctx.room.name,
                participant_identity=self.participant.identity,
                transfer_to=f"tel:{number}",
                play_dialtone=False,  # ringing_timeout defaults to 30s per docs (TODO(verify) in staging)
            )
        )


async def fail_closed(ctx: JobContext, cfg: Config, participant: rtc.RemoteParticipant, reason: str,
                      backend: BackendClient | None = None) -> None:
    """No AI: send the caller to a human; if that is impossible, apologise and hang up."""
    logger.warning("failing closed: %s", reason)
    tc = TransferController(ctx, cfg, participant, None, backend, None)
    if await tc.transfer(reason):
        return
    try:  # minimal TTS-only session to speak a fixed message
        tts = cartesia.TTS(model="sonic-3", voice=cfg.tts_voice_en or "f786b574-daa5-4673-aa0c-cbe3e8534c02")
        session = AgentSession(tts=tts)
        await session.start(Agent(instructions="Say nothing."), room=ctx.room)
        await session.say(FAIL_CLOSED_LINE, allow_interruptions=False)
    except Exception:
        logger.warning("could not speak fail-closed message", exc_info=True)
    await ctx.delete_room()  # TODO(verify): ends the call for the SIP caller


def build_tools(specs: list[dict[str, Any]], backend: BackendClient, session_id: str,
                transfer_cb) -> list[llm.Tool]:
    """One raw-schema function tool per backend tool spec (verified: function_tool(raw_schema=...))."""
    tools: list[llm.Tool] = []
    for spec in specs:
        name = spec["name"]

        def make(tool_name: str):
            async def handler(raw_arguments: dict[str, object], context: RunContext):
                try:
                    result = await backend.call_tool(session_id, tool_name, dict(raw_arguments))
                except BackendError:
                    return to_llm_string({"ok": False, "error": "backend_unavailable"})
                if result.get("action") == "transfer":
                    # Run after this tool returns so the speech/transfer is not deadlocked
                    # inside the tool call. Returning None = no LLM reply for this call.
                    asyncio.create_task(transfer_cb(str(result.get("reason", "requested"))))
                    return None
                return to_llm_string(result)
            return handler

        tools.append(function_tool(
            make(name),
            raw_schema={
                "name": name,
                "description": spec.get("description", ""),
                "parameters": spec.get("input_schema", {"type": "object", "properties": {}}),
            },
        ))
    return tools


def build_tts(cfg: Config):
    """TTS_PROVIDER=elevenlabs (natural, conversational) or cartesia (default)."""
    if cfg.tts_provider == "elevenlabs":
        kwargs: dict[str, Any] = {"model": cfg.eleven_model}  # eleven_flash_v2_5: lowest latency
        if cfg.eleven_voice_id:
            kwargs["voice_id"] = cfg.eleven_voice_id
        return elevenlabs.TTS(**kwargs)  # reads ELEVEN_API_KEY
    return cartesia.TTS(
        model="sonic-3",  # TODO(verify): docs list sonic-3.6 as current; installed plugin 1.8.10 types only "sonic-3"
        voice=cfg.tts_voice_en or "f786b574-daa5-4673-aa0c-cbe3e8534c02",
        language="en",
    )


class VoiceLLM(anthropic.LLM):
    """Anthropic LLM with an effort setting on every request.

    Current Claude models reject `temperature` (400), so none is sent. They think by default;
    low effort keeps spoken replies quick, and max_tokens leaves room for that thinking.
    """

    def __init__(self, *, effort: str, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._effort = effort

    def chat(self, *, extra_kwargs: Any = None, **kwargs: Any):  # type: ignore[override]
        extra = dict(extra_kwargs) if isinstance(extra_kwargs, dict) else {}
        extra.setdefault("output_config", {"effort": self._effort})
        return super().chat(extra_kwargs=extra, **kwargs)


def build_llm(cfg: Config) -> llm.LLM:
    # caching: the playbook, menu sheet and tools are identical on every turn, so cache them.
    # One tool call at a time: a change (e.g. no ranch) must land before validate_order reads the order.
    primary = VoiceLLM(model=cfg.llm_model, max_tokens=2048, effort=cfg.llm_effort, caching="ephemeral",
                       parallel_tool_calls=False)
    if cfg.llm_fallback_model:
        fallback = VoiceLLM(model=cfg.llm_fallback_model, max_tokens=2048, effort=cfg.llm_effort,
                            caching="ephemeral", parallel_tool_calls=False)
        return llm.FallbackAdapter([primary, fallback])
    return primary


@server.rtc_session(agent_name=AGENT_NAME)
async def entrypoint(ctx: JobContext) -> None:
    cfg = Config.from_env()
    await ctx.connect()
    participant = await ctx.wait_for_participant()
    caller = participant.attributes.get("sip.phoneNumber")  # PII: only masked in logs
    logger.info("call started, caller=%s", mask_number(caller))

    # Local hard switch for the worker host. The staff kill switch lives in the backend (ai_mode).
    if cfg.ai_mode != "enabled":
        await fail_closed(ctx, cfg, participant, f"ai_mode_{cfg.ai_mode}")
        return

    backend = BackendClient(cfg.backend_url, cfg.agent_api_token)
    try:
        # Only real phone calls arrive as SIP participants. Simulations and test clients are "simulator",
        # so the backend marks their orders SHADOW (do not make) in the staff queue.
        channel = "phone" if participant.kind == rtc.ParticipantKind.PARTICIPANT_KIND_SIP else "simulator"
        info = await backend.create_session(caller, channel)
        session_id = str(info["session_id"])
        if info.get("mode") == "disabled":
            raise BackendError("mode disabled")
        tool_specs = list(info.get("tools") or [])
        system_prompt = str(info["system_prompt"])
        greeting = str(info.get("greeting") or "")
        if not tool_specs:
            raise BackendError("no tools")
    except (BackendError, KeyError, TypeError, ValueError) as exc:
        await fail_closed(ctx, cfg, participant, f"backend_{type(exc).__name__}", backend)
        await backend.aclose()
        return

    tts = build_tts(cfg)
    session = AgentSession(
        stt=deepgram.STT(model="nova-3", language="multi"),  # EN+ES code-switching
        llm=build_llm(cfg),
        tts=tts,
        vad=ctx.proc.userdata["vad"],
        turn_handling={
            "turn_detection": inference.TurnDetector(),  # TODO(verify): LiveKit-hosted model; needs LiveKit creds
            "interruption": {"enabled": True, "mode": "adaptive"},  # TODO(verify) option names/behavior on phone audio
        },
    )

    tc = TransferController(ctx, cfg, participant, session, backend, session_id)
    async def on_failed_transfer(reason: str) -> None:
        if not await tc.transfer(reason):
            await session.say(TRANSFER_FAILED_LINE)

    agent = Agent(instructions=system_prompt, tools=build_tools(tool_specs, backend, session_id, on_failed_transfer))

    @session.on("error")
    def _on_error(ev) -> None:
        # An unrecoverable AI/voice error would leave the caller in silence: hand them to a person.
        if not getattr(ev.error, "recoverable", True):
            logger.error("unrecoverable %s error; transferring caller", type(ev.source).__name__)
            asyncio.ensure_future(on_failed_transfer("ai_error"))

    current_lang = {"v": "en"}

    @session.on("user_input_transcribed")
    def _on_transcript(ev) -> None:
        # TODO(verify): Deepgram "multi" reports per-utterance language; switching TTS voice per language.
        if not ev.is_final or not cfg.tts_voice_es or cfg.tts_provider != "cartesia":
            return
        lang = "es" if str(ev.language or "").lower().startswith("es") else "en"
        if lang != current_lang["v"]:
            current_lang["v"] = lang
            tts.update_options(language=lang, voice=cfg.tts_voice_es if lang == "es" else (cfg.tts_voice_en or "f786b574-daa5-4673-aa0c-cbe3e8534c02"))

    ended = {"done": False}

    async def on_shutdown(*_: object) -> None:
        if not ended["done"]:
            ended["done"] = True
            await backend.end_session(session_id)
            await backend.aclose()
            logger.info("call ended")

    ctx.add_shutdown_callback(on_shutdown)

    @ctx.room.on("participant_disconnected")
    def _gone(p: rtc.RemoteParticipant) -> None:
        if p.identity == participant.identity:
            ctx.shutdown(reason="caller hung up")

    await session.start(agent, room=ctx.room)
    if greeting:
        await session.say(greeting)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    cli.run_app(server)
