"""Cassidy's phone-ordering voice worker (LiveKit Agents, Python).

API verified against livekit-agents 1.8.10 (installed + docs.livekit.io, 2026-10-29).
Run (from repo root, with the .venv-voice venv and env vars set):
    python -m app.voice.worker dev     # connects to LiveKit Cloud, waits for dispatch
    python -m app.voice.worker start   # production mode
    python -m app.voice.worker console # local mic/speaker test (no phone)

Voice: ElevenLabs only (ELEVEN_API_KEY, ELEVEN_VOICE_ID, optional ELEVEN_VOICE_ID_ES, ELEVEN_MODEL).

Safety model (fail closed):
  * backend unreachable / mode "disabled" / VOICE_WORKER_ENABLED=false  -> transfer to HUMAN_TRANSFER_NUMBER
  * ElevenLabs voice cannot be built (e.g. no ELEVEN_API_KEY)           -> transfer to HUMAN_TRANSFER_NUMBER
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
    CloseReason,
    JobContext,
    JobProcess,
    RunContext,
    cli,
    function_tool,
    inference,
    llm,
)
from livekit.plugins import anthropic, deepgram, elevenlabs, silero
from livekit.plugins.elevenlabs.tts import DEFAULT_VOICE_ID as ELEVEN_DEFAULT_VOICE_ID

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
# The order may or may not be at the shop. Same words as UNSURE_SAY in app/hub/runtime.py (the
# worker is deployed without the backend; tests/test_voice_worker.py keeps the two equal).
UNSURE_LINE = (
    "I wasn't able to confirm that the shop received your order. "
    "Let me get you a team member to check it with you."
)
TRANSFER_FAILED_UNSURE_LINE = (
    "I'm sorry, I couldn't reach a team member right now. Please call the shop back in a few "
    "minutes so the team can check your order. Thank you for calling Cassidy's."
)
# Only after these can the AI carry on if no person can be reached: the caller asked for a person, or
# the order is too big for the AI. Every other reason (an order that may be at the shop, the shop's
# system down, the AI switched off, any code the backend adds later) ends with an apology and a hang-up.
KEEP_HELPING_REASONS = frozenset({"requested", "large_order", "too_many_lines"})
EVENT_TIMEOUT_SECONDS = 2.0  # a note to the backend never holds up a transfer or an apology
# The order may already be on its way to the shop: the caller cannot cut it off by talking.
UNINTERRUPTIBLE_TOOLS = frozenset({"submit_for_review"})
MAX_BACKEND_FAILURES = 2  # unanswered tool calls in a row before a person takes over
MAX_TOOL_STEPS = 8  # tool calls in one turn: "two larges, wings, a soda and twists" is five add_item calls

_background: set[asyncio.Task] = set()


def spawn(coro) -> asyncio.Task:
    """Run after the current callback returns, keeping a reference so the task is not collected."""
    task = asyncio.ensure_future(coro)
    _background.add(task)
    task.add_done_callback(_background.discard)
    return task


@dataclass(frozen=True)
class Config:
    backend_url: str
    agent_api_token: str
    llm_model: str
    llm_fallback_model: str
    llm_effort: str
    eleven_voice_id: str
    eleven_voice_id_es: str
    eleven_model: str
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
            eleven_voice_id=g("ELEVEN_VOICE_ID", "").strip() or DEFAULT_ELEVEN_VOICE_ID,
            eleven_voice_id_es=g("ELEVEN_VOICE_ID_ES", "").strip(),
            eleven_model=g("ELEVEN_MODEL", "").strip() or DEFAULT_ELEVEN_MODEL,
            human_transfer_number=normalize_e164(g("HUMAN_TRANSFER_NUMBER", "")),
            ai_mode="enabled" if g("VOICE_WORKER_ENABLED", "true").strip().lower() == "true" else "disabled",
        )
    # LIVEKIT_URL / LIVEKIT_API_KEY / LIVEKIT_API_SECRET, ANTHROPIC_API_KEY,
    # DEEPGRAM_API_KEY and ELEVEN_API_KEY are read directly by the SDK/plugins
    # from the environment; they are intentionally not copied into this object.


# The voice is ElevenLabs only. These settings belonged to the removed Cartesia voice.
LEGACY_TTS_SETTINGS = ("TTS_PROVIDER", "CARTESIA_API_KEY", "TTS_VOICE_EN", "TTS_VOICE_ES")
# "Maya - Warm Californian", chosen by the owner on 2026-11-23 from phone-quality samples.
DEFAULT_ELEVEN_VOICE_ID = "ii0s2u4R3UFnxKL6DOrz"
DEFAULT_ELEVEN_MODEL = "eleven_flash_v2_5"  # ElevenLabs' low-latency multilingual model (English and Spanish)


def legacy_tts_settings(env: dict[str, str] | None = None) -> list[str]:
    """Names of removed Cartesia-era settings that are still set (they are ignored)."""
    env = os.environ if env is None else env
    return [name for name in LEGACY_TTS_SETTINGS if (env.get(name) or "").strip()]


class TTSUnavailable(RuntimeError):
    """The ElevenLabs voice could not be built (for example ELEVEN_API_KEY is missing)."""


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
            try:
                await asyncio.wait_for(self.backend.post_event(self.session_id, event), EVENT_TIMEOUT_SECONDS)
            except Exception:  # the backend may be the thing that is down, or already closed
                logger.warning("could not record %s", event.get("type"))

    async def transfer(self, reason: str, say: str | None = None) -> bool:
        """Return True if the REFER was accepted (caller leaves LiveKit), else False.

        `say` is the backend's line for this handoff (it already tells the caller a person is
        coming); without one the caller hears HANDOFF_LINE.
        """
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
                await self.session.say(say or HANDOFF_LINE, allow_interruptions=False)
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
    await speak_with_fresh_voice(ctx, cfg, FAIL_CLOSED_LINE)
    await ctx.delete_room()  # TODO(verify): ends the call for the SIP caller


async def speak_with_fresh_voice(ctx: JobContext, cfg: Config, line: str) -> None:
    """Speak a fixed line through a minimal TTS-only session (the same ElevenLabs voice)."""
    try:
        session = AgentSession(tts=build_tts(cfg))
        await session.start(Agent(instructions="Say nothing."), room=ctx.room)
        await session.say(line, allow_interruptions=False)
    except Exception:
        logger.warning("could not speak the fixed message", exc_info=True)


class CallControl:
    """Hands the caller to a person, once, and decides what happens when no person can be reached.

    A handoff the caller asked for that fails leaves them with the AI. A handoff the system needed
    (an order that may already be at the shop, a broken AI, an unreachable backend) cannot be
    followed by more ordering: the caller hears a fixed apology and the call ends.
    """

    def __init__(self, ctx: JobContext, cfg: Config, session: AgentSession | None,
                 transfer: TransferController) -> None:
        self.ctx, self.cfg, self.session, self._transfer = ctx, cfg, session, transfer
        self.ending = False  # the caller left, was transferred, or is being hung up on
        self._busy = False
        self._graver: str | None = None  # a system reason that arrived while a transfer was ringing

    async def hand_off(self, reason: str, say: str | None = None) -> None:
        if self.ending:
            return
        if self._busy:
            # One transfer at a time; but if it fails, the gravest reason decides what happens next.
            if reason not in KEEP_HELPING_REASONS and self._graver != "order_needs_staff":
                self._graver = reason
            return
        self._busy = True
        try:
            if await self._transfer.transfer(reason, say):
                self.ending = True
                return
            reason = self._graver or reason
            if reason in KEEP_HELPING_REASONS and await self._say(TRANSFER_FAILED_LINE):
                return
            # The AI cannot carry on (or cannot even speak): apologise and end the call.
            self.ending = True
            line = TRANSFER_FAILED_UNSURE_LINE if reason == "order_needs_staff" else FAIL_CLOSED_LINE
            if reason in KEEP_HELPING_REASONS or not await self._say(line):
                await speak_with_fresh_voice(self.ctx, self.cfg, line)
            await self.ctx.delete_room()
        finally:
            self._busy = False
            self._graver = None

    async def _say(self, line: str) -> bool:
        if self.session is None:
            return False
        try:
            await self.session.say(line, allow_interruptions=False)
            return True
        except Exception:  # a closed or broken session: the caller must still hear something
            logger.warning("could not speak on the call's session", exc_info=True)
            return False


class BackendFailures:
    """Tool calls in a row that the backend did not answer."""

    def __init__(self) -> None:
        self.count = 0


def make_tool_handler(tool_name: str, backend: BackendClient, session_id: str, hand_off,
                      failures: BackendFailures):
    async def handler(raw_arguments: dict[str, object], context: RunContext):
        if tool_name in UNINTERRUPTIBLE_TOOLS:
            try:
                context.disallow_interruptions()
            except RuntimeError:  # already interrupted: the call goes on regardless
                pass
        try:
            result = await backend.call_tool(session_id, tool_name, dict(raw_arguments))
        except BackendError:
            failures.count += 1
            if tool_name in UNINTERRUPTIBLE_TOOLS:
                # No answer to a submit: the backend may still be sending the order to the shop.
                # Never let the model retry it or say nothing was placed; a person checks the POS.
                spawn(hand_off("order_needs_staff", UNSURE_LINE))
                return None
            if failures.count >= MAX_BACKEND_FAILURES:
                spawn(hand_off("backend_unavailable"))
                return None
            return to_llm_string({"ok": False, "error": "backend_unavailable",
                                  "message": "the ordering system did not answer; the change may or may not "
                                             "have been saved"})
        failures.count = 0
        if result.get("action") == "transfer":
            # The backend's error code (or a caller's request) is the reason; its `say` is the line
            # the caller must hear. Run after this tool returns so speech and transfer are not
            # deadlocked inside the tool call. Returning None = no LLM reply for this call.
            reason = str(result.get("error") or result.get("reason") or "requested")
            say = result.get("say")
            spawn(hand_off(reason, str(say) if say else None))
            return None
        return to_llm_string(result)
    return handler


def build_tools(specs: list[dict[str, Any]], backend: BackendClient, session_id: str,
                hand_off, failures: BackendFailures | None = None) -> list[llm.Tool]:
    """One raw-schema function tool per backend tool spec (verified: function_tool(raw_schema=...))."""
    failures = failures or BackendFailures()
    tools: list[llm.Tool] = []
    for spec in specs:
        name = spec["name"]
        tools.append(function_tool(
            make_tool_handler(name, backend, session_id, hand_off, failures),
            raw_schema={
                "name": name,
                "description": spec.get("description", ""),
                "parameters": spec.get("input_schema", {"type": "object", "properties": {}}),
            },
        ))
    return tools


def build_tts(cfg: Config) -> elevenlabs.TTS:
    """The caller's voice: ElevenLabs, always (reads ELEVEN_API_KEY).

    No language is forced: the multilingual model speaks the language of the words it is given,
    so a Spanish reply is spoken in Spanish by the same voice. Raises TTSUnavailable instead of
    the plugin's error so the caller can be handed to a person.
    """
    kwargs: dict[str, Any] = {"model": cfg.eleven_model}
    if cfg.eleven_voice_id:
        kwargs["voice_id"] = cfg.eleven_voice_id
    try:
        return elevenlabs.TTS(**kwargs)
    except Exception as exc:  # e.g. ValueError when ELEVEN_API_KEY is not set
        raise TTSUnavailable(type(exc).__name__) from exc


class SpanishVoice:
    """Optional second voice for Spanish (ELEVEN_VOICE_ID_ES), switched by the caller's language.

    Without ELEVEN_VOICE_ID_ES nothing is switched: one multilingual voice speaks both languages.
    A transcript with no language reported changes nothing, so the voice does not flap.
    """

    def __init__(self, cfg: Config, tts: Any) -> None:
        self._tts = tts
        self._es = cfg.eleven_voice_id_es
        self._en = cfg.eleven_voice_id or ELEVEN_DEFAULT_VOICE_ID
        self.current = "en"

    def on_final_transcript(self, language: str | None) -> None:
        if not self._es or not language:
            return
        code = str(language).lower()
        if not code.startswith(("es", "en")):  # "multi" and the like: not sure, so no change
            return
        lang = "es" if code.startswith("es") else "en"
        if lang == self.current:
            return
        self.current = lang
        self._tts.update_options(voice_id=self._es if lang == "es" else self._en)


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

    leftover = legacy_tts_settings()
    if leftover:
        logger.warning("ignored (the voice is ElevenLabs only): %s", ", ".join(leftover))
    # Build the voice before anything else: without it the caller would hear silence.
    try:
        tts = build_tts(cfg)
    except TTSUnavailable as exc:
        logger.error("ElevenLabs voice unavailable (%s); handing the caller to a person", exc)
        await fail_closed(ctx, cfg, participant, "tts_unavailable")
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

    session = AgentSession(
        stt=deepgram.STT(model="nova-3", language="multi"),  # EN+ES code-switching
        llm=build_llm(cfg),
        tts=tts,
        vad=ctx.proc.userdata["vad"],
        turn_handling={
            "turn_detection": inference.TurnDetector(),  # TODO(verify): LiveKit-hosted model; needs LiveKit creds
            "interruption": {"enabled": True, "mode": "adaptive"},  # TODO(verify) option names/behavior on phone audio
        },
        max_tool_steps=MAX_TOOL_STEPS,
    )

    tc = TransferController(ctx, cfg, participant, session, backend, session_id)
    control = CallControl(ctx, cfg, session, tc)
    agent = Agent(instructions=system_prompt,
                  tools=build_tools(tool_specs, backend, session_id, control.hand_off))

    @session.on("error")
    def _on_error(ev) -> None:
        # An unrecoverable AI/voice error would leave the caller in silence: hand them to a person.
        if not getattr(ev.error, "recoverable", True):
            logger.error("unrecoverable %s error; transferring caller", type(ev.source).__name__)
            spawn(control.hand_off("ai_error"))

    @session.on("close")
    def _on_close(ev) -> None:
        # After repeated errors the session closes itself: the caller must not be left in silence.
        if ev.reason == CloseReason.ERROR:
            spawn(control.hand_off("session_closed"))

    spanish_voice = SpanishVoice(cfg, tts)

    @session.on("user_input_transcribed")
    def _on_transcript(ev) -> None:
        # TODO(verify): Deepgram "multi" reports a language per final utterance on phone audio.
        if ev.is_final:
            spanish_voice.on_final_transcript(ev.language)

    ended = {"done": False}

    async def on_shutdown(*_: object) -> None:
        control.ending = True
        if not ended["done"]:
            ended["done"] = True
            await backend.end_session(session_id)
            await backend.aclose()
            logger.info("call ended")

    ctx.add_shutdown_callback(on_shutdown)

    @ctx.room.on("participant_disconnected")
    def _gone(p: rtc.RemoteParticipant) -> None:
        if p.identity == participant.identity:
            control.ending = True  # nothing more to say to someone who has gone
            ctx.shutdown(reason="caller hung up")

    await session.start(agent, room=ctx.room)
    if greeting:
        await session.say(greeting)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    cli.run_app(server)
