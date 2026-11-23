"""The voice worker: ElevenLabs is the only voice, and every failure hands the caller to a person.

Needs the voice worker's packages (app/voice/requirements-voice.txt); scripts/check.sh installs
them check first and fails if they are missing.
"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

pytest.importorskip("livekit.agents")
pytest.importorskip("livekit.plugins.elevenlabs")

from livekit.plugins import elevenlabs  # noqa: E402

from app.voice import worker  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
RealOrderingAgent = worker.OrderingAgent  # the fixture swaps it for FakeAgent in entrypoint tests
TRANSFER = "+18315550100"
DIALED = "+18315550199"


def _cfg(**overrides: Any) -> worker.Config:
    base = dict(
        backend_url="http://backend.test",
        agent_api_token="t",
        llm_model="claude-haiku-5-5",
        llm_fallback_model="",
        llm_effort="low",
        eleven_voice_id="voice_en_123",
        eleven_voice_id_es="",
        eleven_model="eleven_flash_v2_5",
        human_transfer_number=TRANSFER,
        ai_mode="enabled",
    )
    base.update(overrides)
    return worker.Config(**base)


class FakeTTS:
    def __init__(self) -> None:
        self.updates: list[dict[str, Any]] = []

    def update_options(self, **kwargs: Any) -> None:
        self.updates.append(kwargs)


class FakeSip:
    def __init__(self, fail: bool = False) -> None:
        self.fail = fail
        self.requests: list[Any] = []

    async def transfer_sip_participant(self, request: Any) -> None:
        self.requests.append(request)
        if self.fail:
            raise RuntimeError("REFER refused")


EVENTS: list[tuple[Any, ...]] = []  # what the call does, across all fakes, in order


class FakeRoom:
    def __init__(self) -> None:
        self.name = "room-1"
        self.handlers: dict[str, Any] = {}

    def on(self, name: str, *args: Any) -> Any:
        def register(fn: Any) -> Any:
            self.handlers[name] = fn
            return fn
        return register


class FakeCtx:
    def __init__(self, participant: Any, sip: FakeSip | None = None) -> None:
        self.participant = participant
        self.api = SimpleNamespace(sip=sip or FakeSip())
        self.room = FakeRoom()
        self.proc = SimpleNamespace(userdata={"vad": None})
        self.deleted = False
        self.shutdown_callbacks: list[Any] = []
        self.shutdowns: list[str] = []

    async def connect(self) -> None:
        return None

    async def wait_for_participant(self) -> Any:
        return self.participant

    async def delete_room(self) -> None:
        self.deleted = True
        EVENTS.append(("delete_room",))

    def add_shutdown_callback(self, cb: Any) -> None:
        self.shutdown_callbacks.append(cb)

    def shutdown(self, reason: str = "") -> None:
        self.shutdowns.append(reason)


class FakeHandle:
    """Like SpeechHandle: say() returns at once; awaiting the handle waits for the playout."""

    def __init__(self, session: "FakeSession", text: str) -> None:
        self.session, self.text = session, text

    def __await__(self) -> Any:
        async def playout() -> "FakeHandle":
            await asyncio.sleep(0)
            EVENTS.append(("played", self.text))
            if self.session.on_played is not None:
                self.session.on_played(self.text)
            return self
        return playout().__await__()


class FakeInput:
    def __init__(self) -> None:
        self.audio_enabled = True

    def set_audio_enabled(self, enabled: bool) -> None:
        self.audio_enabled = enabled
        EVENTS.append(("audio", enabled))


class FakeAgent:
    def __init__(self, **kwargs: Any) -> None:
        self.kwargs = kwargs
        for key, value in kwargs.items():
            setattr(self, key, value)

    async def on_enter(self) -> None:
        entered = self.kwargs.get("entered")
        if entered is not None:
            await entered()


class FakeSession:
    instances: list["FakeSession"] = []

    def __init__(self, **kwargs: Any) -> None:
        self.kwargs = kwargs
        self.said: list[str] = []
        self.say_kwargs: list[dict[str, Any]] = []
        self.started: list[Any] = []
        self.agents: list[Any] = []
        self.handlers: dict[str, Any] = {}
        self.input = FakeInput()
        self.on_played: Any = None
        self.swap_works = True
        self.tasks: list[asyncio.Future] = []
        FakeSession.instances.append(self)

    async def start(self, agent: Any = None, **kwargs: Any) -> None:
        self.started.append(agent)
        EVENTS.append(("start", agent))

    def say(self, text: str, **kwargs: Any) -> FakeHandle:
        self.said.append(text)
        self.say_kwargs.append(kwargs)
        EVENTS.append(("say", text))
        return FakeHandle(self, text)

    def on(self, name: str, *args: Any) -> Any:
        def register(fn: Any) -> Any:
            self.handlers[name] = fn
            return fn
        return register

    def update_agent(self, agent: Any) -> None:
        # The SDK drains the old activity in a task, starts the new one, then runs its on_enter.
        self.agents.append(agent)
        EVENTS.append(("update_agent", agent))
        if self.swap_works:
            self.tasks.append(asyncio.ensure_future(agent.on_enter()))


def _participant(dialed: str = DIALED) -> Any:
    return SimpleNamespace(identity="caller", kind=None,
                           attributes={"sip.trunkPhoneNumber": dialed, "sip.phoneNumber": "+18315550142"})


@pytest.fixture(autouse=True)
def _no_real_sessions(monkeypatch: pytest.MonkeyPatch) -> None:
    FakeSession.instances.clear()
    EVENTS.clear()
    monkeypatch.setattr(worker, "AgentSession", FakeSession)
    monkeypatch.setattr(worker, "Agent", FakeAgent)
    monkeypatch.setattr(worker, "OrderingAgent", FakeAgent, raising=False)


# ---- ElevenLabs is the voice ---------------------------------------------------------------

def test_no_cartesia_anywhere_in_the_worker_or_its_requirements() -> None:
    source = (ROOT / "app/voice/worker.py").read_text().lower()
    requirements = (ROOT / "app/voice/requirements-voice.txt").read_text().lower()
    assert "from livekit.plugins import" in source
    assert "cartesia.tts" not in source and "import anthropic, cartesia" not in source
    assert "cartesia" not in requirements
    assert "livekit-plugins-elevenlabs" in requirements


def test_config_defaults_to_the_flash_model_and_has_no_provider_switch(monkeypatch: pytest.MonkeyPatch) -> None:
    for name in ("ELEVEN_MODEL", "ELEVEN_VOICE_ID", "ELEVEN_VOICE_ID_ES", "TTS_PROVIDER"):
        monkeypatch.delenv(name, raising=False)
    cfg = worker.Config.from_env()
    assert cfg.eleven_model == "eleven_flash_v2_5"
    assert cfg.eleven_voice_id == "ii0s2u4R3UFnxKL6DOrz"  # Maya, the owner's choice
    assert cfg.eleven_voice_id_es == ""
    assert not hasattr(cfg, "tts_provider")


def test_a_leftover_cartesia_setting_does_not_choose_the_voice(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("TTS_PROVIDER", "cartesia")
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    assert worker.legacy_tts_settings() == ["TTS_PROVIDER"]
    assert isinstance(worker.build_tts(worker.Config.from_env()), elevenlabs.TTS)


def test_build_tts_is_elevenlabs_with_the_configured_voice_and_model(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    tts = worker.build_tts(_cfg(eleven_voice_id="voice_en_123", eleven_model="eleven_turbo_v2_5"))
    assert isinstance(tts, elevenlabs.TTS)
    assert tts._opts.voice_id == "voice_en_123"
    assert tts._opts.model == "eleven_turbo_v2_5"
    assert not tts._opts.language  # no language is forced: the words decide


def test_build_tts_without_a_voice_id_uses_the_plugin_default(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    tts = worker.build_tts(_cfg(eleven_voice_id=""))
    assert tts._opts.voice_id == worker.ELEVEN_DEFAULT_VOICE_ID


def test_build_tts_without_a_key_raises_tts_unavailable(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ELEVEN_API_KEY", raising=False)
    with pytest.raises(worker.TTSUnavailable):
        worker.build_tts(_cfg())


# ---- Spanish ----------------------------------------------------------------------------------

def test_without_a_spanish_voice_the_one_voice_speaks_both_languages() -> None:
    tts = FakeTTS()
    voice = worker.SpanishVoice(_cfg(eleven_voice_id_es=""), tts)
    for lang in ("es", "en", "es-MX"):
        voice.on_final_transcript(lang)
    assert tts.updates == []


def test_a_spanish_voice_switches_in_and_back_once_per_change() -> None:
    tts = FakeTTS()
    voice = worker.SpanishVoice(_cfg(eleven_voice_id_es="voice_es_456"), tts)
    voice.on_final_transcript("es")
    voice.on_final_transcript(None)  # no language reported: the Spanish voice stays
    voice.on_final_transcript("es-419")
    assert tts.updates == [{"voice_id": "voice_es_456"}]
    voice.on_final_transcript("en")
    assert tts.updates == [{"voice_id": "voice_es_456"}, {"voice_id": "voice_en_123"}]


def test_switching_back_without_an_english_voice_uses_the_plugin_default() -> None:
    tts = FakeTTS()
    voice = worker.SpanishVoice(_cfg(eleven_voice_id="", eleven_voice_id_es="voice_es_456"), tts)
    voice.on_final_transcript("es")
    voice.on_final_transcript("en-US")
    assert tts.updates[-1] == {"voice_id": worker.ELEVEN_DEFAULT_VOICE_ID}


# ---- Failing closed ---------------------------------------------------------------------------

def test_no_voice_key_hands_the_caller_to_a_person_before_any_backend_call(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ELEVEN_API_KEY", raising=False)
    monkeypatch.setenv("VOICE_WORKER_ENABLED", "true")
    monkeypatch.setenv("HUMAN_TRANSFER_NUMBER", TRANSFER)
    reasons: list[str] = []

    async def fake_fail_closed(ctx: Any, cfg: Any, participant: Any, reason: str, backend: Any = None) -> None:
        reasons.append(reason)

    def no_backend(*args: Any, **kwargs: Any) -> None:
        raise AssertionError("the backend must not be called without a voice")

    monkeypatch.setattr(worker, "fail_closed", fake_fail_closed)
    monkeypatch.setattr(worker, "BackendClient", no_backend)
    asyncio.run(worker.entrypoint(FakeCtx(_participant())))
    assert reasons == ["tts_unavailable"]


def test_fail_closed_transfers_and_speaks_nothing_when_the_transfer_is_accepted() -> None:
    ctx = FakeCtx(_participant())
    asyncio.run(worker.fail_closed(ctx, _cfg(), ctx.participant, "backend_down"))
    assert len(ctx.api.sip.requests) == 1
    assert ctx.api.sip.requests[0].transfer_to == f"tel:{TRANSFER}"
    assert FakeSession.instances == [] and not ctx.deleted


def test_fail_closed_apologises_in_the_elevenlabs_voice_then_hangs_up(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    ctx = FakeCtx(_participant(), FakeSip(fail=True))
    asyncio.run(worker.fail_closed(ctx, _cfg(), ctx.participant, "backend_down"))
    assert len(FakeSession.instances) == 1
    assert isinstance(FakeSession.instances[0].kwargs["tts"], elevenlabs.TTS)
    assert FakeSession.instances[0].said == [worker.FAIL_CLOSED_LINE]
    assert ctx.deleted


def test_fail_closed_still_hangs_up_when_neither_transfer_nor_voice_works(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ELEVEN_API_KEY", raising=False)
    ctx = FakeCtx(_participant(), FakeSip(fail=True))
    asyncio.run(worker.fail_closed(ctx, _cfg(), ctx.participant, "tts_unavailable"))
    assert FakeSession.instances == []
    assert ctx.deleted


def test_transfer_refuses_a_number_that_would_loop_back_to_the_ai() -> None:
    ctx = FakeCtx(_participant(dialed=TRANSFER))
    tc = worker.TransferController(ctx, _cfg(), ctx.participant, None, None, None)
    assert asyncio.run(tc.transfer("requested")) is False
    assert ctx.api.sip.requests == []


# ---- What the caller hears when a tool hands them to a person --------------------------------

class FakeBackend:
    def __init__(self, answers: list[Any]) -> None:
        self.answers = list(answers)
        self.calls: list[str] = []

    async def call_tool(self, session_id: str, name: str, arguments: dict[str, Any],
                        caller_turn: int | None = None) -> dict[str, Any]:
        self.calls.append(name)
        answer = self.answers.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer


class FakeRunContext:
    def __init__(self) -> None:
        self.uninterruptible = False

    def disallow_interruptions(self) -> None:
        self.uninterruptible = True


def _run_tool(handler: Any, ctx: FakeRunContext | None = None) -> Any:
    async def go() -> Any:
        out = await handler({}, ctx or FakeRunContext())
        await asyncio.gather(*list(worker._background))  # let the handoff finish
        return out
    return asyncio.run(go())


def _recorder() -> tuple[list[tuple[str, Any]], Any]:
    seen: list[tuple[str, Any]] = []

    async def hand_off(reason: str, say: str | None = None) -> None:
        seen.append((reason, say))
    return seen, hand_off


def test_the_worker_line_for_an_unconfirmed_order_is_the_backends() -> None:
    from app.hub.runtime import UNSURE_SAY
    assert worker.UNSURE_LINE == UNSURE_SAY


def test_a_transfer_answer_passes_the_backends_code_and_line_to_the_handoff() -> None:
    seen, hand_off = _recorder()
    backend = FakeBackend([{"ok": False, "error": "order_needs_staff", "action": "transfer",
                            "say": worker.UNSURE_LINE}])
    handler = worker.make_tool_handler("submit_for_review", backend, "s1", hand_off, worker.BackendFailures())
    assert _run_tool(handler) is None
    assert seen == [("order_needs_staff", worker.UNSURE_LINE)]


def test_a_caller_asking_for_a_person_is_a_requested_handoff() -> None:
    seen, hand_off = _recorder()
    backend = FakeBackend([{"action": "transfer", "say": "One moment, I'll get a team member for you."}])
    handler = worker.make_tool_handler("request_human", backend, "s1", hand_off, worker.BackendFailures())
    _run_tool(handler)
    assert seen == [("requested", "One moment, I'll get a team member for you.")]


def test_no_answer_to_submit_is_an_unconfirmed_order_and_cannot_be_interrupted() -> None:
    from app.voice.backend_client import BackendError
    seen, hand_off = _recorder()
    ctx = FakeRunContext()
    handler = worker.make_tool_handler("submit_for_review", FakeBackend([BackendError("timeout")]), "s1",
                                       hand_off, worker.BackendFailures())
    assert _run_tool(handler, ctx) is None  # the model never hears "backend_unavailable" for a submit
    assert ctx.uninterruptible
    assert seen == [("order_needs_staff", worker.UNSURE_LINE)]


def test_two_unanswered_tool_calls_in_a_row_hand_the_caller_to_a_person() -> None:
    from app.voice.backend_client import BackendError
    seen, hand_off = _recorder()
    failures = worker.BackendFailures()
    backend = FakeBackend([BackendError("x"), {"ok": True}, BackendError("x"), BackendError("x")])
    handler = worker.make_tool_handler("add_item", backend, "s1", hand_off, failures)
    assert "backend_unavailable" in _run_tool(handler)
    _run_tool(handler)  # an answer resets the count
    assert "backend_unavailable" in _run_tool(handler)
    assert seen == []
    assert _run_tool(handler) is None
    assert seen == [("backend_unavailable", None)]


class FakeTransfer:
    def __init__(self, accepted: bool) -> None:
        self.accepted = accepted
        self.calls: list[tuple[str, Any]] = []

    async def transfer(self, reason: str, say: str | None = None) -> bool:
        self.calls.append((reason, say))
        return self.accepted


class BrokenSession(FakeSession):
    async def say(self, text: str, **kwargs: Any) -> None:
        raise RuntimeError("AgentSession isn't running")


def test_an_accepted_transfer_ends_the_ais_part_of_the_call() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=True))
    asyncio.run(control.hand_off("order_needs_staff", worker.UNSURE_LINE))
    assert control.ending and session.said == [] and not ctx.deleted


def test_a_failed_transfer_the_caller_asked_for_keeps_them_with_the_ai() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False))
    asyncio.run(control.hand_off("requested"))
    assert session.said == [worker.TRANSFER_FAILED_LINE]
    assert not control.ending and not ctx.deleted


def test_a_failed_transfer_of_an_unconfirmed_order_apologises_and_hangs_up() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False))
    asyncio.run(control.hand_off("order_needs_staff", worker.UNSURE_LINE))
    assert session.said == [worker.TRANSFER_FAILED_UNSURE_LINE]  # never "I can keep helping with your order"
    assert control.ending and ctx.deleted


def test_a_broken_session_still_gets_the_apology_in_a_fresh_voice(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    ctx, session = FakeCtx(_participant()), BrokenSession()
    FakeSession.instances.clear()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False))
    asyncio.run(control.hand_off("session_closed"))
    fresh = [s for s in FakeSession.instances if s is not session]
    assert len(fresh) == 1 and fresh[0].said == [worker.FAIL_CLOSED_LINE]
    assert ctx.deleted


def test_no_second_handoff_once_the_call_is_ending() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    transfer = FakeTransfer(accepted=False)
    control = worker.CallControl(ctx, _cfg(), session, transfer)
    control.ending = True
    asyncio.run(control.hand_off("ai_error"))
    assert transfer.calls == [] and session.said == [] and not ctx.deleted


def test_the_transfer_speaks_the_backends_line_instead_of_the_generic_one() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    tc = worker.TransferController(ctx, _cfg(), ctx.participant, session, None, None)
    assert asyncio.run(tc.transfer("order_needs_staff", worker.UNSURE_LINE)) is True
    assert session.said == [worker.UNSURE_LINE]


def test_a_five_item_order_in_one_breath_is_not_cut_off_by_the_tool_step_limit() -> None:
    assert worker.MAX_TOOL_STEPS >= 6


# ---- 2026-11-23 review: system handoffs that fail never say "I can keep helping" -------------

@pytest.mark.parametrize("reason", ["store_offline", "ai_disabled", "hub_not_configured", "shop_system_error",
                                    "rate_limited", "order_locked", "ai_test_mode", "some_new_backend_code"])
def test_a_failed_transfer_for_any_system_reason_apologises_and_hangs_up(reason: str) -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False))
    asyncio.run(control.hand_off(reason))
    assert session.said == [worker.FAIL_CLOSED_LINE]
    assert control.ending and ctx.deleted


@pytest.mark.parametrize("reason", ["requested", "large_order", "too_many_lines"])
def test_only_a_handoff_the_order_can_survive_keeps_the_caller_with_the_ai(reason: str) -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False))
    asyncio.run(control.hand_off(reason))
    assert session.said == [worker.TRANSFER_FAILED_LINE] and not ctx.deleted


class SlowTransfer(FakeTransfer):
    async def transfer(self, reason: str, say: str | None = None) -> bool:
        self.calls.append((reason, say))
        await asyncio.sleep(0.05)
        return False


def test_a_graver_handoff_arriving_while_one_rings_decides_what_the_caller_hears() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, SlowTransfer(accepted=False))

    async def go() -> None:
        first = asyncio.ensure_future(control.hand_off("requested"))
        await asyncio.sleep(0.01)
        await control.hand_off("order_needs_staff", worker.UNSURE_LINE)  # arrives while ringing
        await first
    asyncio.run(go())
    assert session.said == [worker.TRANSFER_FAILED_UNSURE_LINE]
    assert control.ending and ctx.deleted


def test_a_requested_handoff_on_a_broken_session_is_not_left_in_silence(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    ctx, session = FakeCtx(_participant()), BrokenSession()
    FakeSession.instances.clear()
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False))
    asyncio.run(control.hand_off("requested"))
    fresh = [s for s in FakeSession.instances if s is not session]
    assert len(fresh) == 1 and fresh[0].said == [worker.FAIL_CLOSED_LINE] and ctx.deleted


class HangingBackend:
    async def post_event(self, session_id: str, event: dict[str, Any]) -> None:
        await asyncio.sleep(30)


def test_a_backend_that_does_not_answer_cannot_delay_the_transfer(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(worker, "EVENT_TIMEOUT_SECONDS", 0.05)
    ctx = FakeCtx(_participant())
    tc = worker.TransferController(ctx, _cfg(), ctx.participant, None, HangingBackend(), "s1")

    async def go() -> bool:
        return await asyncio.wait_for(tc.transfer("backend_unavailable"), timeout=2)
    assert asyncio.run(go()) is True and len(ctx.api.sip.requests) == 1


def test_a_transcript_with_no_clear_language_does_not_switch_the_voice_back() -> None:
    tts = FakeTTS()
    voice = worker.SpanishVoice(_cfg(eleven_voice_id_es="voice_es_456"), tts)
    voice.on_final_transcript("es")
    voice.on_final_transcript("multi")  # Deepgram's word for "not sure"
    voice.on_final_transcript("")
    assert tts.updates == [{"voice_id": "voice_es_456"}]


def test_the_session_is_built_with_the_raised_tool_step_limit() -> None:
    source = (ROOT / "app/voice/worker.py").read_text()
    assert "max_tool_steps=MAX_TOOL_STEPS" in source
    assert '@session.on("close")' in source and '@session.on("error")' in source


# ---- 2026-11-23: the caller hears a voice at once, then the ordering agent takes over -------

GREETING = ("Thank you for choosing Cassidy's Pizza, this is an automated assistant ready to take your "
            "carryout order. What can I get started for you?")
REST = "This is an automated assistant ready to take your carryout order. What can I get started for you?"
CALL_CONTEXT = ("Caller ID shows 831-555-0142. If they say this number is fine, read it back digit by digit, "
                "and after a yes call set_customer with confirm_phone.")
TOOL_SPECS = [{"name": "add_item", "description": "Add an item.",
               "input_schema": {"type": "object", "properties": {"item_id": {"type": "string"}}}}]


def _info(**overrides: Any) -> dict[str, Any]:
    base: dict[str, Any] = {"session_id": "s1", "mode": "enabled", "greeting": GREETING,
                            "system_prompt": "PLAYBOOK AND MENU", "tools": TOOL_SPECS,
                            "call_context": CALL_CONTEXT}
    base.update(overrides)
    return base


class FakeCreateBackend:
    """The backend as the entrypoint sees it. `gate` holds the answer back until it is set."""

    instances: list["FakeCreateBackend"] = []

    def __init__(self, answer: Any, gate: asyncio.Event | None = None) -> None:
        self.answer, self.gate = answer, gate
        self.created: list[tuple[Any, str]] = []
        self.ended: list[str] = []
        self.events: list[dict[str, Any]] = []
        self.closed = False

    async def create_session(self, caller: Any, channel: str = "phone") -> dict[str, Any]:
        self.created.append((caller, channel))
        EVENTS.append(("create_session",))
        if self.gate is not None:
            await self.gate.wait()
        await asyncio.sleep(0)
        EVENTS.append(("backend_answered",))
        if isinstance(self.answer, Exception):
            raise self.answer
        return self.answer

    async def post_event(self, session_id: str, event: dict[str, Any]) -> None:
        self.events.append(event)

    async def end_session(self, session_id: str) -> None:
        self.ended.append(session_id)

    async def aclose(self) -> None:
        self.closed = True


def _call(monkeypatch: pytest.MonkeyPatch, answer: Any, *, opener: str | None = None,
          sip: FakeSip | None = None, gate_on_opener: bool = False,
          setup: Any = None) -> tuple[FakeCtx, FakeCreateBackend]:
    """Run one call through the real entrypoint with fake LiveKit and backend."""
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    monkeypatch.setenv("VOICE_WORKER_ENABLED", "true")
    monkeypatch.setenv("HUMAN_TRANSFER_NUMBER", TRANSFER)
    if opener is None:
        monkeypatch.delenv("OPENER_LINE", raising=False)
    else:
        monkeypatch.setenv("OPENER_LINE", opener)
    ctx = FakeCtx(_participant(), sip)
    holder: dict[str, FakeCreateBackend] = {}

    async def go() -> None:
        gate = asyncio.Event() if gate_on_opener else None
        backend = FakeCreateBackend(answer, gate)
        holder["backend"] = backend

        def build_session(cfg: Any, ctx_: Any, tts: Any) -> FakeSession:
            session = FakeSession(tts=tts)
            if gate is not None:
                session.on_played = lambda text: gate.set()
            if setup is not None:
                setup(session)
            return session

        monkeypatch.setattr(worker, "BackendClient", lambda *a, **k: backend)
        monkeypatch.setattr(worker, "build_session", build_session)
        await asyncio.wait_for(worker.entrypoint(ctx), timeout=3)
        for s in FakeSession.instances:
            await asyncio.gather(*s.tasks)
        await asyncio.gather(*list(worker._background))
    asyncio.run(go())
    return ctx, holder["backend"]


def _kinds() -> list[Any]:
    return [e[0] if e[0] not in ("say", "played", "audio") else (e[0], e[1]) for e in EVENTS]


def test_the_opener_line_and_its_switch(monkeypatch: pytest.MonkeyPatch) -> None:
    assert worker.OPENER_LINE == "Thank you for choosing Cassidy's Pizza."
    monkeypatch.delenv("OPENER_LINE", raising=False)
    assert worker.Config.from_env().opener_line == worker.OPENER_LINE
    monkeypatch.setenv("OPENER_LINE", "Cassidy's Pizza, hello.")
    assert worker.Config.from_env().opener_line == "Cassidy's Pizza, hello."
    monkeypatch.setenv("OPENER_LINE", "")
    assert worker.Config.from_env().opener_line == ""


# 1. The opener is spoken at once, on the real session, with a holding agent and the caller's audio off.
def test_the_opener_is_spoken_before_the_backend_answers_with_the_callers_audio_off(
        monkeypatch: pytest.MonkeyPatch) -> None:
    _call(monkeypatch, _info(), gate_on_opener=True)
    assert len(FakeSession.instances) == 1
    session = FakeSession.instances[0]
    kinds = _kinds()
    assert kinds.index(("audio", False)) < kinds.index("start") < kinds.index(("say", worker.OPENER_LINE))
    assert kinds.index(("played", worker.OPENER_LINE)) < kinds.index("backend_answered")
    holding = session.started[0]
    assert holding.kwargs.get("tools") in (None, [])
    assert holding.kwargs.get("llm", "missing") is None  # no model: it can never answer the caller
    assert session.say_kwargs[0] == {"allow_interruptions": False}
    assert isinstance(session.kwargs["tts"], elevenlabs.TTS)


# 2. The backend is asked while the opener plays (the opener's end opens the backend's gate).
def test_the_backend_is_asked_while_the_opener_plays(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx, backend = _call(monkeypatch, _info(), gate_on_opener=True)
    kinds = _kinds()
    assert kinds.index("create_session") < kinds.index(("played", worker.OPENER_LINE))
    assert backend.created == [("+18315550142", "simulator")]


# 3. After the opener: the real agent, then the caller's audio, then the rest of the greeting.
def test_after_the_opener_the_ordering_agent_takes_over_and_says_the_rest(monkeypatch: pytest.MonkeyPatch) -> None:
    _call(monkeypatch, _info())
    session = FakeSession.instances[0]
    kinds = _kinds()
    assert kinds.index(("played", worker.OPENER_LINE)) < kinds.index("update_agent")
    assert kinds.index("update_agent") < kinds.index(("audio", True)) < kinds.index(("say", REST))
    assert session.said == [worker.OPENER_LINE, REST]
    assert len(session.agents) == 1 and session.agents[0] is not session.started[0]
    agent = session.agents[0]
    assert agent.kwargs["instructions"] == "PLAYBOOK AND MENU"
    assert [t.info.name for t in agent.kwargs["tools"]] == ["add_item"]
    assert session.input.audio_enabled


def test_a_greeting_that_does_not_start_with_the_opener_is_spoken_whole(monkeypatch: pytest.MonkeyPatch) -> None:
    other = "Thank you for calling Cassidy's Pizza, this is an automated assistant. We are closed."
    _call(monkeypatch, _info(greeting=other))
    assert FakeSession.instances[0].said == [worker.OPENER_LINE, other]


@pytest.mark.parametrize(("greeting", "opener", "expected"), [
    (GREETING, "Thank you for choosing Cassidy's Pizza.", REST),
    ("THANK YOU FOR CHOOSING CASSIDY'S PIZZA. what can I get you?", "Thank you for choosing Cassidy's Pizza.",
     "What can I get you?"),
    ("Thank you for choosing Cassidy’s Pizza! Order?", "Thank you for choosing Cassidy's Pizza.", "Order?"),
    ("Thank you for choosing Cassidy's Pizza.", "Thank you for choosing Cassidy's Pizza.", ""),
    ("Thank you for choosing Cassidy's Pizzas today.", "Thank you for choosing Cassidy's Pizza.",
     "Thank you for choosing Cassidy's Pizzas today."),
    ("Hello there.", "Thank you for choosing Cassidy's Pizza.", "Hello there."),
    ("Hi.", "", "Hi."),
])
def test_the_rest_of_the_greeting(greeting: str, opener: str, expected: str) -> None:
    assert worker.greeting_after_opener(greeting, opener) == expected


def test_an_empty_opener_restores_the_old_order_of_events(monkeypatch: pytest.MonkeyPatch) -> None:
    _call(monkeypatch, _info(), opener="")
    session = FakeSession.instances[0]
    kinds = _kinds()
    assert kinds.index("backend_answered") < kinds.index("start")
    assert session.said == [GREETING] and session.agents == []
    assert session.started[0].kwargs["instructions"] == "PLAYBOOK AND MENU"
    assert ("audio", False) not in EVENTS


def test_the_real_agent_never_taking_over_hands_the_caller_to_a_person(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(worker, "AGENT_SWAP_TIMEOUT_SECONDS", 0.05)

    def stuck(session: FakeSession) -> None:
        session.swap_works = False
    ctx, backend = _call(monkeypatch, _info(), setup=stuck)
    assert len(ctx.api.sip.requests) == 1
    assert {"type": "transfer_started", "reason": "agent_swap_failed"} in backend.events


# 4. A backend failure after the opener goes the fail-closed way on the session already running.
@pytest.mark.parametrize("answer", [
    __import__("app.voice.backend_client", fromlist=["BackendError"]).BackendError("down"),
    {"session_id": "s1", "mode": "disabled", "action": "transfer", "reason": "ai_disabled"},
    {"session_id": "s1", "mode": "enabled", "action": "transfer", "reason": "store_offline"},
])
def test_a_failed_backend_after_the_opener_transfers(monkeypatch: pytest.MonkeyPatch, answer: Any) -> None:
    ctx, backend = _call(monkeypatch, answer)
    session = FakeSession.instances[0]
    assert len(ctx.api.sip.requests) == 1 and not ctx.deleted
    assert session.said == [worker.OPENER_LINE] and session.agents == []
    assert len(FakeSession.instances) == 1 and backend.closed
    assert not session.input.audio_enabled  # the caller is never heard by the holding agent


def test_a_failed_backend_and_a_failed_transfer_apologise_on_the_running_session(
        monkeypatch: pytest.MonkeyPatch) -> None:
    ctx, backend = _call(monkeypatch, __import__("app.voice.backend_client", fromlist=["x"]).BackendError("down"),
                         sip=FakeSip(fail=True))
    assert len(FakeSession.instances) == 1  # no second AgentSession in the room
    assert FakeSession.instances[0].said == [worker.OPENER_LINE, worker.FAIL_CLOSED_LINE]
    assert ctx.deleted


def test_fail_closed_with_a_broken_running_session_still_apologises_in_a_fresh_voice(
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ELEVEN_API_KEY", "test-key-not-real")
    ctx, broken = FakeCtx(_participant(), FakeSip(fail=True)), BrokenSession()
    asyncio.run(worker.fail_closed(ctx, _cfg(), ctx.participant, "backend_down", session=broken))
    fresh = [s for s in FakeSession.instances if s is not broken]
    assert len(fresh) == 1 and fresh[0].said == [worker.FAIL_CLOSED_LINE] and ctx.deleted


def test_a_session_that_closes_on_an_error_during_the_opener_fails_closed(monkeypatch: pytest.MonkeyPatch) -> None:
    def close_with_error(session: FakeSession) -> None:
        def on_played(text: str) -> None:
            session.handlers["close"](SimpleNamespace(reason=worker.CloseReason.ERROR))
        session.on_played = on_played
    ctx, backend = _call(monkeypatch, _info(), setup=close_with_error, sip=FakeSip(fail=True))
    session = FakeSession.instances[0]
    assert session.agents == [] and ctx.deleted
    assert session.said == [worker.OPENER_LINE, worker.FAIL_CLOSED_LINE]
    assert backend.ended == ["s1"] and backend.closed


# 5. What already existed still holds.
def test_ai_switched_off_on_the_worker_fails_closed_before_any_session(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("VOICE_WORKER_ENABLED", "false")
    reasons: list[str] = []

    async def fake_fail_closed(ctx: Any, cfg: Any, participant: Any, reason: str, *a: Any, **k: Any) -> None:
        reasons.append(reason)
    monkeypatch.setattr(worker, "fail_closed", fake_fail_closed)
    asyncio.run(worker.entrypoint(FakeCtx(_participant())))
    assert reasons == ["ai_mode_disabled"] and FakeSession.instances == []


def test_the_call_ends_the_backend_session_on_shutdown_and_hangup(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx, backend = _call(monkeypatch, _info())
    ctx.room.handlers["participant_disconnected"](SimpleNamespace(identity="caller"))
    assert ctx.shutdowns == ["caller hung up"]
    asyncio.run(ctx.shutdown_callbacks[0]())
    asyncio.run(ctx.shutdown_callbacks[0]())  # once only
    assert backend.ended == ["s1"] and backend.closed
    assert "error" in FakeSession.instances[0].handlers and "user_input_transcribed" in FakeSession.instances[0].handlers


def test_a_caller_who_hangs_up_during_the_opener_gets_no_agent(monkeypatch: pytest.MonkeyPatch) -> None:
    def hang_up(session: FakeSession) -> None:
        session.on_played = lambda text: ctx_ref["ctx"].room.handlers["participant_disconnected"](
            SimpleNamespace(identity="caller"))
    ctx_ref: dict[str, Any] = {}
    orig = FakeCtx.__init__

    def init(self: FakeCtx, *a: Any, **k: Any) -> None:
        orig(self, *a, **k)
        ctx_ref["ctx"] = self
    monkeypatch.setattr(FakeCtx, "__init__", init)
    ctx, backend = _call(monkeypatch, _info(), setup=hang_up)
    assert FakeSession.instances[0].agents == [] and ctx.api.sip.requests == []
    assert backend.ended == ["s1"] and backend.closed and ctx.shutdowns == ["caller hung up"]


def test_an_error_after_the_takeover_still_hands_off(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx, backend = _call(monkeypatch, _info())
    session = FakeSession.instances[0]

    async def go() -> None:
        session.handlers["error"](SimpleNamespace(error=SimpleNamespace(recoverable=False), source=object()))
        await asyncio.gather(*list(worker._background))
    asyncio.run(go())
    assert {"type": "transfer_started", "reason": "ai_error"} in backend.events


# ---- B. Per-call facts stay out of the cached system prompt -------------------------------------

def test_the_instructions_are_the_backends_prompt_and_the_call_context_is_conversation(
        monkeypatch: pytest.MonkeyPatch) -> None:
    _call(monkeypatch, _info())
    agent = FakeSession.instances[0].agents[0]
    assert agent.kwargs["instructions"] == "PLAYBOOK AND MENU"
    items = agent.kwargs["chat_ctx"].items
    assert items[0].role == "user"
    assert items[0].text_content == f"{worker.CALL_CONTEXT_LABEL} {CALL_CONTEXT}"
    assert [(i.role, i.text_content) for i in items[1:]] == [("assistant", worker.OPENER_LINE)]


def test_without_a_call_context_the_agent_is_built_as_before(monkeypatch: pytest.MonkeyPatch) -> None:
    info = _info()
    del info["call_context"]
    _call(monkeypatch, info, opener="")
    agent = FakeSession.instances[0].started[0]
    assert agent.kwargs["instructions"] == "PLAYBOOK AND MENU" and "chat_ctx" not in agent.kwargs


def test_the_call_context_reaches_the_agent_when_the_opener_is_off(monkeypatch: pytest.MonkeyPatch) -> None:
    _call(monkeypatch, _info(), opener="")
    items = FakeSession.instances[0].started[0].kwargs["chat_ctx"].items
    assert [(i.role, i.text_content) for i in items] == [("user", f"{worker.CALL_CONTEXT_LABEL} {CALL_CONTEXT}")]


def test_the_real_ordering_agent_runs_its_entry_step() -> None:
    from livekit.agents import Agent as RealAgent
    entered: list[bool] = []

    async def step() -> None:
        entered.append(True)
    agent = RealOrderingAgent(instructions="P", tools=[], entered=step,
                                 chat_ctx=worker.call_chat_ctx(CALL_CONTEXT, ""))
    assert isinstance(agent, RealAgent) and agent.instructions == "P"
    assert agent.chat_ctx.items[0].role == "user"
    asyncio.run(agent.on_enter())
    assert entered == [True]


def _anthropic_request(monkeypatch: pytest.MonkeyPatch, call_context: str) -> dict[str, Any]:
    """The exact Messages API request the plugin builds for the caller's first turn (no network)."""
    from livekit.agents import APIConnectOptions
    from livekit.agents import llm as lk_llm
    from livekit.agents.voice.generation import update_instructions

    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key-not-real")
    model = worker.build_llm(_cfg())
    agent = RealOrderingAgent(instructions="PLAYBOOK AND MENU", tools=[],
                                 chat_ctx=worker.call_chat_ctx(call_context, worker.OPENER_LINE))
    chat_ctx = agent.chat_ctx.copy()
    # What AgentActivity._start_session does to the agent's context (agent_activity.py:1314, :1331).
    update_instructions(chat_ctx, instructions="PLAYBOOK AND MENU", add_if_missing=True)
    chat_ctx.insert(lk_llm.AgentConfigUpdate(instructions="PLAYBOOK AND MENU", tools_added=["add_item"]))
    chat_ctx.add_message(role="assistant", content=REST)  # session.say adds the greeting
    chat_ctx.add_message(role="user", content="a large pepperoni please")
    tools = worker.build_tools(TOOL_SPECS, None, "s1", None)  # type: ignore[arg-type]
    captured: dict[str, Any] = {}

    class Captured(Exception):
        pass

    async def create(**kwargs: Any) -> Any:
        captured.update(kwargs)
        raise Captured()

    async def go() -> None:
        monkeypatch.setattr(model._client.messages, "create", create)
        stream = model.chat(chat_ctx=chat_ctx, tools=tools, conn_options=APIConnectOptions(max_retry=0))
        try:
            async for _ in stream:
                pass
        except Exception:
            pass
        finally:
            await stream.aclose()
    asyncio.run(go())
    assert captured, "the plugin did not build a request"
    return captured


def test_two_calls_with_different_caller_ids_send_identical_cached_system_blocks(
        monkeypatch: pytest.MonkeyPatch) -> None:
    first = _anthropic_request(monkeypatch, CALL_CONTEXT)
    second = _anthropic_request(monkeypatch, CALL_CONTEXT.replace("831-555-0142", "408-555-0199"))
    assert first["system"] == second["system"]
    assert first["tools"] == second["tools"]
    assert first["system"] == [{"type": "text", "text": "PLAYBOOK AND MENU",
                                "cache_control": {"type": "ephemeral"}}]
    for request, number in ((first, "831-555-0142"), (second, "408-555-0199")):
        messages = request["messages"]
        assert messages[0]["role"] == "user"  # a valid first turn: no "(empty)" stand-in needed
        assert number in messages[0]["content"][0]["text"]
        assert messages[0]["content"][0]["text"].startswith(worker.CALL_CONTEXT_LABEL)
        assert [m["role"] for m in messages] == ["user", "assistant", "user"]
        assert number not in str(request["system"])


def test_an_unexpected_backend_error_after_the_opener_still_transfers(monkeypatch: pytest.MonkeyPatch) -> None:
    ctx, backend = _call(monkeypatch, RuntimeError("bug"))
    assert len(ctx.api.sip.requests) == 1 and backend.closed
    assert FakeSession.instances[0].agents == []


def test_a_closed_shop_greeting_continues_the_opener_instead_of_thanking_twice(tmp_path) -> None:
    import httpx
    from app.service import Runtime
    from tests.conftest import make_settings
    from tests.hub_fake import FakeHub
    fake = FakeHub()
    rt = Runtime(make_settings(tmp_path, hub_base_url="http://hub.test", hub_api_key="cpk_test_key_for_the_fake_hub_0001"),
                 hub_transport=httpx.MockTransport(fake))
    rt.create_schema(); rt.bootstrap()
    fake.push(200, {"now": "2026-11-16T07:00:00.000Z", "timeZone": "America/Los_Angeles", "status": "CLOSED",
                    "acceptingOrders": False, "message": "We're closed right now. We open today at 11:00 AM."})
    greeting = rt.create_session("phone", "")["greeting"]
    rest = worker.greeting_after_opener(greeting, worker.Config.from_env().opener_line)
    assert rest.startswith("This is an automated assistant.") and "We open today at 11:00 AM." in rest
    assert "Thank you" not in rest


# ---- The caller's yes: every tool call carries how many times the caller has spoken ------------

class TurnBackend:
    def __init__(self) -> None:
        self.turns: list[Any] = []

    async def call_tool(self, session_id: str, name: str, arguments: dict[str, Any],
                        caller_turn: int | None = None) -> dict[str, Any]:
        self.turns.append((name, dict(arguments), caller_turn))
        return {"ok": True}


def test_every_tool_call_carries_the_callers_turn_count_and_the_model_cannot_set_it() -> None:
    _, hand_off = _recorder()
    turns = worker.CallerTurns()
    backend = TurnBackend()
    validate = worker.make_tool_handler("validate_order", backend, "s1", hand_off, worker.BackendFailures(), turns)
    submit = worker.make_tool_handler("submit_for_review", backend, "s1", hand_off, worker.BackendFailures(), turns)

    async def go() -> None:
        turns.heard("a large pepperoni")
        await validate({}, FakeRunContext())
        await submit({"replay_token": "t", "consent_utterance": "yes", "caller_turn": 99}, FakeRunContext())
        turns.heard("yes please")
        await submit({"replay_token": "t", "consent_utterance": "yes"}, FakeRunContext())
    asyncio.run(go())
    assert [t[2] for t in backend.turns] == [1, 1, 2]
    # what the model wrote stays in the arguments, where the backend refuses unknown fields
    assert backend.turns[1][1]["caller_turn"] == 99


def test_only_a_final_transcript_with_words_counts_as_a_caller_turn(monkeypatch: pytest.MonkeyPatch) -> None:
    given: list[Any] = []
    real = worker.build_tools

    def build_tools(*a: Any, **k: Any) -> Any:
        given.append(a[5])
        return real(*a, **k)
    monkeypatch.setattr(worker, "build_tools", build_tools)
    _call(monkeypatch, _info())
    [turns] = given  # the call's tools were built with the call's counter
    heard = FakeSession.instances[0].handlers["user_input_transcribed"]
    heard(SimpleNamespace(is_final=False, transcript="ye", language="en"))
    heard(SimpleNamespace(is_final=True, transcript="   ", language="en"))
    assert turns.count == 0
    heard(SimpleNamespace(is_final=True, transcript="yes", language="en"))
    assert turns.count == 1


def test_build_tools_gives_every_tool_the_calls_turn_counter(monkeypatch: pytest.MonkeyPatch) -> None:
    made: list[Any] = []
    monkeypatch.setattr(worker, "make_tool_handler", lambda *a: made.append(a) or (lambda *x: None))
    monkeypatch.setattr(worker, "function_tool", lambda fn, raw_schema: raw_schema["name"])
    turns = worker.CallerTurns()
    worker.build_tools([{"name": "validate_order"}, {"name": "submit_for_review"}], object(), "s1", None, None, turns)
    assert [a[0] for a in made] == ["validate_order", "submit_for_review"] and all(a[5] is turns for a in made)


# ---- A Spanish-speaking caller hears the fixed lines in Spanish ----------------------------------

def test_the_callers_last_clear_language_chooses_the_fixed_lines() -> None:
    lang = worker.CallerLanguage()
    assert lang.line(worker.HANDOFF_LINE) == worker.HANDOFF_LINE
    lang.heard("es")
    assert lang.line(worker.HANDOFF_LINE) == worker.LINES_ES[worker.HANDOFF_LINE]
    lang.heard("multi")  # not sure: no change
    lang.heard(None)
    assert lang.current == "es"
    lang.heard("en-US")
    assert lang.line(worker.HANDOFF_LINE) == worker.HANDOFF_LINE


def test_every_fixed_line_has_a_spanish_twin() -> None:
    for line in (worker.SENDING_LINE, worker.HANDOFF_LINE, worker.FAIL_CLOSED_LINE, worker.TRANSFER_FAILED_LINE, worker.UNSURE_LINE,
                 worker.TRANSFER_FAILED_UNSURE_LINE):
        assert worker.LINES_ES.get(line, "").strip() and worker.LINES_ES[line] != line


def test_the_worker_and_backend_say_the_same_spanish_unsure_line() -> None:
    from app.hub.runtime import UNSURE_SAY, UNSURE_SAY_ES
    assert worker.LINES_ES[worker.UNSURE_LINE] == UNSURE_SAY_ES and worker.UNSURE_LINE == UNSURE_SAY


def test_a_spanish_caller_hears_the_backends_spanish_line_on_a_transfer() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    transfer = FakeTransfer(accepted=True)
    lang = worker.CallerLanguage()
    lang.heard("es")
    control = worker.CallControl(ctx, _cfg(), session, transfer, lang)
    asyncio.run(control.hand_off("store_offline", "English line", "Línea en español"))
    assert transfer.calls == [("store_offline", "Línea en español")]


def test_a_spanish_caller_without_a_backend_twin_hears_the_workers_spanish_handoff() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    transfer = FakeTransfer(accepted=True)
    lang = worker.CallerLanguage()
    lang.heard("es")
    control = worker.CallControl(ctx, _cfg(), session, transfer, lang)
    asyncio.run(control.hand_off("backend_unavailable"))
    assert transfer.calls == [("backend_unavailable", worker.LINES_ES[worker.HANDOFF_LINE])]


def test_a_spanish_caller_whose_transfer_fails_hears_the_apology_in_spanish() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    lang = worker.CallerLanguage()
    lang.heard("es")
    control = worker.CallControl(ctx, _cfg(), session, FakeTransfer(accepted=False), lang)
    asyncio.run(control.hand_off("order_needs_staff", worker.UNSURE_LINE))
    assert session.said == [worker.LINES_ES[worker.TRANSFER_FAILED_UNSURE_LINE]]
    ctx2, session2 = FakeCtx(_participant()), FakeSession()
    control2 = worker.CallControl(ctx2, _cfg(), session2, FakeTransfer(accepted=False), lang)
    asyncio.run(control2.hand_off("requested"))
    assert session2.said == [worker.LINES_ES[worker.TRANSFER_FAILED_LINE]]


def test_an_english_caller_still_hears_the_english_lines() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    transfer = FakeTransfer(accepted=True)
    control = worker.CallControl(ctx, _cfg(), session, transfer, worker.CallerLanguage())
    asyncio.run(control.hand_off("store_offline", "English line", "Línea en español"))
    assert transfer.calls == [("store_offline", "English line")]


def test_the_tool_handler_passes_the_backends_spanish_line() -> None:
    seen: list[tuple[Any, ...]] = []

    async def hand_off(reason: str, say: str | None = None, say_es: str | None = None) -> None:
        seen.append((reason, say, say_es))
    backend = FakeBackend([{"ok": False, "error": "store_offline", "action": "transfer", "say": "x", "say_es": "y"}])
    handler = worker.make_tool_handler("submit_for_review", backend, "s1", hand_off, worker.BackendFailures())
    assert _run_tool(handler) is None
    assert seen == [("store_offline", "x", "y")]


def test_the_call_tracks_the_callers_language_from_final_transcripts(monkeypatch: pytest.MonkeyPatch) -> None:
    made: list[Any] = []
    real = worker.CallControl

    def control(*a: Any, **k: Any) -> Any:
        made.append(real(*a, **k))
        return made[-1]
    monkeypatch.setattr(worker, "CallControl", control)
    _call(monkeypatch, _info())
    heard = FakeSession.instances[0].handlers["user_input_transcribed"]
    heard(SimpleNamespace(is_final=True, transcript="hola", language="es"))
    assert made[0].language.current == "es"


def test_a_spanish_caller_hears_the_unsure_line_in_spanish_when_a_submit_gets_no_answer() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    transfer = FakeTransfer(accepted=True)
    lang = worker.CallerLanguage()
    lang.heard("es")
    control = worker.CallControl(ctx, _cfg(), session, transfer, lang)
    asyncio.run(control.hand_off("order_needs_staff", worker.UNSURE_LINE))
    assert transfer.calls == [("order_needs_staff", worker.LINES_ES[worker.UNSURE_LINE])]


def test_the_worker_knows_every_backend_transfer_line_in_spanish_as_the_backend_does() -> None:
    from app.hub.runtime import OFFLINE_SAY, OFFLINE_SAY_ES, SWITCHED_SAY, SWITCHED_SAY_ES, UNSURE_SAY, UNSURE_SAY_ES
    from app.service import REQUEST_HUMAN_SAY, REQUEST_HUMAN_SAY_ES
    for en, es in ((OFFLINE_SAY, OFFLINE_SAY_ES), (SWITCHED_SAY, SWITCHED_SAY_ES), (UNSURE_SAY, UNSURE_SAY_ES),
                   (REQUEST_HUMAN_SAY, REQUEST_HUMAN_SAY_ES)):
        assert worker.LINES_ES[en] == es


def test_an_empty_final_transcript_does_not_change_the_language(monkeypatch: pytest.MonkeyPatch) -> None:
    made: list[Any] = []
    real = worker.CallControl

    def control(*a: Any, **k: Any) -> Any:
        made.append(real(*a, **k))
        return made[-1]
    monkeypatch.setattr(worker, "CallControl", control)
    _call(monkeypatch, _info())
    heard = FakeSession.instances[0].handlers["user_input_transcribed"]
    heard(SimpleNamespace(is_final=True, transcript="hola", language="es"))
    heard(SimpleNamespace(is_final=True, transcript=" ", language="en"))
    assert made[0].language.current == "es"


# ---- No dead air while the order is sent: the worker says so itself ------------------------------

def test_the_worker_says_one_moment_before_the_order_is_sent_and_only_then() -> None:
    _, hand_off = _recorder()
    spoken: list[str] = []
    backend = FakeBackend([{"ok": True, "status": "pending_review"}, {"ok": True}])
    submit = worker.make_tool_handler("submit_for_review", backend, "s1", hand_off, worker.BackendFailures(),
                                      None, lambda: spoken.append("filler"))
    add = worker.make_tool_handler("add_item", backend, "s1", hand_off, worker.BackendFailures(),
                                   None, lambda: spoken.append("filler"))
    assert _run_tool(submit) is not None and spoken == ["filler"]
    assert _run_tool(add) is not None and spoken == ["filler"]  # ordinary tools stay quiet


def test_a_filler_that_cannot_be_spoken_never_stops_the_order() -> None:
    _, hand_off = _recorder()

    def broken() -> None:
        raise RuntimeError("session is closing")
    backend = FakeBackend([{"ok": True, "status": "pending_review"}])
    submit = worker.make_tool_handler("submit_for_review", backend, "s1", hand_off, worker.BackendFailures(),
                                      None, broken)
    assert "pending_review" in _run_tool(submit) and backend.calls == ["submit_for_review"]


def test_the_sending_line_is_spoken_in_the_callers_language(monkeypatch: pytest.MonkeyPatch) -> None:
    given: list[Any] = []
    real = worker.build_tools

    def build_tools(*a: Any, **k: Any) -> Any:
        given.append(a[6] if len(a) > 6 else k.get("before_slow"))
        return real(*a, **k)
    monkeypatch.setattr(worker, "build_tools", build_tools)
    _call(monkeypatch, _info())
    session = FakeSession.instances[0]
    before = list(session.said)
    given[0]()
    assert session.said[len(before):] == [worker.SENDING_LINE]
    # never in the model's conversation: there it would end the next request on an assistant turn
    assert session.say_kwargs[-1] == {"allow_interruptions": False, "add_to_chat_ctx": False}
    session.handlers["user_input_transcribed"](SimpleNamespace(is_final=True, transcript="sí", language="es"))
    given[0]()
    assert session.said[-1] == worker.LINES_ES[worker.SENDING_LINE]


# ---- Thinking between tool calls can be switched off for Sonnet 5.5 (LLM_THINKING) ----------------

def _extra_sent(model: Any) -> dict[str, Any]:
    seen: dict[str, Any] = {}

    def chat(self: Any, *, extra_kwargs: Any = None, **kwargs: Any) -> None:
        seen.update(extra_kwargs or {})
    with pytest.MonkeyPatch.context() as mp:
        mp.setattr(worker.anthropic.LLM, "chat", chat)
        model.chat(chat_ctx=None)
    return seen


@pytest.fixture
def _fake_key(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key-not-real")


def test_by_default_the_model_thinks_as_it_does_today(_fake_key: None) -> None:
    assert _extra_sent(worker.build_llm(_cfg())) == {"output_config": {"effort": "low"}}


def test_thinking_between_tools_is_sent_only_to_a_model_that_accepts_it(_fake_key: None) -> None:
    sonnet = worker.build_llm(_cfg(llm_model="claude-sonnet-5-5", llm_thinking="between_tools"))
    assert _extra_sent(sonnet) == {"output_config": {"effort": "low"}, "thinking": {"type": "between_tools"}}
    haiku = worker.build_llm(_cfg(llm_model="claude-haiku-5-5", llm_thinking="between_tools"))
    assert _extra_sent(haiku) == {"output_config": {"effort": "low"}}  # it would be refused there


def test_the_deployed_default_switches_thinking_off_between_tools_and_one_setting_restores_it(
        monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("LLM_THINKING", raising=False)
    assert worker.Config.from_env().llm_thinking == "between_tools"
    monkeypatch.setenv("LLM_THINKING", "default")
    monkeypatch.setenv("ANTHROPIC_API_KEY", "test-key-not-real")
    cfg = worker.Config.from_env()
    assert _extra_sent(worker.build_llm(cfg)) == {"output_config": {"effort": cfg.llm_effort}}


# ---- While the caller is being handed to a person the model's tools do nothing ------------------

def test_a_tool_call_during_a_handoff_does_nothing_and_says_nothing() -> None:
    _, hand_off = _recorder()
    backend = FakeBackend([{"ok": True}])
    handler = worker.make_tool_handler("submit_for_review", backend, "s1", hand_off, worker.BackendFailures(),
                                       blocked=lambda: True)
    out = _run_tool(handler)
    assert backend.calls == []
    # Silent for the caller, but the model's history must say plainly that nothing was done: if the
    # transfer fails and the AI carries on, it must not believe the order was sent.
    assert out.reply_required is False
    answer = json.loads(out.output)
    assert answer["ok"] is False and answer["error"] == "handoff_in_progress" and "nothing was" in answer["message"]


def test_the_call_is_handing_off_while_a_transfer_rings_and_after_it_is_accepted() -> None:
    ctx, session = FakeCtx(_participant()), FakeSession()
    control = worker.CallControl(ctx, _cfg(), session, SlowTransfer(accepted=False))
    seen: list[bool] = [control.handing_off]

    async def go() -> None:
        first = asyncio.ensure_future(control.hand_off("requested"))
        await asyncio.sleep(0.01)
        seen.append(control.handing_off)
        await first
        seen.append(control.handing_off)  # the transfer failed and the caller asked for it: the AI carries on
    asyncio.run(go())
    assert seen == [False, True, False]
    done = worker.CallControl(FakeCtx(_participant()), _cfg(), FakeSession(), FakeTransfer(accepted=True))
    asyncio.run(done.hand_off("requested"))
    assert done.handing_off


def test_the_calls_tools_are_blocked_by_its_own_handoff(monkeypatch: pytest.MonkeyPatch) -> None:
    given: list[Any] = []
    made: list[Any] = []
    real, real_control = worker.build_tools, worker.CallControl

    def build_tools(*a: Any, **k: Any) -> Any:
        given.append(k.get("blocked"))
        return real(*a, **k)

    def control(*a: Any, **k: Any) -> Any:
        made.append(real_control(*a, **k))
        return made[-1]
    monkeypatch.setattr(worker, "build_tools", build_tools)
    monkeypatch.setattr(worker, "CallControl", control)
    _call(monkeypatch, _info())
    assert given[0]() is False
    made[0].ending = True
    assert given[0]() is True


class HangingSaySession(FakeSession):
    def say(self, text: str, **kwargs: Any) -> Any:
        self.said.append(text)
        return asyncio.get_event_loop().create_future()  # speech that never finishes


def test_a_handoff_line_that_never_finishes_does_not_hold_up_the_transfer(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("HUMAN_TRANSFER_NUMBER", TRANSFER)
    monkeypatch.setattr(worker, "HANDOFF_SAY_TIMEOUT_SECONDS", 0.05)
    ctx = FakeCtx(_participant())
    tc = worker.TransferController(ctx, _cfg(human_transfer_number=TRANSFER), ctx.participant,
                                   HangingSaySession(), None, None)
    assert asyncio.run(tc.transfer("agent_swap_failed")) is True
    assert len(ctx.api.sip.requests) == 1
