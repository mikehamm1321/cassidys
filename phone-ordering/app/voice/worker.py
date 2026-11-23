"""Cassidy's phone-ordering voice worker (LiveKit Agents, Python).

API verified against livekit-agents 1.8.10 (installed + docs.livekit.io, 2026-10-29).
Run (from repo root, with the .venv-voice venv and env vars set):
    python -m app.voice.worker dev     # connects to LiveKit Cloud, waits for dispatch
    python -m app.voice.worker start   # production mode
    python -m app.voice.worker console # local mic/speaker test (no phone)

Voice: ElevenLabs only (ELEVEN_API_KEY, ELEVEN_VOICE_ID, optional ELEVEN_VOICE_ID_ES, ELEVEN_MODEL).

Call start ("instant pickup"): the caller hears OPENER_LINE at once, from the real session with a
holding agent (no model, no tools, caller's audio off), while the backend session is being created.
When the backend answers, the ordering agent takes over (AgentSession.update_agent), the caller's audio
is switched on and the rest of the greeting is spoken. OPENER_LINE="" restores the old order.
Per-call facts (call_context) go into the agent's chat context as a labelled user turn, never into the
instructions, so the system prompt is byte-identical across calls and Anthropic's prompt cache hits.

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
from collections.abc import Awaitable, Callable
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
# Spoken by the worker itself the moment submit_for_review starts (sending can take several seconds
# through the relay): the caller is never left in silence wondering if the yes was heard. It promises
# nothing, because the backend has not yet checked or sent anything when it plays.
SENDING_LINE = "One moment, please."
# The same lines for a caller whose last clear language is Spanish (UNSURE_LINE's twin is the backend's
# UNSURE_SAY_ES; tests/test_voice_worker.py keeps them equal).
LINES_ES = {
    HANDOFF_LINE: "Un momento, le comunico con alguien del equipo.",
    SENDING_LINE: "Un momento, por favor.",
    FAIL_CLOSED_LINE: ("Lo siento, estoy teniendo problemas en este momento. Por favor, vuelva a llamar en unos "
                       "minutos, o visítenos. Gracias por llamar a Cassidy's."),
    TRANSFER_FAILED_LINE: ("Lo siento, no pude comunicarme con alguien del equipo en este momento. Puedo seguir "
                           "ayudándole con su orden, o puede llamar de nuevo en un rato."),
    UNSURE_LINE: ("No pude confirmar que la pizzería haya recibido su orden. "
                  "Le comunico con alguien del equipo para que la revise con usted."),
    TRANSFER_FAILED_UNSURE_LINE: ("Lo siento, no pude comunicarme con alguien del equipo en este momento. Por favor, "
                                  "vuelva a llamar a la pizzería en unos minutos para que el equipo revise su orden. "
                                  "Gracias por llamar a Cassidy's."),
    # The backend's transfer lines, for a backend that does not send say_es yet (the worker can be
    # deployed first); tests/test_voice_worker.py keeps them equal to the backend's own pairs.
    "I'm sorry, I can't place the order right now. Let me get you a team member.":
        "Lo siento, no puedo enviar su orden en este momento. Le comunico con alguien del equipo.",
    "I'm having trouble reaching the shop's system, so I can't place the order. Let me get you a team member.":
        ("Tengo problemas para comunicarme con el sistema de la pizzería, así que no puedo enviar su orden. "
         "Le comunico con alguien del equipo."),
    "One moment, I'll get a team member for you.": "Un momento, le comunico con alguien del equipo.",
}
# Only after these can the AI carry on if no person can be reached: the caller asked for a person, or
# the order is too big for the AI. Every other reason (an order that may be at the shop, the shop's
# system down, the AI switched off, any code the backend adds later) ends with an apology and a hang-up.
KEEP_HELPING_REASONS = frozenset({"requested", "large_order", "too_many_lines"})
HANDOFF_SAY_TIMEOUT_SECONDS = 12.0  # a line that will not finish never holds up the transfer itself
EVENT_TIMEOUT_SECONDS = 2.0  # a note to the backend never holds up a transfer or an apology
# The order may already be on its way to the shop: the caller cannot cut it off by talking.
UNINTERRUPTIBLE_TOOLS = frozenset({"submit_for_review"})
MAX_BACKEND_FAILURES = 2  # unanswered tool calls in a row before a person takes over
MAX_TOOL_STEPS = 8  # tool calls in one turn: "two larges, wings, a soda and twists" is five add_item calls
# Spoken the moment the call is picked up, before the backend answers (env OPENER_LINE; "" turns it off).
OPENER_LINE = "Thank you for choosing Cassidy's Pizza."
# The ordering agent replaces the holding agent within this time, or a person takes the call.
AGENT_SWAP_TIMEOUT_SECONDS = 10.0
# Marks per-call facts in the conversation: the model must not take them for the caller's words.
CALL_CONTEXT_LABEL = "[Call context from the phone system, not said by the caller]"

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
    opener_line: str = OPENER_LINE
    # "" = the model's own default (it thinks before each step). "between_tools" (Claude Sonnet 5.5
    # only) switches thinking off: a turn that needs a tool reaches the caller sooner.
    llm_thinking: str = ""

    @classmethod
    def from_env(cls) -> "Config":
        g = os.environ.get
        return cls(
            backend_url=g("BACKEND_URL", "http://127.0.0.1:8000"),
            agent_api_token=g("AGENT_API_TOKEN", ""),
            llm_model=g("LLM_MODEL", "claude-sonnet-5-5"),
            llm_fallback_model=g("LLM_FALLBACK_MODEL", ""),
            llm_effort=g("LLM_EFFORT", "low").strip().lower(),
            eleven_voice_id=g("ELEVEN_VOICE_ID", "").strip() or DEFAULT_ELEVEN_VOICE_ID,
            eleven_voice_id_es=g("ELEVEN_VOICE_ID_ES", "").strip(),
            eleven_model=g("ELEVEN_MODEL", "").strip() or DEFAULT_ELEVEN_MODEL,
            human_transfer_number=normalize_e164(g("HUMAN_TRANSFER_NUMBER", "")),
            ai_mode="enabled" if g("VOICE_WORKER_ENABLED", "true").strip().lower() == "true" else "disabled",
            opener_line=g("OPENER_LINE", OPENER_LINE).strip(),
            # Measured 2026-11-23 on Sonnet 5.5: same accuracy (30/30 text calls), and turns with more
            # than 2 s before the first word fell from 31% to 13%. LLM_THINKING=default restores thinking.
            llm_thinking=g("LLM_THINKING", "between_tools").strip().lower(),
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
            async def speak() -> None:
                await self.session.say(say or HANDOFF_LINE, allow_interruptions=False)
            try:
                await asyncio.wait_for(speak(), HANDOFF_SAY_TIMEOUT_SECONDS)
            except Exception:  # speech problems (or speech that never ends) must not block the handoff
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
                      backend: BackendClient | None = None, session: AgentSession | None = None) -> None:
    """No AI: send the caller to a human; if that is impossible, apologise and hang up.

    `session` is the call's running session (the one that spoke the opener): the apology is spoken on
    it rather than on a second AgentSession in the same room. Without one, or if it cannot speak, the
    apology comes from a fresh TTS-only session as before. The transfer itself stays silent, as before.
    """
    logger.warning("failing closed: %s", reason)
    tc = TransferController(ctx, cfg, participant, None, backend, None)
    if await tc.transfer(reason):
        return
    if not await say_on(session, FAIL_CLOSED_LINE):
        await speak_with_fresh_voice(ctx, cfg, FAIL_CLOSED_LINE)
    await ctx.delete_room()  # TODO(verify): ends the call for the SIP caller


async def say_on(session: AgentSession | None, line: str) -> bool:
    """Speak a fixed line on a running session; False if there is none or it cannot speak."""
    if session is None:
        return False
    try:
        await session.say(line, allow_interruptions=False)
        return True
    except Exception:  # a closed or broken session: the caller must still hear something
        logger.warning("could not speak on the call's session", exc_info=True)
        return False


async def speak_with_fresh_voice(ctx: JobContext, cfg: Config, line: str) -> None:
    """Speak a fixed line through a minimal TTS-only session (the same ElevenLabs voice)."""
    try:
        session = AgentSession(tts=build_tts(cfg))
        await session.start(Agent(instructions="Say nothing."), room=ctx.room)
        await session.say(line, allow_interruptions=False)
    except Exception:
        logger.warning("could not speak the fixed message", exc_info=True)


class CallerLanguage:
    """The caller's last clear language (from the speech-to-text language of each final transcript), which
    chooses the fixed lines the worker speaks. Anything not clearly English or Spanish changes nothing."""

    def __init__(self) -> None:
        self.current = "en"

    def heard(self, language: str | None) -> None:
        code = str(language or "").lower()
        if code.startswith("es"):
            self.current = "es"
        elif code.startswith("en"):
            self.current = "en"

    def line(self, english: str) -> str:
        return LINES_ES.get(english, english) if self.current == "es" else english

    def pick(self, say: str | None, say_es: str | None) -> str | None:
        """A line the backend gave (in both languages, or one of the worker's own lines)."""
        if self.current != "es" or not say:
            return say
        return say_es or LINES_ES.get(say, say)


class CallControl:
    """Hands the caller to a person, once, and decides what happens when no person can be reached.

    A handoff the caller asked for that fails leaves them with the AI. A handoff the system needed
    (an order that may already be at the shop, a broken AI, an unreachable backend) cannot be
    followed by more ordering: the caller hears a fixed apology and the call ends.
    """

    def __init__(self, ctx: JobContext, cfg: Config, session: AgentSession | None,
                 transfer: TransferController, language: CallerLanguage | None = None) -> None:
        self.ctx, self.cfg, self.session, self._transfer = ctx, cfg, session, transfer
        self.language = language or CallerLanguage()
        self.ending = False  # the caller left, was transferred, or is being hung up on
        self._busy = False
        self._graver: str | None = None  # a system reason that arrived while a transfer was ringing

    @property
    def handing_off(self) -> bool:
        """A transfer is ringing, or the AI's part of the call is over: the model's tools do nothing."""
        return self._busy or self.ending

    async def hand_off(self, reason: str, say: str | None = None, say_es: str | None = None) -> None:
        if self.ending:
            return
        if self._busy:
            # One transfer at a time; but if it fails, the gravest reason decides what happens next.
            if reason not in KEEP_HELPING_REASONS and self._graver != "order_needs_staff":
                self._graver = reason
            return
        self._busy = True
        try:
            lang = self.language
            spoken = lang.pick(say, say_es) if say else None
            if await self._transfer.transfer(reason, spoken or lang.line(HANDOFF_LINE)):
                self.ending = True
                return
            reason = self._graver or reason
            if reason in KEEP_HELPING_REASONS and await self._say(lang.line(TRANSFER_FAILED_LINE)):
                return
            # The AI cannot carry on (or cannot even speak): apologise and end the call.
            self.ending = True
            line = lang.line(TRANSFER_FAILED_UNSURE_LINE if reason == "order_needs_staff" else FAIL_CLOSED_LINE)
            if reason in KEEP_HELPING_REASONS or not await self._say(line):
                await speak_with_fresh_voice(self.ctx, self.cfg, line)
            await self.ctx.delete_room()
        finally:
            self._busy = False
            self._graver = None

    async def _say(self, line: str) -> bool:
        return await say_on(self.session, line)


class BackendFailures:
    """Tool calls in a row that the backend did not answer."""

    def __init__(self) -> None:
        self.count = 0


class CallerTurns:
    """How many times the caller has spoken (final transcripts with words). It travels with every tool
    call, outside the model's arguments, so the backend can refuse to send an order when the caller has
    said nothing since the read-back. Whether what they said was a yes is the model's to judge."""

    def __init__(self) -> None:
        self.count = 0

    def heard(self, transcript: str | None) -> None:
        if transcript and transcript.strip():
            self.count += 1


def make_tool_handler(tool_name: str, backend: BackendClient, session_id: str, hand_off,
                      failures: BackendFailures, turns: CallerTurns | None = None,
                      before_slow: Callable[[], Any] | None = None,
                      blocked: Callable[[], bool] | None = None):
    """before_slow: called just before a slow tool (sending the order) starts, to tell the caller.
    blocked: True while the caller is being handed to a person; a tool call then does nothing."""
    turns = turns or CallerTurns()

    async def handler(raw_arguments: dict[str, object], context: RunContext):
        if blocked is not None and blocked():
            # The caller is being transferred (or has gone): no order changes, nothing sent, no reply.
            # No spoken reply, but an honest record for the model: nothing was done.
            logger.info("ignored %s during a handoff", tool_name)
            return llm.ToolResult(to_llm_string({
                "ok": False, "error": "handoff_in_progress",
                "message": "nothing was done or sent; the caller is being transferred to a person"}),
                reply_required=False)
        if tool_name in UNINTERRUPTIBLE_TOOLS:
            try:
                context.disallow_interruptions()
            except RuntimeError:  # already interrupted: the call goes on regardless
                pass
            if before_slow is not None:
                try:
                    before_slow()
                except Exception:  # speech must never stop the order
                    logger.warning("could not say the order is being sent", exc_info=True)
        try:
            result = await backend.call_tool(session_id, tool_name, dict(raw_arguments),
                                             caller_turn=turns.count)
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
            say, say_es = result.get("say"), result.get("say_es")
            if say_es:
                spawn(hand_off(reason, str(say) if say else None, str(say_es)))
            else:
                spawn(hand_off(reason, str(say) if say else None))
            return None
        return to_llm_string(result)
    return handler


def build_tools(specs: list[dict[str, Any]], backend: BackendClient, session_id: str,
                hand_off, failures: BackendFailures | None = None,
                turns: CallerTurns | None = None,
                before_slow: Callable[[], Any] | None = None,
                blocked: Callable[[], bool] | None = None) -> list[llm.Tool]:
    """One raw-schema function tool per backend tool spec (verified: function_tool(raw_schema=...))."""
    failures = failures or BackendFailures()
    turns = turns or CallerTurns()
    tools: list[llm.Tool] = []
    for spec in specs:
        name = spec["name"]
        tools.append(function_tool(
            make_tool_handler(name, backend, session_id, hand_off, failures, turns, before_slow, blocked),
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

    def __init__(self, *, effort: str, thinking: str = "", **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._effort = effort
        # Only Claude Sonnet 5.5 accepts {"type": "between_tools"}; any other model would refuse it.
        model = str(kwargs.get("model", ""))
        self._thinking = thinking if thinking == "between_tools" and model.startswith("claude-sonnet-5-5") else ""

    def chat(self, *, extra_kwargs: Any = None, **kwargs: Any):  # type: ignore[override]
        extra = dict(extra_kwargs) if isinstance(extra_kwargs, dict) else {}
        extra.setdefault("output_config", {"effort": self._effort})
        if self._thinking:
            extra.setdefault("thinking", {"type": self._thinking})
        return super().chat(extra_kwargs=extra, **kwargs)


def build_llm(cfg: Config) -> llm.LLM:
    # caching: the playbook, menu sheet and tools are identical on every turn, so cache them.
    # One tool call at a time: a change (e.g. no ranch) must land before validate_order reads the order.
    primary = VoiceLLM(model=cfg.llm_model, max_tokens=2048, effort=cfg.llm_effort, caching="ephemeral",
                       parallel_tool_calls=False, thinking=cfg.llm_thinking)
    if cfg.llm_fallback_model:
        fallback = VoiceLLM(model=cfg.llm_fallback_model, max_tokens=2048, effort=cfg.llm_effort,
                            caching="ephemeral", parallel_tool_calls=False, thinking=cfg.llm_thinking)
        return llm.FallbackAdapter([primary, fallback])
    return primary


def greeting_after_opener(greeting: str, opener: str) -> str:
    """What is left to say of the backend's greeting once the caller has heard the opener.

    If the greeting begins with the opener's words (case-insensitive, ignoring the opener's final
    punctuation, straight or curly apostrophes alike), only the remainder is returned, its first letter
    capitalised; otherwise the whole greeting.
    """
    greeting = greeting.strip()
    head = opener.strip().rstrip(".!?\u2026").rstrip()
    if not head:
        return greeting

    def fold(text: str) -> str:
        return text.replace("\u2019", "'").lower()

    start = greeting[:len(head)]
    after = greeting[len(head):]
    if len(start) != len(head) or fold(start) != fold(head) or after[:1].isalnum():
        return greeting
    rest = after.lstrip(" \t,.;:!?\u2026-\u2013\u2014")
    return rest[:1].upper() + rest[1:]


def call_chat_ctx(call_context: str, opener: str) -> llm.ChatContext | None:
    """The ordering agent's starting conversation, or None when there is nothing to seed.

    The call context is a user-role message, labelled as coming from the phone system: the Anthropic
    plugin sends system messages as `system` blocks with the cache breakpoint on the last one, so a
    per-call system message would change the cached prefix on every call; a user message lands after
    it, and makes the first request start with a user turn. The opener the caller already heard is
    an assistant message, so the model knows what was said.
    """
    ctx = llm.ChatContext.empty()
    if call_context:
        ctx.add_message(role="user", content=f"{CALL_CONTEXT_LABEL} {call_context}")
    if opener:
        ctx.add_message(role="assistant", content=opener)
    return ctx if ctx.items else None


class OrderingAgent(Agent):
    """The ordering agent. `entered` runs in its on_enter, once it is the session's active agent."""

    def __init__(self, *, entered: Callable[[], Awaitable[None]] | None = None, **kwargs: Any) -> None:
        super().__init__(**kwargs)
        self._entered = entered

    async def on_enter(self) -> None:
        if self._entered is not None:
            await self._entered()


def build_session(cfg: Config, ctx: JobContext, tts: Any) -> AgentSession:
    return AgentSession(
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


@dataclass
class BackendSession:
    session_id: str
    tool_specs: list[dict[str, Any]]
    system_prompt: str
    greeting: str
    call_context: str


async def open_backend_session(backend: BackendClient, caller: str | None, channel: str) -> BackendSession:
    """Create the call's backend session. Raises BackendError/KeyError/TypeError/ValueError to fail closed."""
    info = await backend.create_session(caller, channel)
    session_id = str(info["session_id"])
    if info.get("mode") == "disabled":
        raise BackendError("mode disabled")
    tool_specs = list(info.get("tools") or [])
    system_prompt = str(info["system_prompt"])
    greeting = str(info.get("greeting") or "")
    if not tool_specs:
        raise BackendError("no tools")
    call_context = info.get("call_context")
    # Optional (older backends do not send it); a malformed one is dropped, not fatal.
    call_context = call_context.strip() if isinstance(call_context, str) else ""
    return BackendSession(session_id, tool_specs, system_prompt, greeting, call_context)


BACKEND_FAILURES = (BackendError, KeyError, TypeError, ValueError)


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
    # Only real phone calls arrive as SIP participants. Simulations and test clients are "simulator",
    # so the backend marks their orders SHADOW (do not make) in the staff queue.
    channel = "phone" if participant.kind == rtc.ParticipantKind.PARTICIPANT_KIND_SIP else "simulator"
    opener = cfg.opener_line

    call = _CallState()
    session: AgentSession | None = None
    if opener:
        # Instant pickup: the real session starts now with a holding agent and speaks the opener while
        # the backend session is created. The caller's audio is off until the ordering agent takes over
        # (detached input drops frames, room_io/_input.py), and the holding agent has no model, so
        # nothing the caller says before then can be answered.
        session = build_session(cfg, ctx, tts)
        _watch_session(session, call, cfg, tts)
        _watch_caller(ctx, participant, call)
        session.input.set_audio_enabled(False)
        backend_task = asyncio.ensure_future(open_backend_session(backend, caller, channel))
        try:
            await session.start(Agent(instructions="Say nothing.", llm=None), room=ctx.room)
            await session.say(opener, allow_interruptions=False)
        except Exception:
            logger.error("the opener could not be spoken", exc_info=True)
            call.note_early("opener_failed")
        early_wait = asyncio.ensure_future(call.early.wait())
        await asyncio.wait({backend_task, early_wait}, return_when=asyncio.FIRST_COMPLETED)
        early_wait.cancel()
        if not backend_task.done():
            # The session broke or the caller left while the backend was still answering.
            await _end_early(ctx, cfg, participant, backend, session, call, backend_task)
            return
        exc = backend_task.exception()
        if exc is not None:
            if not isinstance(exc, BACKEND_FAILURES):
                # The caller has heard the opener: an unexpected error must not leave them in silence.
                logger.error("backend session failed unexpectedly", exc_info=exc)
            if call.early_reason != "caller_gone":
                await fail_closed(ctx, cfg, participant, f"backend_{type(exc).__name__}", backend, session)
            await backend.aclose()
            return
        if call.early_reason:
            await _end_early(ctx, cfg, participant, backend, session, call, backend_task)
            return
        info = backend_task.result()
    else:
        try:
            info = await open_backend_session(backend, caller, channel)
        except BACKEND_FAILURES as exc:
            await fail_closed(ctx, cfg, participant, f"backend_{type(exc).__name__}", backend)
            await backend.aclose()
            return
        session = build_session(cfg, ctx, tts)
        _watch_session(session, call, cfg, tts)
        _watch_caller(ctx, participant, call)

    session_id = info.session_id
    tc = TransferController(ctx, cfg, participant, session, backend, session_id)
    control = CallControl(ctx, cfg, session, tc, call.language)
    call.control = control

    ended = {"done": False}

    async def on_shutdown(*_: object) -> None:
        control.ending = True
        if not ended["done"]:
            ended["done"] = True
            await backend.end_session(session_id)
            await backend.aclose()
            logger.info("call ended")

    ctx.add_shutdown_callback(on_shutdown)

    def sending() -> None:
        # Not awaited: it plays while the backend sends the order. TODO(verify on a staging call):
        # speech scheduled from inside a running tool call is played before the tool's reply.
        # Kept out of the chat context: a spoken line recorded there would sit after the tool call and
        # make the model's next request end on an assistant message, which current models reject.
        session.say(call.language.line(SENDING_LINE), allow_interruptions=False, add_to_chat_ctx=False)

    tools = build_tools(info.tool_specs, backend, session_id, control.hand_off, None, call.turns, sending,
                        blocked=lambda: control.handing_off)
    seed = call_chat_ctx(info.call_context, opener)
    extra: dict[str, Any] = {"chat_ctx": seed} if seed is not None else {}

    if not opener:
        agent = OrderingAgent(instructions=info.system_prompt, tools=tools, **extra)
        await session.start(agent, room=ctx.room)
        if info.greeting:
            await session.say(info.greeting)
        return

    rest = greeting_after_opener(info.greeting, opener)
    entered = asyncio.Event()

    async def take_over() -> None:
        # Runs in the ordering agent's on_enter: its activity is the session's, so this speech is
        # scheduled on it (AgentSession.say picks the running activity) and lands in its chat context.
        entered.set()
        if control.handing_off:  # the caller is already on the way to a person
            return
        try:
            session.input.set_audio_enabled(True)
            if rest:
                session.say(rest)  # not awaited: on_enter need not outlive the greeting
        except Exception:  # a session that is closing: its close/error handlers hand the caller off
            logger.warning("could not start the conversation", exc_info=True)

    agent = OrderingAgent(instructions=info.system_prompt, tools=tools, entered=take_over, **extra)
    # The opener has played out (awaited above). update_agent drains the holding agent's activity
    # (waits for its speech), closes it and starts the ordering agent's, then runs its on_enter.
    session.update_agent(agent)
    try:
        await asyncio.wait_for(entered.wait(), AGENT_SWAP_TIMEOUT_SECONDS)
    except asyncio.TimeoutError:
        logger.error("the ordering agent did not take over; handing the caller to a person")
        await control.hand_off("agent_swap_failed")


class _CallState:
    """What happened to the call before the ordering agent existed, and its CallControl once it does."""

    def __init__(self) -> None:
        self.control: CallControl | None = None
        self.early = asyncio.Event()
        self.early_reason = ""
        self.turns = CallerTurns()
        self.language = CallerLanguage()

    def note_early(self, reason: str) -> None:
        if not self.early_reason:
            self.early_reason = reason
        self.early.set()


def _watch_session(session: AgentSession, call: _CallState, cfg: Config, tts: Any) -> None:
    @session.on("error")
    def _on_error(ev) -> None:
        # An unrecoverable AI/voice error would leave the caller in silence: hand them to a person.
        if not getattr(ev.error, "recoverable", True):
            logger.error("unrecoverable %s error; transferring caller", type(ev.source).__name__)
            if call.control is None:
                call.note_early("ai_error")
            else:
                spawn(call.control.hand_off("ai_error"))

    @session.on("close")
    def _on_close(ev) -> None:
        # After repeated errors the session closes itself: the caller must not be left in silence.
        if call.control is None:
            call.note_early("session_closed" if ev.reason == CloseReason.ERROR else "caller_gone")
        elif ev.reason == CloseReason.ERROR:
            spawn(call.control.hand_off("session_closed"))

    spanish_voice = SpanishVoice(cfg, tts)

    @session.on("user_input_transcribed")
    def _on_transcript(ev) -> None:
        # TODO(verify): Deepgram "multi" reports a language per final utterance on phone audio.
        if ev.is_final:
            call.turns.heard(getattr(ev, "transcript", ""))
            if (getattr(ev, "transcript", "") or "").strip():  # an empty final says nothing about language
                call.language.heard(ev.language)
            spanish_voice.on_final_transcript(ev.language)


def _watch_caller(ctx: JobContext, participant: rtc.RemoteParticipant, call: _CallState) -> None:
    @ctx.room.on("participant_disconnected")
    def _gone(p: rtc.RemoteParticipant) -> None:
        if p.identity == participant.identity:
            if call.control is None:
                call.note_early("caller_gone")
            else:
                call.control.ending = True  # nothing more to say to someone who has gone
            ctx.shutdown(reason="caller hung up")


async def _end_early(ctx: JobContext, cfg: Config, participant: rtc.RemoteParticipant, backend: BackendClient,
                     session: AgentSession, call: _CallState, backend_task: asyncio.Future) -> None:
    """The opener's session broke, or the caller left, before the ordering agent existed."""
    if call.early_reason != "caller_gone":
        await fail_closed(ctx, cfg, participant, call.early_reason, backend, session)
    try:
        info = await backend_task  # a backend session was (or is being) opened: close it
    except Exception:
        info = None
    if info is not None:
        await backend.end_session(info.session_id)
    await backend.aclose()
if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    cli.run_app(server)
